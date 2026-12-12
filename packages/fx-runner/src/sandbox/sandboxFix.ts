/**
 * What `doctor` tells a person whose sandbox probe failed (D#6 R4a-5, correction C16 section 1.2): the exact commands for their
 * distro. The caller reads the machine's os-release text (and looks for the NixOS marker file); nothing here runs a command or reads a file.
 */
import type { SandboxReason } from "./probe.js";

export type Distro = "debian" | "ubuntu" | "fedora" | "arch" | "nixos" | "macos" | "other";

/** Ubuntu's own write-up of the restriction, and Claude Code's sandboxing page. Each is a single constant; the PR records that both resolve. */
export const UBUNTU_USERNS_URL = "https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces";
export const CLAUDE_SANDBOX_DOC_URL = "https://code.claude.com/docs/en/sandboxing";

/** Where the AppArmor profile for bubblewrap goes, and what is in it: user namespaces for `/usr/bin/bwrap` only. */
export const APPARMOR_PROFILE_PATH = "/etc/apparmor.d/bwrap";
export const DEFAULT_BWRAP_PATH = "/usr/bin/bwrap";
/** The profile for the bubblewrap the probe ran. A path with anything unusual in it is not printed into a profile; the usual one is named instead. */
export function apparmorProfile(bwrapPath: string | undefined, name: string = "bwrap"): string[] {
  const target = bwrapPath !== undefined && /^\/[A-Za-z0-9._+/-]{1,200}$/.test(bwrapPath) && !bwrapPath.includes("..") ? bwrapPath : DEFAULT_BWRAP_PATH;
  return ["abi <abi/4.0>,", "", `profile ${name} ${target} flags=(unconfined) {`, "  userns,", "", `  include if exists <local/${name}>`, "}"];
}

/**
 * What the doctor offers: a profile under its own name and file, so it can never replace one a distribution ships. Ubuntu 26.04 enables `bwrap-userns-restrict`
 * (its profile is named `bwrap`), and a second profile of that name would swap Ubuntu's tighter one for ours. The server bootstrap in runner-cloud still pins the
 * default-named profile above, and guards it with its own check, so that one is left as it is.
 */
export const DOCTOR_PROFILE_NAME = "fx-runner-bwrap";
export const DOCTOR_PROFILE_PATH = "/etc/apparmor.d/fx-runner-bwrap";
export const UBUNTU_PROFILE_PATH = "/etc/apparmor.d/bwrap-userns-restrict";
/** A file a person may have written from the older advice; its profile is named `bwrap`. */
export const LEGACY_PROFILE_PATH = APPARMOR_PROFILE_PATH;
export const APPARMOR_LOADED_PATH = "/sys/kernel/security/apparmor/profiles";

/** What the machine says about bubblewrap profiles. `loaded` is undefined when the kernel's list could not be read (it usually needs root). */
export interface AppArmorFacts {
  loaded: string[] | undefined;
  files: { ubuntu: boolean; legacy: boolean; ours: boolean };
}

/** Names of the loaded profiles from the kernel's list: one `name (mode)` per line. */
export function loadedProfileNames(text: string | undefined): string[] | undefined {
  if (text === undefined) return undefined;
  return text
    .split("\n")
    .map((line) => line.replace(/ \((?:enforce|complain|kill|unconfined|prompt)\)\s*$/, "").trim())
    .filter((name) => name !== "");
}

/** Reads the facts through the probe's own file readers; nothing is run. */
export function readAppArmorFacts(host: { isFile(target: string): boolean; readText(target: string): string | undefined }): AppArmorFacts {
  return {
    loaded: loadedProfileNames(host.readText(APPARMOR_LOADED_PATH)),
    files: { ubuntu: host.isFile(UBUNTU_PROFILE_PATH), legacy: host.isFile(LEGACY_PROFILE_PATH), ours: host.isFile(DOCTOR_PROFILE_PATH) },
  };
}

const SHADOW_LINE = `${DOCTOR_PROFILE_PATH} is also on disk: delete it so it cannot shadow Ubuntu's profile for the same program.`;
const isBwrapProfile = (name: string): boolean => name.includes("bwrap");

