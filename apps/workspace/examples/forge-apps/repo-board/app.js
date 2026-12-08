// A sample workspace app. It runs in a sandboxed frame with no access to the workspace; it can only ask the shell, over the one port the shell hands it,
// and the shell answers only what the owner approved (here: repos:read). A classic script on purpose: the frame's content rules allow scripts from the
// app's own origin only, and nothing inline.
const status = document.getElementById("status");
const list = document.getElementById("repos");

function show(result) {
  const repos = result && Array.isArray(result.data) ? result.data : [];
  list.replaceChildren(...repos.map((r) => {
    const li = document.createElement("li");
    li.textContent = typeof r.product === "string" ? r.product : "Unknown repo";
    return li;
  }));
  status.textContent = repos.length === 0 ? "No repos yet." : `${repos.length} repo(s).`;
}

window.addEventListener("message", (e) => {
  if (e.source !== parent || e.ports.length === 0) return; // only the shell's reply counts
  const port = e.ports[0];
  port.onmessage = (m) => {
    const d = m.data;
    if (d && d.ok === true) show(d.result);
    else status.textContent = "The workspace said no: " + (d && d.error ? d.error.code : "unknown");
  };
  port.postMessage({ v: 1, id: "1", op: "repos.list", args: {} });
});
parent.postMessage({ v: 1, type: "hello" }, "*");
