import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CURRENT_PROTOCOL_VERSION, MEM_SYNC_CAPABILITY, type HelloMessage } from "@fulcrumaxe/runner-protocol";
import { createRunnerClient } from "../../src/daemon/client.js";
import { generateRunnerKey } from "../../src/keys.js";
import { slugOf } from "../../src/memorySync/files.js";
import { createMemorySync, type MemorySync } from "../../src/memorySync/sync.js";
import { manualClock, type ManualClock } from "../helpers/manualClock.js";
import { startStrictRunnerCloud, type StrictRunnerCloud } from "../helpers/strictRunnerCloud.js";
import { tempDir } from "../helpers/tempTree.js";

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
/** A memory file as Claude Code writes it. */
export const memoryFile = (name: string, body: string, type = "feedback", extra = ""): string => `---\nname: ${name}\ndescription: about ${name}\ntype: ${type}\n${extra}---\n\n${body}\n`;

export interface Rig {
  cloud: StrictRunnerCloud;
  clock: ManualClock;
  sync: MemorySync;
  /** The lines the runner said. */
  said: string[];
  home: string;
  stateDir: string;
  /** `<config dir>/projects/<slug>/memory`. */
  memoryDir: string;
  projectRoot: string;
  configDir: string;
  write(name: string, text: string): void;
  /** What the cloud was sent, in order, as the strict fake parsed it. */
  sentBodies(): string[];
  accepted: { value: boolean };
  bridge: { repos: Array<{ repo_gh_id: number; full_name: string; state_dir: string; repo_root: string }>; ok: boolean };
  close(): Promise<void>;
}

/** A runner with one project, a real temp home, the real client against the strict fake cloud, and a clock the test moves. */
export async function rig(options: { hello?: boolean; mkdir?: boolean } = {}): Promise<Rig> {
  const cloud = await startStrictRunnerCloud();
  const key = generateRunnerKey();
  cloud.trust(key.publicJwk);
  const client = createRunnerClient({ origin: cloud.origin, key, now: () => new Date(), fetchFn: fetch });
  const hello: HelloMessage = { protocol_version: CURRENT_PROTOCOL_VERSION, binary_version: "1.0.0", model_auth_present: false, isolation: "host_sandbox", capabilities: options.hello === false ? [] : [MEM_SYNC_CAPABILITY] };
  await client.hello(hello);
  const home = tempDir("fxr-memsync-");
  const stateDir = path.join(home, ".fx-runner");
  const projectRoot = path.join(home, "work", "proj.x");
  const configDir = path.join(home, ".claude");
  const memoryDir = path.join(configDir, "projects", slugOf(projectRoot), "memory");
  mkdirSync(projectRoot, { recursive: true });
  if (options.mkdir !== false) mkdirSync(memoryDir, { recursive: true });
  const clock = manualClock();
  const said: string[] = [];
  const accepted = { value: true };
  const bridge = { repos: [{ repo_gh_id: 7, full_name: "o/r", state_dir: path.join(home, ".state"), repo_root: projectRoot }], ok: true };
  const sync = createMemorySync({
    stateDir,
    uid: process.getuid?.(),
    clock,
    configDir,
    repos: () => (bridge.ok ? { ok: true, repos: bridge.repos } : { ok: false }),
    accepted: () => accepted.value,
    send: (message) => client.memorySync(message),
        fetchDown: () => client.memorySyncDown(),
    say: (line) => void said.push(line),
  });
  return {
    cloud,
    clock,
    sync,
    said,
    home,
    stateDir,
    memoryDir,
    projectRoot,
    configDir,
    accepted,
    bridge,
    write: (name, text) => writeFileSync(path.join(memoryDir, name), text),
    sentBodies: () => cloud.seen.filter((s) => s.path === "/api/runner/memory-sync").map((s) => JSON.stringify(s.body)),
    close: () => cloud.close(),
  };
}
