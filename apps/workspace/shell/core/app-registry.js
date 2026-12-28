// ── fulcrumaxe-os App Registry ────────────────────────────────────────────────
// Central registry for desktop apps. Each app module registers itself here.
// Apps implement: { id, title, icon, adminOnly, defaultSize, onOpen, onClose, onFocus, onResize, onHide, onShow }
// onOpen(contentEl, launchArg): launchArg is undefined unless another app opened this one with
//   FULCWM.open(id, arg); then it is a frozen plain JSON object of at most 1024 characters.
//   It is untrusted data: the receiving app validates each field it reads.
// onLaunch(launchArg): optional. The same call made while the app is ALREADY open: the shell goes to its window and hands
//   it the argument (same rules: frozen plain JSON, at most 1024 characters, untrusted). Without the hook it is ignored.
// onHide() / onShow(): optional. The shell calls them when it hides the window (minimized,
//   another workspace, the phone's one-window view) and when it shows it again.
// keywords: optional array of extra search words (fork edit, MC-10c). The launcher search matches the title and
//   each keyword, so an app renamed later is still found by its old name. Non-string entries are dropped.
// Entitlement fields: capability (default: 'app.<id>'), whenDenied ('show-locked' | 'hide')
(function () {
  'use strict';

  const apps = {};
  // D#37 WS-F9a: null means every registered app. Onboarding mode (core/onboarding-mode.js) narrows it to four
  // ids, and every reader below honours it, so no list and no FULCWM.open() can reach another app. One-way.
  let scope = null;
  // The Team app is absent for an account the engine has had nothing for (entitlements.js noEngine), from every list and from FULCWM.open().
  const gone = (id) => id === 'team' && !!(window.FULCSurfaces && window.FULCSurfaces.noEngine && window.FULCSurfaces.noEngine());
  const inScope = (id) => (scope === null || scope.indexOf(id) !== -1) && !gone(id);

  // An app module can run after boot has already shown the desktop (slow network, a deferred script). The dock and
  // the desktop icons were built from the registry as it stood then, so a late register() announces itself with one
  // 'fulc:apps-changed' window event; the taskbar and the desktop listen for it (their init) and rebuild. Nothing
  // happens before the desktop is up (the first build reads the full registry), and several register() calls in
  // the same frame share one event.
  let announcePending = false;
  function announceLateRegistration() {
    if (window.currentStep !== 'DESKTOP' || announcePending) return;
    if (typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
    announcePending = true;
    const fire = () => {
      announcePending = false;
      window.dispatchEvent(new CustomEvent('fulc:apps-changed'));
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(fire);
    else setTimeout(fire, 16);
  }

  // kept on window for MCP devtools reads — see epic-26/08.md keep-list
  window.FULCApps = {
    register(id, app) {
      app.id = id;
      app.capability = app.capability || ('app.' + id);
      app.whenDenied = app.whenDenied || 'show-locked';
      app.keywords = Array.isArray(app.keywords)
        ? app.keywords.filter((k) => typeof k === 'string' && k.trim() !== '')
        : [];
      apps[id] = app;
      announceLateRegistration();
    },

    unregister(id) {
      delete apps[id];
    },

    restrictTo(ids) {
      if (!Array.isArray(ids)) return;
      scope = scope === null ? ids.slice() : scope.filter((id) => ids.indexOf(id) !== -1);
    },

    get(id) {
      return inScope(id) ? apps[id] || null : null;
    },

    all() {
      return Object.values(apps).filter((a) => inScope(a.id));
    },

    ids() {
      return Object.keys(apps).filter(inScope);
    },

    // Returns true when an app with the given id has called register().
    // Use this as the registered gate in catalog-rendering surfaces so
    // apps whose <script> was trimmed (never registered) are hidden entirely.
    isRegistered(id) {
      return inScope(id) && !!apps[id];
    },

    // Launcher search (fork edit, MC-10c): visible apps whose title or any keyword contains the query, ignoring
    // case. Same plain substring match the command palette uses for command names; an empty query matches nothing.
    search(query) {
      const q = String(query == null ? '' : query).trim().toLowerCase();
      if (q === '') return [];
      return this.visible().filter((app) =>
        [app.title].concat(app.keywords || []).some((t) => typeof t === 'string' && t.toLowerCase().includes(q)));
    },

    // Returns apps the current user can see (Allow + UpgradeRequired).
    // Falls back to all() if entitlements aren't loaded yet.
    visible() {
      // The project interview starts something new in the engine: left out while the engine takes nothing new. It is still opened by id (a set-up that has begun).
      const closed = !!(window.FULCSurfaces && window.FULCSurfaces.engineClosed && window.FULCSurfaces.engineClosed());
      const all = Object.values(apps).filter((a) => inScope(a.id) && !(closed && a.id === 'project-interview'));
      if (!window.FULCEntitlements || !window.FULCEntitlements._ready) return all;
      return all.filter(function (app) {
        const d = window.FULCEntitlements.decision(app.capability);
        if (d.type === 'Deny') return app.whenDenied !== 'hide';
        return true;
      });
    },

    // Returns only apps the user can actually launch (Allow only).
    // Falls back to all() if entitlements aren't loaded yet.
    launchable() {
      const all = Object.values(apps).filter((a) => inScope(a.id));
      if (!window.FULCEntitlements || !window.FULCEntitlements._ready) return all;
      return all.filter(function (app) {
        return window.FULCEntitlements.decision(app.capability).type === 'Allow';
      });
    },
  };
})();

export const FULCApps = window.FULCApps;