/** The AppArmor lines. The probe already said bubblewrap cannot create a user namespace; what is offered depends on which profile is already there. Nothing replaces a file that exists. */
function apparmorLines(bwrapPath: string | undefined, facts: AppArmorFacts | undefined): string[] {
  const weaker = "Weaker (it lifts the restriction for every program on this machine): sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0";
  const links = [`Why Ubuntu does this: ${UBUNTU_USERNS_URL}`, `Claude Code sandboxing: ${CLAUDE_SANDBOX_DOC_URL}`];
  const loaded = facts?.loaded?.filter(isBwrapProfile) ?? [];
  const files = facts?.files ?? { ubuntu: false, legacy: false, ours: false };
  // The kernel's list is root-only: when it could not be read, "not loaded" is a guess, so the text says so.
  const notLoaded = facts?.loaded === undefined ? "may not be loaded (this check could not read the kernel's list, which needs root; if it is loaded, the bubblewrap in use is probably not the program it covers)" : "is not loaded";
  if (loaded.length > 0) {
    return [
      `A bubblewrap profile is already loaded (${loaded.join(", ")}), so do not add another: two profiles for one program can stop it matching either.`,
      files.ubuntu
        ? `That is Ubuntu's own profile (${UBUNTU_PROFILE_PATH}). It covers ${DEFAULT_BWRAP_PATH} only, so check that the bubblewrap in use is that one${bwrapPath === undefined ? "" : ` (the test ran ${bwrapPath})`}.`
        : "If that profile is yours, change it instead of adding a new one.",
      ...(files.ubuntu && files.ours ? [SHADOW_LINE] : []),
      weaker,
      ...links,
    ];
  }
  if (files.ubuntu) {
    return [
      `Ubuntu ships a profile for bubblewrap (${UBUNTU_PROFILE_PATH}) and it ${notLoaded}. Load it first: sudo apparmor_parser -r ${UBUNTU_PROFILE_PATH}`,
      ...(files.ours ? [SHADOW_LINE] : []),
      "Then run this check again. It is tighter than a profile this tool could offer: it lets bubblewrap make the namespace and keeps what runs inside it restricted.",
      "That is enough for a job's one sandbox level. The engine's sandbox is two levels deep and this profile refuses the second: if this check then reports apparmor_bwrap_profile, it prints the profile that serves both.",
      weaker,
      ...links,
    ];
  }
  const existing = files.legacy ? LEGACY_PROFILE_PATH : files.ours ? DOCTOR_PROFILE_PATH : undefined;
  if (existing !== undefined) {
    return [`A profile file already exists at ${existing} but ${notLoaded}. Read it, then load it: sudo apparmor_parser -r ${existing}`, "This tool does not suggest saving over it.", weaker, ...links];
  }
  return [
    `Preferred: allow user namespaces for bubblewrap only. Save this as a new file, ${DOCTOR_PROFILE_PATH}:`,
    ...apparmorProfile(bwrapPath, DOCTOR_PROFILE_NAME).map((text) => (text === "" ? "" : `  ${text}`)),
    "The profile names the bubblewrap that was tested; if that path is a link, name the file it points to.",
    "Trade-off: with this profile any local program can create user namespaces by running that bubblewrap.",
    `Then load it: sudo apparmor_parser -r ${DOCTOR_PROFILE_PATH}`,
    weaker,
    ...links,
  ];
}

export const INSTALL_COMMAND: Record<Exclude<Distro, "nixos" | "macos" | "other">, string> = {
  debian: "sudo apt-get install -y bubblewrap socat",
  ubuntu: "sudo apt-get install -y bubblewrap socat",
  fedora: "sudo dnf install -y bubblewrap socat",
  arch: "sudo pacman -S --needed bubblewrap socat",
};

export const NIXOS_CONFIG_LINE = "environment.systemPackages = [ pkgs.bubblewrap pkgs.socat ];";

