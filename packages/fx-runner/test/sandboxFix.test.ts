import { describe, expect, it } from "vitest";
import type { SandboxReason } from "../src/sandbox/probe.js";
import { DOCTOR_PROFILE_PATH, LEGACY_PROFILE_PATH, UBUNTU_PROFILE_PATH, loadedProfileNames, readAppArmorFacts, type AppArmorFacts, APPARMOR_PROFILE_PATH, CLAUDE_SANDBOX_DOC_URL, DEFAULT_BWRAP_PATH, UBUNTU_USERNS_URL, apparmorProfile, detectDistro, sandboxFixLines, type Distro } from "../src/sandbox/sandboxFix.js";

const osRelease = (...lines: string[]): string => `${lines.join("\n")}\n`;
const detect = (text: string | undefined, over: { platform?: NodeJS.Platform; nixosMarker?: boolean } = {}): Distro => detectDistro({ platform: over.platform ?? "linux", osRelease: text, nixosMarker: over.nixosMarker ?? false });

describe("which distro this is", () => {
  it("reads the machine's own ID first, then the families it says it is like", () => {
    expect(detect(osRelease('NAME="Debian GNU/Linux"', "ID=debian"))).toBe("debian");
    expect(detect(osRelease('NAME="Ubuntu"', "ID=ubuntu", "ID_LIKE=debian"))).toBe("ubuntu");
    expect(detect(osRelease('ID="pop"', 'ID_LIKE="ubuntu debian"'))).toBe("ubuntu");
    expect(detect(osRelease("ID=linuxmint", "ID_LIKE=ubuntu debian"))).toBe("ubuntu");
    expect(detect(osRelease("ID=fedora"))).toBe("fedora");
    expect(detect(osRelease('ID="rhel"', 'ID_LIKE="fedora"'))).toBe("fedora");
    expect(detect(osRelease("ID=arch"))).toBe("arch");
    expect(detect(osRelease("ID=manjaro", "ID_LIKE=arch"))).toBe("arch");
    expect(detect(osRelease("ID=nixos"))).toBe("nixos");
    expect(detect(osRelease("ID=alpine"))).toBe("other");
    expect(detect(undefined)).toBe("other");
  });

  it("NixOS is also told by its marker file, and macOS by the platform", () => {
    expect(detect(undefined, { nixosMarker: true })).toBe("nixos");
    expect(detect(osRelease("ID=ubuntu"), { nixosMarker: true })).toBe("nixos");
    expect(detect(undefined, { platform: "darwin" })).toBe("macos");
  });
});

const FREE: AppArmorFacts = { loaded: [], files: { ubuntu: false, legacy: false, ours: false } };
const link = (text: string): string => `Claude Code sandboxing: ${text}`;

