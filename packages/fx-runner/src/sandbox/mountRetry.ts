/**
 * One retry for a sandbox that could not be set up because a mount went away under it. `--ro-bind / /` binds every mount on the machine and then
 * remounts each one read-only; a short-lived mount that is not ours (a container runtime's, say) can be unmounted between those two steps, and
 * bubblewrap then fails before it starts anything. The same arguments are run once more, never looser ones, and only when the command inside
 * demonstrably did not start: it is run behind a shell line that prints a mark first, so a command that ran leaves the mark.
 */
import { printable } from "../commands/logs.js";

/** Printed on the error stream just before the command takes over. */
export const STARTED_MARK = "fx-command-started";

/** The options that put the machine's whole file system in the view. */
const WHOLE_BINDS = new Set(["--ro-bind", "--bind", "--dev-bind"]);

/**
 * `args` (bubblewrap's, with `--` before the command) with the command put behind the mark. The command and its arguments are passed on untouched.
 *
 * Only a view that binds the whole machine is marked, the one a stranger's mount can fail. A view built from a few binds (the Nix client's) need not
 * hold `/bin/sh`, so a shell line in front would stop its program from ever starting: it runs as it is, and is not retried.
 */
export function withStartMark(args: readonly string[]): string[] {
  const split = args.indexOf("--");
  if (split < 0 || !args.slice(0, split).some((arg, i) => WHOLE_BINDS.has(arg) && args[i + 1] === "/" && args[i + 2] === "/")) return [...args];
  return [...args.slice(0, split + 1), "/bin/sh", "-c", `echo ${STARTED_MARK} >&2 && exec "$@"`, "fx-start", ...args.slice(split + 1)];
}

/** A mount point as one spelling: no doubled or trailing slash. */
const spelled = (target: string): string => target.replace(/\/{2,}/g, "/").replace(/(?<=.)\/$/, "");

/** How many words follow each option that puts a mount somewhere; the last of them is the destination. */
const MOUNT_OPTIONS: Readonly<Record<string, number>> = { "--bind": 2, "--bind-try": 2, "--ro-bind": 2, "--ro-bind-try": 2, "--dev-bind": 2, "--dev-bind-try": 2, "--tmpfs": 1, "--dev": 1, "--proc": 1 };

/** Where `args` themselves mount something, before the command. */
function ourMounts(args: readonly string[]): Set<string> {
  const end = args.indexOf("--");
  const found = new Set<string>();
  for (let i = 0; i < (end < 0 ? args.length : end); i++) {
    const words = MOUNT_OPTIONS[args[i]!];
    if (words === undefined) continue;
    const target = args[i + words];
    if (target !== undefined) found.add(spelled(target));
    i += words;
  }
  return found;
}

const REMOUNT_GONE = /^bwrap: Can't bind mount \/oldroot(\/.*?)? on \/newroot(\/.*?)?: Unable to apply mount flags: remount \/newroot(\/.+?): Invalid argument$/;

/**
 * The mount that went away, when `stderr` is bubblewrap's remount error and nothing else, and the path it names lies below one of our binds without
 * being one of our own mounts. Anything else (another error, a second line, a path we mounted) is undefined.
 */
export function vanishedMount(args: readonly string[], stderr: string): string | undefined {
  const lines = stderr.split("\n").filter((line) => line.trim() !== "");
  const match = lines.length === 1 ? lines[0]!.match(REMOUNT_GONE) : null;
  if (match === null) return undefined;
  const bound = spelled(match[2] ?? "/");
  const gone = spelled(match[3]!);
  const below = gone !== bound && gone.startsWith(bound === "/" ? "/" : `${bound}/`);
  return below && !ourMounts(args).has(gone) ? gone : undefined;
}

/** What a person is told when the second try failed the same way. */
export function mountSentence(mount: string): string {
  return `the sandbox could not be set up, twice: the mount at ${printable(mount, 60)} went away while bubblewrap was binding it`;
}

/**
 * Runs bubblewrap (`run` gets the arguments to use) and, for the one failure above, runs it once more with the same arguments. The outcome is the
 * last run's, with the mark taken out of its error stream; `mount` is set when both runs ended on a mount that went away.
 *
 * `harmless` is only for a command of the runner's own that does nothing (`true` inside a second bubblewrap): it is run as it is, without the shell
 * line, because that line would change what the nested test measures.
 */
export async function runWithMountRetry<T extends { code: number | null; stderr?: string; stdout?: string }>(args: readonly string[], run: (args: string[]) => Promise<T>, harmless = false): Promise<{ outcome: T; mount?: string }> {
  const marked = harmless ? [...args] : withStartMark(args);
  // Without a `--` there is no mark, so nothing can show that the command did not start: no retry.
  const gone = (out: T): string | undefined => ((harmless || marked.length > args.length) && out.code !== null && out.code !== 0 && (out.stdout ?? "") === "" ? vanishedMount(args, out.stderr ?? "") : undefined);
  const clean = (out: T): T => (out.stderr === undefined ? out : { ...out, stderr: out.stderr.replace(`${STARTED_MARK}\n`, "") });
  const first = await run(marked);
  if (gone(first) === undefined) return { outcome: clean(first) };
  const second = await run(marked);
  const mount = gone(second);
  return { outcome: clean(second), ...(mount === undefined ? {} : { mount }) };
}
