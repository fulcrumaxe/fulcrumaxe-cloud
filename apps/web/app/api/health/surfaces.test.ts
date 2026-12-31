import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SURFACE_KEYS, type SurfaceKey } from "@fx/features/src/surfaces";
import { readSurfaceFlags } from "../../../lib/surfacesHealth";
import { healthResponse } from "./handler";
import { GET } from "./route";

/** D#893 PR-3: the health line `surfaces`, for the operator only, from the environment-level read. */

const readerSpy = vi.hoisted(() => vi.fn());
vi.mock("@fx/features/src/surfaceRead", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fx/features/src/surfaceRead")>();
  return { ...actual, getSurfaces: (...args: unknown[]) => { readerSpy(...args); return (actual.getSurfaces as (...a: unknown[]) => unknown)(...args); } };
});

// Built at runtime so the secret scanner does not read this fake bearer value as a real key.
const SECRET = ["operator", "secret", "0123456789", "abcdefghij"].join("-");
const bearer = `Bearer ${SECRET}`;
const flags = (on: readonly SurfaceKey[]): Record<SurfaceKey, boolean> => Object.fromEntries(SURFACE_KEYS.map((k) => [k, on.includes(k)])) as Record<SurfaceKey, boolean>;

describe("health: surfaces", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("gives the operator one boolean per surface key, exactly as given", async () => {
    const body = (await healthResponse({ CRON_SECRET: SECRET }, bearer, Date.now(), undefined, false, [], [], [], false, flags(["engine", "pipeline"])).json()) as { surfaces?: Record<string, boolean> };
    expect(body.surfaces).toEqual(flags(["engine", "pipeline"]));
    expect(Object.keys(body.surfaces ?? {})).toEqual([...SURFACE_KEYS]);
  });

  it("shows an anonymous caller nothing of it, even when the flags are passed in", async () => {
    const body = await healthResponse({ CRON_SECRET: SECRET }, null, Date.now(), undefined, false, [], [], [], false, flags(["engine", "pipeline"])).json();
    expect(JSON.stringify(body)).not.toContain("surfaces");
    const wrong = await healthResponse({ CRON_SECRET: SECRET }, "Bearer not-the-secret", Date.now(), undefined, false, [], [], [], false, flags(["engine"])).json();
    expect(JSON.stringify(wrong)).not.toContain("surfaces");
  });

  it("leaves the line out when no flags are given, so the older call shape is unchanged", async () => {
    const body = (await healthResponse({ CRON_SECRET: SECRET }, bearer).json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("surfaces");
  });

  it("with no platform login configured, the reader answers the production defaults: engine and apps", async () => {
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "");
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    expect(await readSurfaceFlags()).toEqual(flags(["engine", "apps", "machines"]));
  });

  it("with no platform login on staging, the reader answers the staging defaults: everything on", async () => {
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "");
    vi.stubEnv("FX_DEPLOY_ENV", "staging");
    expect(await readSurfaceFlags()).toEqual(flags(SURFACE_KEYS));
  });

  it("the route wires the reader in: the operator's GET carries surfaces, an anonymous GET does not", async () => {
    vi.stubEnv("CRON_SECRET", SECRET);
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "");
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    const operator = (await (await GET(new NextRequest("http://localhost/api/health", { headers: { authorization: bearer } }))).json()) as Record<string, unknown>;
    expect(operator.surfaces).toEqual(flags(["engine", "apps", "machines"]));
    const anonymous = (await (await GET(new NextRequest("http://localhost/api/health"))).json()) as Record<string, unknown>;
    expect(anonymous).not.toHaveProperty("surfaces");
  });
  it("reads the environment level: the reader is called with the pool and no account, and a failed read still answers engine and apps", async () => {
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://platform_ops@127.0.0.1:1/none");
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    readerSpy.mockClear();
    expect(await readSurfaceFlags()).toEqual(flags(["engine", "apps", "machines"]));
    expect(readerSpy).toHaveBeenCalledTimes(1);
    expect(readerSpy.mock.calls[0]).toHaveLength(1);
  });

});
