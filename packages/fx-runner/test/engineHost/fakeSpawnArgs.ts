import { CLOSE_EXTRA_FDS } from "../../src/sandbox/serviceSandbox.js";

/**
 * The argument list a test hands to the fake CLI: the real vector without the `--model <id>` pair. The test guard refuses any spawn whose argv names the vendor's model,
 * and the fake ignores the flag. The recorded spec keeps the real vector, so the argv assertions still see `--model`.
 */
export function fakeSpawnArgs(args: readonly string[]): string[] {
  const out = [...args];
  const i = out.indexOf("--model");
  if (i !== -1) out.splice(i, 2);
  return out;
}

/** A guest runtime whose launch hands the fake the vector without `--model <id>` (see `fakeSpawnArgs`). */
export function fakeLaunchRuntime<R extends { launch: (spec: never) => unknown }>(rt: R): R {
  const launch = rt.launch as (spec: { args: string[] }) => unknown;
  return { ...rt, launch: (spec: { args: string[] }) => launch({ ...spec, args: fakeSpawnArgs(spec.args) }) } as unknown as R;
}

/** The programs the default launch is built from in a test: nothing here is run (the fake CLI is started directly, past the chain). */
export const SCOPE_TOOLS = { systemdRun: "systemd-run", env: "env", python3: "python3" } as const;

/** Where the host's own program starts in a launch vector: after the LAST descriptor closer's words (the chain has one before systemd-run and one inside the scope) when the chain has them (`python3 -I -S -c <closer> <keep> --`), else after the first `--`. */
export function programStart(args: readonly string[]): number {
  const closer = args.lastIndexOf(CLOSE_EXTRA_FDS);
  return closer === -1 ? args.indexOf("--") + 1 : closer + 3;
}
