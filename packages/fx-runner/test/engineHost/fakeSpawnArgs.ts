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
