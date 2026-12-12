// A sample workspace app. It runs in a sandboxed frame with no access to the workspace; it can only ask the shell, over the one port the shell hands it, and the shell
// answers only what the owner approved (here: engine:repos:read to find the first engine repo, engine:timeline:read to list its events). A classic script on purpose:
// the frame's content rules allow scripts from the app's own origin only, and nothing inline.
const status = document.getElementById("status");
const list = document.getElementById("events");
let port = null;

function ask(id, op, args) {
  port.postMessage({ v: 1, id, op, args });
}

function showEvents(result) {
  const items = result && Array.isArray(result.items) ? result.items : [];
  list.replaceChildren(...items.map((e) => {
    const li = document.createElement("li");
    li.textContent = typeof e.kind === "string" ? e.kind : "Unknown event";
    return li;
  }));
  status.textContent = items.length === 0 ? "No events yet." : `${items.length} event(s).`;
}

function onAnswer(d) {
  if (!d || d.ok !== true) {
    status.textContent = "The workspace said no: " + (d && d.error ? d.error.code : "unknown");
    return;
  }
  if (d.id === "1") {
    const repos = d.result && Array.isArray(d.result.items) ? d.result.items : [];
    if (repos.length === 0 || typeof repos[0].repo_id !== "string") status.textContent = "No engine repos yet.";
    else ask("2", "engine.timeline", { id: repos[0].repo_id });
  } else if (d.id === "2") showEvents(d.result);
}

window.addEventListener("message", (e) => {
  if (e.source !== parent || e.ports.length === 0) return; // only the shell's reply counts
  port = e.ports[0];
  port.onmessage = (m) => onAnswer(m.data);
  ask("1", "engine.listRepos", {});
});
parent.postMessage({ v: 1, type: "hello" }, "*");