function osReleaseValues(text: string, key: string): string[] {
  const entry = text.split("\n").find((candidate) => candidate.startsWith(`${key}=`));
  return entry === undefined ? [] : entry.slice(key.length + 1).trim().replace(/^["']|["']$/g, "").toLowerCase().split(/\s+/).filter((word) => word !== "");
}

/** The distro family: the machine's own `ID` first, then the families it says it is like. */
export function detectDistro(input: { platform: NodeJS.Platform; osRelease: string | undefined; nixosMarker: boolean }): Distro {
  if (input.platform === "darwin") return "macos";
  if (input.nixosMarker) return "nixos";
  const text = input.osRelease ?? "";
  const names = [...osReleaseValues(text, "ID"), ...osReleaseValues(text, "ID_LIKE")];
  for (const name of ["nixos", "ubuntu", "debian", "fedora", "arch"] as const) if (names.includes(name)) return name;
  return "other";
}

const GENERIC_NEEDS = "Install bubblewrap (bwrap) and socat with your package manager, and allow unprivileged user namespaces (user.max_user_namespaces above 0).";

function installLines(distro: Distro): string[] {
  if (distro === "nixos") return [`Add this to your NixOS configuration: ${NIXOS_CONFIG_LINE}`, "Then run: sudo nixos-rebuild switch"];
  if (distro === "macos") return ["macOS has the sandbox built in (Seatbelt); there is nothing to install."];
  if (distro === "other") return [GENERIC_NEEDS];
  return [`Run: ${INSTALL_COMMAND[distro]}`];
}

/** The lines to print under a failed sandbox check. Nothing here is taken from the machine or from the tool's output. */
export function sandboxFixLines(distro: Distro, reason: SandboxReason, bwrapPath?: string, apparmor?: AppArmorFacts): string[] {
  if (reason === "apparmor_userns_restricted") return apparmorLines(bwrapPath, apparmor);
  if (reason === "userns_disabled" && distro === "nixos") {
    // /etc is generated on NixOS, so the setting goes into the configuration.
    return [
      'Add this to your NixOS configuration: boot.kernel.sysctl."user.max_user_namespaces" = 15000;',
      "If your configuration sets security.allowUserNamespaces = false, set it to true instead.",
      "Then run: sudo nixos-rebuild switch",
      `Claude Code sandboxing: ${CLAUDE_SANDBOX_DOC_URL}`,
    ];
  }
  if (reason === "userns_disabled") {
    return [
      "Turn unprivileged user namespaces on: sudo sysctl -w user.max_user_namespaces=15000 (and, on older Debian kernels, sudo sysctl -w kernel.unprivileged_userns_clone=1).",
      "To keep it after a restart, put the same setting in a file under /etc/sysctl.d/.",
      `Claude Code sandboxing: ${CLAUDE_SANDBOX_DOC_URL}`,
    ];
  }
  if (reason === "probe_failed_other" && distro !== "other" && distro !== "macos") {
    return [...installLines(distro), `Check that unprivileged user namespaces are allowed. Claude Code sandboxing: ${CLAUDE_SANDBOX_DOC_URL}`];
  }
  return [...installLines(distro), ...(distro === "macos" ? [] : [`Claude Code sandboxing: ${CLAUDE_SANDBOX_DOC_URL}`])];
}

/** The one closed word, shared by the tier's refusal, the failure reason the cloud is told and `doctor`. */
export const APPARMOR_BWRAP_PROFILE = "apparmor_bwrap_profile";
/** The plain sentence for it. The same words are on the Team page (`apps/workspace/apps/team/team-operate.js`). */
export const APPARMOR_BWRAP_SENTENCE = "AppArmor's profile for bubblewrap stops the second sandbox level the engine's sandbox needs, so the engine cannot start on this machine";
/** The command that installs the runner's own bubblewrap copy and its profile (the fix `doctor` and a refused setup name first). */
export const COPY_INSTALL_COMMAND = "fx-runner sandbox-copy install";

/** The folder AppArmor reads at boot: a profile file linked here is not loaded then. */
export const APPARMOR_DISABLE_DIR = "/etc/apparmor.d/disable";

/**
 * What `doctor` tells a person whose nested sandbox level is refused by Ubuntu's bubblewrap profile (D#587, 12-11). Not the sysctl: the profile is attached to the program, so
 * `kernel.apparmor_restrict_unprivileged_userns=0` changes nothing for it. The remedy takes Ubuntu's profile out for bubblewrap and puts one in its place that lets bubblewrap make namespaces
 * and does not stack what it starts under `unpriv_bwrap` (the profile this tool already offers when none is loaded, under its own name so it cannot replace a distribution's file).
 * Two profiles for one program cannot both be loaded, so the removal comes first. A file this tool would write that is already there is never written over.
 */
export function nestedFixLines(bwrapPath: string | undefined, facts: AppArmorFacts | undefined, copy: { state: "absent" } | { state: "used" } | { state: "not_used"; why: string } = { state: "absent" }): string[] {
  const ours = facts?.files.ours === true;
  const confirmed = facts?.loaded !== undefined;
  const byHand = [
    `Cause: Ubuntu's AppArmor profile for bubblewrap (${UBUNTU_PROFILE_PATH}) lets the first sandbox level start and puts everything that level starts under unpriv_bwrap, which has no capabilities. The engine's sandbox is two levels, and the second is refused.${confirmed ? "" : " (This check could not read the kernel's loaded-profile list, which needs root; the profile file is on disk, so it is the likely cause.)"}`,
    "kernel.apparmor_restrict_unprivileged_userns=0 does not help here: the profile is attached to the program, not to that switch.",
    "Fix, in this order. First stop Ubuntu's profile from being loaded, now and at boot:",
    `  sudo mkdir -p ${APPARMOR_DISABLE_DIR}`,
    `  sudo ln -sf ${UBUNTU_PROFILE_PATH} ${APPARMOR_DISABLE_DIR}/`,
    `  sudo apparmor_parser -R ${UBUNTU_PROFILE_PATH}`,
    "  (the last one answers that the profile does not exist when it was not loaded; that is fine)",
    ...(ours
      ? [`${DOCTOR_PROFILE_PATH} is already on disk. Read it, then load it: sudo apparmor_parser -r ${DOCTOR_PROFILE_PATH}`]
      : [
          `Then save this as a new file, ${DOCTOR_PROFILE_PATH}:`,
          ...apparmorProfile(bwrapPath, DOCTOR_PROFILE_NAME).map((text) => (text === "" ? "" : `  ${text}`)),
          `Then load it: sudo apparmor_parser -r ${DOCTOR_PROFILE_PATH}`,
        ]),
    "The profile names the bubblewrap that was tested; if that path is a link, name the file it points to.",
    `Trade-off: with this profile any local program can create user namespaces by running that bubblewrap, which Ubuntu's own profile limits. To undo it: sudo apparmor_parser -R ${DOCTOR_PROFILE_PATH}; sudo rm ${DOCTOR_PROFILE_PATH} ${APPARMOR_DISABLE_DIR}/bwrap-userns-restrict; sudo apparmor_parser -r ${UBUNTU_PROFILE_PATH}`,
    "Then run this check again.",
    `Why Ubuntu does this: ${UBUNTU_USERNS_URL}`,
  ];
  if (copy.state === "used") {
    return [
      `Cause: the runner's own bubblewrap copy is in use, and AppArmor still refuses its second level. The profile for the copy (${DOCTOR_PROFILE_PATH}) is probably not loaded.`,
      `Fix: ${COPY_INSTALL_COMMAND} (it loads the profile; running it again changes nothing that is already in place). Then run this check again.`,
    ];
  }
  const handIntro = "By hand instead (this changes Ubuntu's profile for every program that uses bubblewrap, and uses the same profile file as the copy, so do not do both):";
  const lead =
    copy.state === "absent"
      ? [
          `Fix: run ${COPY_INSTALL_COMMAND} (fx-runner setup offers the same step). It asks once for administrator rights (sudo), puts a root-owned copy of bubblewrap with its own AppArmor profile in place, and leaves Ubuntu's profile for the system bubblewrap as it is. Then run this check again.`,
          "Without administrator rights the engine's sandbox cannot start on this machine, and nothing here changes that.",
          handIntro,
        ]
      : [
          `The runner's own bubblewrap copy is there but is not used: ${copy.why}.`,
          `Fix: run ${COPY_INSTALL_COMMAND}; it refreshes a copy it made and says what is wrong with one it did not make. Then run this check again.`,
          handIntro,
        ];
  return [...lead, ...byHand.map((text) => (text === "" ? "" : `  ${text}`))];
}