describe("the exact fix text, per distro", () => {
  const missing: Array<[Distro, string[]]> = [
    ["debian", ["Run: sudo apt-get install -y bubblewrap socat"]],
    ["ubuntu", ["Run: sudo apt-get install -y bubblewrap socat"]],
    ["fedora", ["Run: sudo dnf install -y bubblewrap socat"]],
    ["arch", ["Run: sudo pacman -S --needed bubblewrap socat"]],
    ["nixos", ["Add this to your NixOS configuration: environment.systemPackages = [ pkgs.bubblewrap pkgs.socat ];", "Then run: sudo nixos-rebuild switch"]],
    ["other", ["Install bubblewrap (bwrap) and socat with your package manager, and allow unprivileged user namespaces (user.max_user_namespaces above 0)."]],
  ];
  for (const reason of ["bwrap_missing", "socat_missing"] as const) {
    for (const [distro, lines] of missing) {
      it(`${reason} on ${distro}`, () => {
        expect(sandboxFixLines(distro, reason)).toEqual([...lines, link(CLAUDE_SANDBOX_DOC_URL)]);
      });
    }
  }

  it("macOS has nothing to install", () => {
    expect(sandboxFixLines("macos", "probe_failed_other")).toEqual(["macOS has the sandbox built in (Seatbelt); there is nothing to install."]);
  });

  it("probe_failed_other on a known distro adds the install line and the user-namespace pointer", () => {
    expect(sandboxFixLines("fedora", "probe_failed_other")).toEqual(["Run: sudo dnf install -y bubblewrap socat", `Check that unprivileged user namespaces are allowed. ${link(CLAUDE_SANDBOX_DOC_URL)}`]);
    expect(sandboxFixLines("other", "probe_failed_other")).toEqual(sandboxFixLines("other", "bwrap_missing"));
  });

  it("userns_disabled gives the sysctl for the standard and the older Debian setting", () => {
    expect(sandboxFixLines("debian", "userns_disabled")).toEqual([
      "Turn unprivileged user namespaces on: sudo sysctl -w user.max_user_namespaces=15000 (and, on older Debian kernels, sudo sysctl -w kernel.unprivileged_userns_clone=1).",
      "To keep it after a restart, put the same setting in a file under /etc/sysctl.d/.",
      link(CLAUDE_SANDBOX_DOC_URL),
    ]);
  });

  it("the AppArmor profile names the bubblewrap the probe found, not a fixed path; an odd path falls back to the usual one", () => {
    const text = sandboxFixLines("ubuntu", "apparmor_userns_restricted", "/opt/tools/bin/bwrap", FREE).join("\n");
    expect(text).toContain("  profile fx-runner-bwrap /opt/tools/bin/bwrap flags=(unconfined) {");
    expect(text).not.toContain("/usr/bin/bwrap");
    // The default-named profile is what the server bootstrap pins; it is unchanged.
    expect(apparmorProfile(undefined)).toContain("profile bwrap /usr/bin/bwrap flags=(unconfined) {");
    expect(APPARMOR_PROFILE_PATH).toBe("/etc/apparmor.d/bwrap");
    for (const odd of ["relative/bwrap", "/opt/a b/bwrap", "/opt/../bwrap", "/opt/x{y}/bwrap", "/opt/x\nprofile evil", ""]) {
      expect(apparmorProfile(odd).join("\n"), odd).toContain(`profile bwrap ${DEFAULT_BWRAP_PATH} flags=(unconfined)`);
    }
  });

  it("not shipped and still blocked: the exact text, with the profile under its own name and the weaker switch after it", () => {
    const lines = sandboxFixLines("ubuntu", "apparmor_userns_restricted", undefined, FREE);
    expect(lines).toEqual([
      "Preferred: allow user namespaces for bubblewrap only. Save this as a new file, /etc/apparmor.d/fx-runner-bwrap:",
      "  abi <abi/4.0>,",
      "",
      "  profile fx-runner-bwrap /usr/bin/bwrap flags=(unconfined) {",
      "    userns,",
      "",
      "    include if exists <local/fx-runner-bwrap>",
      "  }",
      "The profile names the bubblewrap that was tested; if that path is a link, name the file it points to.",
      "Trade-off: with this profile any local program can create user namespaces by running that bubblewrap.",
      "Then load it: sudo apparmor_parser -r /etc/apparmor.d/fx-runner-bwrap",
      "Weaker (it lifts the restriction for every program on this machine): sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0",
      `Why Ubuntu does this: ${UBUNTU_USERNS_URL}`,
      link(CLAUDE_SANDBOX_DOC_URL),
    ]);
  });

describe("AppArmor advice never overwrites a profile that is there", () => {
  const facts = (over: { loaded?: string[] | undefined; ubuntu?: boolean; legacy?: boolean; ours?: boolean }): AppArmorFacts => ({
    loaded: "loaded" in over ? over.loaded : [],
    files: { ubuntu: over.ubuntu ?? false, legacy: over.legacy ?? false, ours: over.ours ?? false },
  });
  const advice = (f: AppArmorFacts | undefined): string => sandboxFixLines("ubuntu", "apparmor_userns_restricted", undefined, f).join("\n");
  /** Every path the advice tells the person to save a profile to. */
  const savedPaths = (text: string): string[] => [...text.matchAll(/Save this as (?:a new file, )?(\/etc\/apparmor\.d\/[\w.-]+)/g)].map((m) => m[1]!);

  it("Ubuntu's profile shipped and loaded: nothing is saved, and Ubuntu's profile is named as the active one", () => {
    const text = advice(facts({ ubuntu: true, loaded: ["bwrap", "unpriv_bwrap"] }));
    expect(savedPaths(text)).toEqual([]);
    expect(text).toContain(`That is Ubuntu's own profile (${UBUNTU_PROFILE_PATH})`);
    expect(text).not.toContain("profile fx-runner-bwrap");
  });

  it("shipped but not loaded: load Ubuntu's own first, and offer nothing to save", () => {
    const text = advice(facts({ ubuntu: true }));
    expect(text).toContain(`Load it first: sudo apparmor_parser -r ${UBUNTU_PROFILE_PATH}`);
    expect(savedPaths(text)).toEqual([]);
    expect(text).not.toContain("profile fx-runner-bwrap");
  });

  it("not shipped and bubblewrap still blocked: our profile, as a new file under its own name", () => {
    const text = advice(facts({}));
    expect(savedPaths(text)).toEqual([DOCTOR_PROFILE_PATH]);
    expect(text).toContain("profile fx-runner-bwrap /usr/bin/bwrap flags=(unconfined) {");
    expect(text).not.toMatch(/^\s*profile bwrap /m);
    expect(text).toContain(`Then load it: sudo apparmor_parser -r ${DOCTOR_PROFILE_PATH}`);
  });

  it("not shipped and user namespaces work: the doctor has no AppArmor advice to give, because the probe passed and this text is never asked for", () => {
    // The advice is printed only under a failed probe; any other reason leaves the AppArmor facts unused.
    expect(sandboxFixLines("ubuntu", "probe_failed_other", undefined, facts({}))).toEqual(sandboxFixLines("ubuntu", "probe_failed_other"));
    expect(sandboxFixLines("ubuntu", "probe_failed_other", undefined, facts({})).join("\n")).not.toContain("apparmor_parser");
  });

  it("the kernel's list could not be read and no profile file exists: our profile is still offered, as a new file", () => {
    expect(savedPaths(advice(facts({ loaded: undefined })))).toEqual([DOCTOR_PROFILE_PATH]);
    expect(savedPaths(advice(undefined))).toEqual([DOCTOR_PROFILE_PATH]);
  });

  it("an existing profile named bwrap is loaded: say so, add nothing", () => {
    const text = advice(facts({ loaded: ["bwrap"], legacy: true }));
    expect(text).toContain("A bubblewrap profile is already loaded (bwrap)");
    expect(savedPaths(text)).toEqual([]);
    expect(text).toContain("change it instead of adding a new one");
  });

  it("a profile file for bwrap on disk that is not loaded: load that file, never save over it", () => {
    const text = advice(facts({ legacy: true }));
    expect(text).toContain(`sudo apparmor_parser -r ${LEGACY_PROFILE_PATH}`);
    expect(savedPaths(text)).toEqual([]);
  });

  it("both the older file and ours on disk, not loaded: the older one is named", () => {
    const text = advice(facts({ legacy: true, ours: true }));
    expect(text).toContain(`sudo apparmor_parser -r ${LEGACY_PROFILE_PATH}`);
    expect(text).not.toContain(`sudo apparmor_parser -r ${DOCTOR_PROFILE_PATH}`);
  });

  it("our own file on disk that is not loaded: load it, never save over it", () => {
    const text = advice(facts({ ours: true }));
    expect(text).toContain(`sudo apparmor_parser -r ${DOCTOR_PROFILE_PATH}`);
    expect(savedPaths(text)).toEqual([]);
  });

  it("no advice, in any combination of facts, tells the person to save to a path that already exists", () => {
    const flags = [false, true];
    let checked = 0;
    for (const ubuntu of flags) for (const legacy of flags) for (const ours of flags) for (const loaded of [undefined, [], ["bwrap"], ["fx-runner-bwrap"], ["unpriv_bwrap"]]) {
      const f = facts({ ubuntu, legacy, ours, loaded });
      const existing = new Set([ubuntu ? UBUNTU_PROFILE_PATH : "", legacy ? LEGACY_PROFILE_PATH : "", ours ? DOCTOR_PROFILE_PATH : ""]);
      const text = advice(f);
      for (const saved of savedPaths(text)) expect(existing.has(saved), JSON.stringify(f)).toBe(false);
      // A profile is only ever printed under a name that is not already loaded.
      for (const m of text.matchAll(/^\s*profile (\S+) /gm)) expect(loaded ?? [], JSON.stringify(f)).not.toContain(m[1]);
      expect(text, JSON.stringify(f)).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
      checked += 1;
    }
    expect(checked).toBe(40);
  });

  it("only unpriv_bwrap loaded, or only fx-runner-bwrap loaded: either counts as a bubblewrap profile, so nothing is saved", () => {
    for (const name of ["unpriv_bwrap", "fx-runner-bwrap"]) {
      const text = advice(facts({ loaded: [name] }));
      expect(text, name).toContain(`A bubblewrap profile is already loaded (${name})`);
      expect(savedPaths(text), name).toEqual([]);
    }
  });

  it("when the kernel's list is unreadable the file branches say 'may not be loaded' and keep the reload command; when it is known they say 'is not loaded'", () => {
    const cases: Array<[string, Partial<Record<"ubuntu" | "legacy" | "ours", boolean>>, string]> = [
      ["ubuntu", { ubuntu: true }, UBUNTU_PROFILE_PATH],
      ["legacy", { legacy: true }, LEGACY_PROFILE_PATH],
      ["ours", { ours: true }, DOCTOR_PROFILE_PATH],
    ];
    for (const [name, over, file] of cases) {
      const unknown = advice(facts({ ...over, loaded: undefined }));
      expect(unknown, name).toContain("may not be loaded");
      expect(unknown, name).toContain("could not read the kernel's list");
      expect(unknown, name).not.toContain("is not loaded");
      expect(unknown, name).toContain(`sudo apparmor_parser -r ${file}`);
      const known = advice(facts({ ...over, loaded: [] }));
      expect(known, name).toContain("is not loaded");
      expect(known, name).not.toContain("may not be loaded");
      expect(known, name).toContain(`sudo apparmor_parser -r ${file}`);
    }
  });

  it("our file on disk while Ubuntu's profile is shipped: one line says to delete ours so it cannot shadow Ubuntu's, whether or not Ubuntu's is loaded", () => {
    const line = `${DOCTOR_PROFILE_PATH} is also on disk: delete it so it cannot shadow Ubuntu's profile`;
    expect(advice(facts({ ubuntu: true, ours: true }))).toContain(line);
    expect(advice(facts({ ubuntu: true, ours: true, loaded: ["bwrap"] }))).toContain(line);
    expect(advice(facts({ ubuntu: true, ours: true })).split(line).length).toBe(2);
    expect(advice(facts({ ubuntu: true }))).not.toContain("delete it");
    expect(advice(facts({ ubuntu: true, loaded: ["bwrap"] }))).not.toContain("delete it");
    expect(advice(facts({ ours: true }))).not.toContain("delete it");
  });

  it("the facts are read through the probe's own readers, and a list that cannot be read stays unknown", () => {
    const read = readAppArmorFacts({
      isFile: (target) => target === UBUNTU_PROFILE_PATH,
      readText: (target) => (target === "/sys/kernel/security/apparmor/profiles" ? "bwrap (enforce)\nunpriv_bwrap (enforce)\nsnap.x (complain)\n" : undefined),
    });
    expect(read).toEqual({ loaded: ["bwrap", "unpriv_bwrap", "snap.x"], files: { ubuntu: true, legacy: false, ours: false } });
    expect(readAppArmorFacts({ isFile: () => false, readText: () => undefined }).loaded).toBeUndefined();
    expect(loadedProfileNames("")).toEqual([]);
    // All three files present: each flag comes from its own path.
    const all = readAppArmorFacts({ isFile: (t) => [UBUNTU_PROFILE_PATH, LEGACY_PROFILE_PATH, DOCTOR_PROFILE_PATH].includes(t), readText: () => undefined });
    expect(all.files).toEqual({ ubuntu: true, legacy: true, ours: true });
    for (const [key, path] of [["ubuntu", UBUNTU_PROFILE_PATH], ["legacy", LEGACY_PROFILE_PATH], ["ours", DOCTOR_PROFILE_PATH]] as const) {
      const one = readAppArmorFacts({ isFile: (t) => t === path, readText: () => undefined }).files;
      expect(one, key).toEqual({ ubuntu: key === "ubuntu", legacy: key === "legacy", ours: key === "ours" });
    }
  });
});

  it("NixOS with user namespaces off gets the declarative setting and a rebuild, never /etc/sysctl.d", () => {
    const lines = sandboxFixLines("nixos", "userns_disabled");
    expect(lines).toEqual([
      'Add this to your NixOS configuration: boot.kernel.sysctl."user.max_user_namespaces" = 15000;',
      "If your configuration sets security.allowUserNamespaces = false, set it to true instead.",
      "Then run: sudo nixos-rebuild switch",
      link(CLAUDE_SANDBOX_DOC_URL),
    ]);
    expect(lines.join("\n")).not.toMatch(/sysctl\.d|sysctl -w/);
  });

  it("the two links are the single constants C16 names", () => {
    expect(UBUNTU_USERNS_URL).toBe("https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces");
    expect(CLAUDE_SANDBOX_DOC_URL).toBe("https://code.claude.com/docs/en/sandboxing");
  });

  it("never suggests nix-env, on NixOS or anywhere", () => {
    const distros: Distro[] = ["debian", "ubuntu", "fedora", "arch", "nixos", "macos", "other"];
    const reasons: SandboxReason[] = ["bwrap_missing", "socat_missing", "userns_disabled", "apparmor_userns_restricted", "probe_failed_other"];
    for (const distro of distros) for (const reason of reasons) expect(sandboxFixLines(distro, reason).join("\n"), `${distro} ${reason}`).not.toMatch(/nix-env/);
  });
});
