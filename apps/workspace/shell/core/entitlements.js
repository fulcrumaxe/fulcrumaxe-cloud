// ── fulcrumaxe-os Entitlements ─────────────────────────────────────────────────────────
// Frontend mirror of the server-side resolver.
// Fetches a batch decision map at init, then subscribes via WebSocket for
// live patch updates. All gating helpers (FULCFeatureGate, FULCUpgradeModal)
// read from this module.
//
// D#37 WS-B (fork edit, read flags only): with features.liveEntitlements
// === false, _doInit() skips _openWebSocket() and instead refetches
// REST_URL on window focus -- see _initFocusRefetch()/_refetch() below.
import { getFeatures } from './features.js';

(function () {
  'use strict';

  const REST_URL = '/api/entitlements/me';
  const WS_PATH  = '/api/ws/entitlements';

  // D#893 PR-8a: which product areas ("surfaces") this account has, exactly as /api/entitlements/me
  // answers them: `surfaces: { pipeline: false, ... }`. The shell never decides this itself. It lives in
  // this file (not a new one) because the boot-file budget has no room for another. Unknown (the read
  // failed or the server sent no map) reads as OFF for everything but `engine`, so a failed read never
  // shows an off surface; the apps then stay as today's Deny-by-default decisions make them.
  window.FULCSurfaces = {
    _flags: null,
    _engineNew: true,
    _serversNew: true,
    _serversPublic: false,
    _engineApp: true,
    // Set from the session's `deploy_profile`, for good: only Machines and the account exist in that deployment.
    machinesOnly: false,
    onlyMachines() {
      this.machinesOnly = true;
      if (window.FULCApps) window.FULCApps.restrictTo(['runners', 'account']);
    },
    // Surface keys are lower-case words (engine, pipeline, hosted_plans, ...); `engine` is always on, except in a machines-only deployment.
    on(key) {
      if (this.machinesOnly) return key === 'machines';
      if (key === 'engine') return true;
      return !!this._flags && this._flags[key] === true;
    },
    // The sentence to show in place of anything that would start something new in the engine, or "" while the engine takes new things. The server refuses
    // those either way (packages/db/src/forgeIntake.ts, the same sentence); only an answer that says `engine_new: false` hides them.
    engineClosed() {
      if (this.machinesOnly) return this._serversNew === false ? "New servers can't be made here yet: the Workspaces download isn't set up." : '';
      return this._engineNew === false? 'New engine projects, engine plans and servers are not offered. What you already have keeps working.' : '';
    },
    // True only when the server said the engine has had nothing for this account (`engine_app: false`): the Team app is then not offered. No answer is not that.
    noEngine() {
      return this._engineApp === false;
    },
    _apply(map) {
      // A later answer with no usable map must not keep the earlier one: fail closed to unknown (null).
      if (!map || typeof map !== 'object' || Array.isArray(map)) { this._flags = null; return; }
      const flags = {};
      for (const [k, v] of Object.entries(map)) flags[k] = v === true;
      this._flags = flags;
    },
  };

  window.FULCEntitlements = {
    _decisions:    new Map(),
    _listeners:    [],
    _ready:        false,
    _initPromise:  null,
    // D#37 WS-C2 bugfix: the real apps/web /api/entitlements/me
    // (WS-C1 criterion 4) answers `{"entitlements":{},"default":"allow"}`,
    // not `{"decisions": {...}}` -- this module used to read only
    // `data.decisions` (always undefined against the real route) and
    // fall back to a hardcoded Deny for every unlisted capability,
    // which locked every app (including Themes) behind the upgrade
    // modal on every real sign-in. Reads BOTH `entitlements` (the real
    // field) and `decisions` (kept for any caller still on the older
    // shape) and honours `default` for anything neither one lists.
    // null until a fetch succeeds at least once, so a fetch failure
    // still gets the original safe-default (Deny) below.
    _defaultType: null,

    // ── Public API ─────────────────────────────────────────────────────

    async init() {
      if (this._initPromise) return this._initPromise;
      this._initPromise = this._doInit();
      return this._initPromise;
    },

    // Synchronous — returns false until init completes or if cap is unknown (safe default: deny).
    can(cap) {
      if (!this._ready) return false;
      return this.decision(cap).type === 'Allow';
    },

    decision(cap) {
      const known = this._decisions.get(cap);
      if (known) return known;
      if (this._defaultType) return { type: this._defaultType, reason: 'default' };
      // A read that failed must not take away the engine's stop button: the Team app opens, and the server checks every call it makes.
      if (cap === 'app.team') return { type: 'Allow', reason: 'unknown' };
      return { type: 'Deny', reason: 'unknown' };
    },

    onChange(cb) {
      this._listeners.push(cb);
      // Return a handle so callers can unsubscribe.
      return { unsubscribe: () => {
        const i = this._listeners.indexOf(cb);
        if (i !== -1) this._listeners.splice(i, 1);
      }};
    },

    // ── App-gating helpers (shared by desktop.js and heritage docks) ───

    // Returns the capability string for an app definition object or bare id string.
    appCapability(def) {
      if (!def) return 'app.unknown';
      if (typeof def === 'string') return 'app.' + def;
      return def.capability || ('app.' + (def.id || 'unknown'));
    },

    // Returns 'show-locked' | 'hide' (default: 'show-locked').
    appWhenDenied(def) {
      if (!def || typeof def === 'string') return 'show-locked';
      return def.whenDenied || 'show-locked';
    },

    // Returns the entitlement decision. Returns {type:'Allow'} until _ready.
    appDecision(def) {
      if (!this._ready) return { type: 'Allow' };
      return this.decision(this.appCapability(def));
    },

    // Returns true when the app should be omitted entirely (Deny + hide).
    isAppHidden(def) {
      const d = this.appDecision(def);
      return d.type === 'Deny' && this.appWhenDenied(def) === 'hide';
    },

    // Applies lock overlay class + FULCFeatureGate overlay if denied.
    // Returns the decision. Safe no-op when allowed.
    applyGate(el, def) {
      const d = this.appDecision(def);
      if (d.type !== 'Allow') {
        el.classList.add('fulc-entitlement-locked');
        if (window.FULCFeatureGate) {
          window.FULCFeatureGate._applyOverlay(el, this.appCapability(def), d);
        }
      }
      return d;
    },

    // ── Internal ───────────────────────────────────────────────────────

    async _doInit() {
      try {
        const res = await fetch(REST_URL);
        if (res.ok) {
          this._applyAnswer(await res.json());
        }
      } catch (e) {
        console.warn('[entitlements] init fetch failed:', e);
      }
      this._ready = true;

      // D#37 WS-B: cloud profile disables the live entitlements socket --
      // refetch on window focus instead of holding a connection open.
      const features = await getFeatures();
      if (features && features.liveEntitlements === false) {
        this._initFocusRefetch();
        return;
      }
      this._openWebSocket();
    },

    _focusRefetchBound: false,

    _initFocusRefetch() {
      if (this._focusRefetchBound) return;
      this._focusRefetchBound = true;
      window.addEventListener('focus', () => { this._refetch(); });
    },

    async _refetch() {
      try {
        const res = await fetch(REST_URL);
        if (res.ok) {
          this._applyAnswer(await res.json());
        } else if (res.status !== 401) {
          // A 5xx or other error answer: read the surfaces as unknown, as a failed boot read does. A 401 is
          // a sign-out, which cloud-live.js handles; it is left as it was.
          window.FULCSurfaces._apply(null);
        }
      } catch (e) {
        // A network error or a non-JSON body: the same fail-closed read of the surfaces.
        window.FULCSurfaces._apply(null);
        console.warn('[entitlements] focus refetch failed:', e);
      }
    },

    // A fresh REST answer fully replaces the earlier one in both directions: a Deny or default the new
    // answer no longer carries (an upgrade, an account switch) must not linger. Live WS patches stay incremental.
    _applyAnswer(data) {
      const d = data && typeof data === 'object' ? data : {};
      this._decisions.clear();
      this._defaultType = null;
      this._applyDefault(d.default);
      window.FULCSurfaces._apply(d.surfaces);
      window.FULCSurfaces._engineNew = d.engine_new !== false;
      window.FULCSurfaces._engineApp = d.engine_app !== false;
      window.FULCSurfaces._serversNew = d.servers_new !== false;
      // A public address is offered only on an answer that says so.
      window.FULCSurfaces._serversPublic = d.servers_public === true;
      this._applyDecisions(d.entitlements || d.decisions || {});
      // One notification per answer; the answer replaced the decisions, so it always counts as a change.
      this._notify();
    },

    _applyDefault(defaultValue) {
      if (defaultValue === 'allow') this._defaultType = 'Allow';
      else if (defaultValue === 'deny') this._defaultType = 'Deny';
    },

    _applyDecisions(decisions) {
      for (const [cap, decision] of Object.entries(decisions)) this._decisions.set(cap, decision);
      this._dropOffSurfaceApps();
    },

    // D#893 PR-8a: an app whose surface is off is ABSENT, not locked. The server marks each one with an
    // `app.<id>` Deny whose reason is `surface_off`; this narrows the one-way app scope (FULCApps.restrictTo)
    // so the desktop, launcher, palette, dock, switcher and FULCWM.open() all lose it at once.
    _dropOffSurfaceApps() {
      const reg = window.FULCApps;
      if (!reg || typeof reg.restrictTo !== 'function') return;
      const keep = [];
      let dropped = false;
      for (const app of reg.all()) {
        const d = this._decisions.get(app.capability || ('app.' + app.id));
        if (d && d.type === 'Deny' && d.reason === 'surface_off') dropped = true;
        else keep.push(app.id);
      }
      if (dropped) reg.restrictTo(keep);
    },

    _applyPatch(patches) {
      let changed = false;
      for (const patch of patches) {
        const key = patch.path.replace(/^\//, '');
        if (patch.op === 'add' || patch.op === 'replace') {
          this._decisions.set(key, patch.value);
          changed = true;
        } else if (patch.op === 'remove') {
          this._decisions.delete(key);
          changed = true;
        }
      }
      this._dropOffSurfaceApps();
      if (changed) this._notify();
    },

    _notify() {
      for (const cb of this._listeners) {
        try { cb(this._decisions); } catch (e) {
          console.error('[entitlements] onChange callback threw:', e);
        }
      }
    },

    _wsConnected: false,
    _wsBackoffMs: 1000,

    _openWebSocket() {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${proto}://${location.host}${WS_PATH}`;
      try {
        const ws = new WebSocket(url);
        ws.onopen = () => {
          this._wsConnected = true;
          this._wsBackoffMs = 1000;
          console.info('[entitlements] WS connected');
        };
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'EntitlementPatch' && Array.isArray(msg.patches)) {
              this._applyPatch(msg.patches);
            }
          } catch (e) {
            console.warn('[entitlements] WS parse error:', e);
          }
        };
        ws.onerror = (ev) => {
          console.warn('[entitlements] WS error:', ev);
        };
        ws.onclose = () => {
          const wasConnected = this._wsConnected;
          this._wsConnected = false;
          if (!this._ready) return;
          // Exponential backoff capped at 60 s. Reset on every successful open.
          const delay = wasConnected ? 1000 : Math.min(this._wsBackoffMs, 60000);
          this._wsBackoffMs = Math.min(this._wsBackoffMs * 2, 60000);
          setTimeout(() => this._openWebSocket(), delay);
        };
      } catch (e) {
        console.warn('[entitlements] WebSocket unavailable:', e);
      }
    },
  };
})();

export {};
