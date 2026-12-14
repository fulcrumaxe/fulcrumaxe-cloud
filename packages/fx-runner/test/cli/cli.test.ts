import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { PACKAGE_DIR } from "../helpers/srcFiles.js";

async function run(argv: string[], home: string | null = "/nonexistent-home"): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runCli({ argv, home: home ?? undefined, stdout: (t) => (out += t), stderr: (t) => (err += t) });
  return { code, out, err };
}

describe("command line", () => {
  it("prints usage for --help (exit 0) and for no command (exit 2)", async () => {
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("register (--code-stdin | --code-file <path>)");
    expect((await run([])).code).toBe(2);
  });

  it("prints the version for --version and -V (exit 0), and says it is a run from source", async () => {
    for (const flag of ["--version", "-V"]) {
      const result = await run([flag]);
      expect(result.code).toBe(0);
      expect(result.out).toBe("fx-runner 0.1.13 (from source)\n");
    }
  });

  it("takes --sandbox-only for doctor only", async () => {
    expect((await run(["status", "--sandbox-only"])).code).toBe(2);
    expect((await run(["doctor", "--sandbox-only=yes"])).code).toBe(2);
  });

  it("refuses an unknown command, an unknown or repeated option, a stray argument, and a missing value, all with exit 2", async () => {
    for (const argv of [["frobnicate"], ["constructor"], ["status", "--verbose"], ["status", "extra"], ["revoke", "--reason"], ["revoke", "--local=yes"], ["revoke", "--local", "--local"], ["register", "--code"], ["register", "--code-file"]]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.out).toBe("");
    }
  });

  it("accepts --name=value as well as --name value", async () => {
    const result = await run(["revoke", "--reason=x", "--local"], "/nonexistent-home");
    expect(result.code).not.toBe(2);
  });

  it("without a usable home directory it says so rather than writing into the current directory", async () => {
    const result = await run(["status"], null);
    expect(result.code).toBe(1);
    expect(result.err).toContain("home directory");
  });

  it("keeps the registration code out of argv-derived error text, and refuses --code outright", async () => {
    for (const code of ["--code", "--code=fxrr_secretsecretsecretsecretsecretsecret"]) {
      const result = await run(["register", ...(code === "--code" ? [code, "fxrr_secretsecretsecretsecretsecretsecret"] : [code]), "--credential-mode", "nope", "--cloud-url", "https://example.com"]);
      expect(result.code).toBe(2);
      expect(result.err).not.toContain("secretsecret");
      expect(result.err).toContain("--code-stdin");
      expect(result.err).toContain("--code-file");
    }
  });
});

describe("bin/fx-runner.mjs", () => {
  const text = readFileSync(path.join(PACKAGE_DIR, "bin", "fx-runner.mjs"), "utf8");

  it("reads the environment only by name, never as a whole", () => {
    const reads = [...text.matchAll(/process\.env(\.\w+|\[[^\]]*\]|[^\w.[])/g)].map((m) => m[1]);
    // the entry filter (process.env.PATH) lives in bin/entryPath.mjs, imported first; ".PATH" at the doctor host is the engine host-tools probe (hasCommand), a by-name read
    expect(reads).toEqual([".PATH", ".HOME", ".XDG_CACHE_HOME", ".HOME", ".ANTHROPIC_API_KEY", ".ANTHROPIC_AUTH_TOKEN", ".FX_RUNNER_SERVICE", ".PATH", ".HOME", ".FX_RUNNER_HOME", ".XDG_CACHE_HOME", ".PATH", ".XDG_RUNTIME_DIR", ".DBUS_SESSION_BUS_ADDRESS", ".PATH", ".HOME", ".XDG_RUNTIME_DIR", ".DBUS_SESSION_BUS_ADDRESS", ".AUTONOMOUS_TEAM_STATE_DIR", ".LANG", ".HOME", ".USER", ".LOGNAME", ".LANG", ".LC_ALL", ".TMPDIR", ".HOME", ".FX_ENGINE_CLAUDE", ".HOME", ".FX_RUNNER_HOME", ".HOME", ".FX_RUNNER_HOME", ".HOME", ".FX_RUNNER_HOME", ".HOME", ".FX_RUNNER_HOME", "[SUBSCRIPTION_TOKEN_VAR]", ".HOME", ".FX_RUNNER_HOME", ".HOME", ".FX_RUNNER_HOME", ".AUTONOMOUS_TEAM_STATE_DIR", ".FX_RUNNER_SEARCH_ROOTS", ".FX_ENGINE_CLAUDE", ".FX_ENGINE_DIR", ".FX_ENGINE_CLAUDE", "[name]", ".FX_ENGINE_HOST_PATH", ".FX_ENGINE_TRUSTED_ROOT", ".FX_RUNNER_PROTECTION_BYPASS_FILE", ".XDG_CACHE_HOME", ".HOME", ".XDG_CACHE_HOME", ".TERM", ".XDG_RUNTIME_DIR", ".FX_ENGINE_SUPERVISE", ".PATH", ".HOME", ".USER", ".LOGNAME", ".LANG", ".LC_ALL", ".TMPDIR", ".XDG_CONFIG_HOME", ".XDG_DATA_HOME", ".XDG_CACHE_HOME", ".FX_ENGINE_SUPERVISE", ".PATH", ".HOME", ".SHELL", ".XDG_CACHE_HOME", ".XDG_RUNTIME_DIR", ".XDG_CONFIG_HOME", ".HOME", ".XDG_RUNTIME_DIR", ".DBUS_SESSION_BUS_ADDRESS", ".PATH", ".LANG", ".LC_ALL", ".TZ", ".FONTCONFIG_FILE", ".FONTCONFIG_PATH", ".HOME", ".PATH", ".PLAYWRIGHT_BROWSERS_PATH", ".HOME", ".XDG_CONFIG_HOME", ".XDG_CACHE_HOME", ".PATH"]);
    expect(text).not.toMatch(/\.\.\.\s*process|Object\.\w+\(\s*process\.env|globalThis|\bglobal\b/);
  });

  it("starts the self-update start check in a fresh launch directory, never in the inherited working directory (D#6 RUNNER-CWD-1)", () => {
    expect(text).toContain("place = openLaunchDir(launch);");
    expect(text).toContain("spawn(file, args, { cwd: place.dir, env,");
    expect([...text.matchAll(/\bspawn\(file,/g)]).toHaveLength(1);
  });
});
