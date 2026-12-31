// The Machines app as every start loads it: its name in the launcher and nothing more. The window (runners-app.js) is fetched with import() the first time it is opened, so it is not in the
// boot budget.
const FULC = window.FULC;
if (!FULC || typeof FULC.register !== "function") {
  throw new Error("Runners app: the FULC SDK global is missing");
}

// The browser keeps a failed import(), so the words name a reload and never promise a retry.
const NOT_LOADED = "The Machines app could not be loaded. Reload the page to see it.";
let windowModule = null;
const loadWindow = () => (windowModule = windowModule || import("./runners-app.js"));

/** One open window: the same `launch` and `destroy` as the app itself, from before it has arrived. */
function openWindow(contentEl, launchArg) {
  let app = null;
  let closed = false;
  let arg = launchArg;
  const say = (text, role) => {
    const p = contentEl.ownerDocument.createElement("p");
    p.setAttribute("role", role);
    p.setAttribute("data-testid", "runners-loading");
    p.textContent = text;
    contentEl.replaceChildren(p);
  };
  say("Loading…", "status");
  loadWindow().then(
    (m) => {
      if (!closed) app = m.mountApp(contentEl, arg);
    },
    () => {
      if (!closed) say(NOT_LOADED, "alert");
    },
  );
  return {
    launch: (next) => (app ? app.launch(next) : (arg = next)),
    destroy: () => {
      closed = true;
      if (app) app.destroy();
      else contentEl.replaceChildren();
    },
  };
}

let current = null;

FULC.register({
  id: "runners",
  title: "Machines",
  keywords: ["Runners"],
  icon: "▣",
  defaultSize: { w: 900, h: 620 },
  onOpen({ contentEl, launchArg }) {
    if (current) current.destroy();
    current = openWindow(contentEl, launchArg);
  },
  onLaunch({ launchArg }) {
    if (current) current.launch(launchArg);
  },
  onClose() {
    if (current) current.destroy();
    current = null;
  },
});
