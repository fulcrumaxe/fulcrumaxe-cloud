// The record mode's watch over its agents, as a process of its own in its own group, so that no signal to the test run reaches it. Argument: the test worker's pid,
// the pids of the run above it, and the files that say a run was told to stop. Standard input: "+<pid>" and "-<pid>" for each agent's process group.
// It ends every listed group when the worker's pipe closes (the worker died, however), and when a process above it dies or a stop file appears; then the worker too.
import { readFileSync, statSync } from "node:fs";

const { worker, above, stops } = JSON.parse(process.argv[2]);
const groups = new Set();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});

const end = (andWorker) => {
  for (const pid of [...groups].map((group) => -group).concat(andWorker ? [worker] : [])) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  process.exit(0);
};
const gone = (pid) => {
  try {
    // A process that has ended and is not yet collected counts as gone.
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).startsWith("Z");
  } catch {
    return true;
  }
};

let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  const lines = (rest + data).split("\n");
  rest = lines.pop();
  for (const line of lines) {
    const pid = Number(line.slice(1));
    if (!Number.isInteger(pid) || pid < 2) continue;
    if (line[0] === "+") groups.add(pid);
    else groups.delete(pid);
  }
});
process.stdin.on("end", () => end(false));
process.stdin.on("error", () => end(false));
// A stop file left by an earlier run (killed, or cut off by the power) carries a process number that can be given out again: only one written since this run began counts.
const began = Date.now() - 5_000;
const told = (file) => (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= began;
setInterval(() => {
  if (above.some(gone) || stops.some(told)) end(true);
}, 200);
