// Runs one short process to its end (output is not read) and kills its whole process group at the timeout, so a grandchild (git, gh) cannot outlive it.
// Resolves true only for exit code 0. Never rejects. Used by the engine host for the engine's inbox reader and team-log poll.
import { spawn } from "node:child_process";

export function runProcess(spec) {
  return new Promise((resolve) => {
    let child;
    let timer;
    const finish = (ok) => {
      clearTimeout(timer);
      resolve(ok);
    };
    try {
      // Output is not read: stdio is ignored, so no pipe can outlive the child. Detached makes the child lead its own process group.
      child = spawn(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: "ignore", windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
    timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL"); // the group: the child leads it because it is detached
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    }, spec.timeoutMs);
  });
}
