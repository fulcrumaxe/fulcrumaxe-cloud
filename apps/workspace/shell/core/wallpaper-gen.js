// ── Generated desktop wallpapers: the dialog, the library and the pure rules ──
// The server side is /api/v1/account/wallpapers (generate, list, image, delete). A generated wallpaper is stored per account;
// WHICH one is active is per browser (storage-ns `wallpaper`, like the built-ins), with the one before it under `wallpaper-previous`.
//
// Everything a person reads here is a fixed sentence picked by the server's error code, never the server's text and never the
// code itself. The prompt only ever travels in the POST body: not in a URL, not in a header, not in the console.
//
// The rules (what is previous, what an undo does, what a missing image falls back to) are pure functions, so a unit test can
// walk them without a page. desktop.js loads this module on first use (it is not part of the boot files). The dialog is built with createElement and textContent only (the page requires Trusted Types).

export const DEFAULT_WALLPAPER = 'matrix';
export const MAX_PROMPT = 500;
const API = '/api/v1/account/wallpapers';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_TIMEOUT_MS = 150000;
const DELETE_TIMEOUT_MS = 15000;
// A row's layout can shift the instant it starts asking (another row collapsing back, this one growing), so a second tap
// that lands at the same screen spot right after can hit "Delete for good" by coincidence of position, not intent. Rather
// than chase positions, "Delete for good" is ignored outright for this long after its own row started asking.
const CONFIRM_GUARD_MS = 500;

// ── Fixed words ────────────────────────────────────────────────────────────────
export const WORDS = Object.freeze({
  signIn: 'Sign in to generate wallpapers',
  making: 'Making your wallpaper. This takes about 10 to 30 seconds.',
  network: 'Could not reach the server. Nothing was saved.',
  noKey: 'Connect an AI Gateway key in the Model Key app to generate wallpapers.',
  keyRejected: 'The gateway rejected your key or your key cannot use the wallpaper model. Check it in the Model Key app.',
  credits: 'Your AI Gateway key has no credit left.',
  zdr: 'No provider can serve this with zero data retention right now, so nothing was sent. Try again later.',
  zdrUnconfirmed: 'The image was made but not kept, because zero data retention could not be confirmed for it. Your gateway key was charged for this attempt. Try again later.',
  timeout: 'That took too long, so it was stopped. Nothing was saved. Try again.',
  refused: 'The image model declined this description. Try a different one.',
  invalidImage: 'The image model returned something that is not a usable picture. Nothing was saved.',
  storage: 'The wallpaper was made but could not be saved. Your gateway key was charged for this attempt. Try again.',
  busy: 'A wallpaper is already being made. Wait for it to finish.',
  full: 'You have 10 saved wallpapers. Delete one to make room.',
  unpriced: 'Wallpaper generation is not available yet.',
  failed: 'The gateway could not make a wallpaper just now. Try again later.',
  gatewayBusy: 'The gateway is busy and asked us to slow down. Wait a few minutes and try again.',
  gatewayError: 'The gateway or the image provider had an error. Try again in a few minutes.',
  gatewayRejected: 'The gateway did not accept the wallpaper request. Nothing was saved. Try again later.',
  unreachable: 'Could not reach the gateway. Try again.',
  badReply: 'The gateway answered with something we could not read. Nothing was saved.',
  prompt: 'Describe the wallpaper in 1 to 500 characters.',
  promptStep: 'Could not come up with an idea just now. Type your own, or try again.',
  previewFailed: 'Could not load the picture. It may have been deleted.',
  libraryFailed: 'Could not load your wallpapers',
  libraryEmpty: 'No saved wallpapers yet',
  libraryLoading: 'Loading your wallpapers...',
  deleteFailed: 'Could not delete that wallpaper. Try again.',
  deleteConfirm: 'Delete for good?',
  deleteForGood: 'Delete for good',
  keep: 'Keep',
  deleting: 'Deleting...',
  deleted: 'Deleted.',
  gone: 'That wallpaper is no longer available, so the previous one is back.',
  untitled: 'Untitled wallpaper',
  ready: 'Your wallpaper is ready. Find it in My wallpapers.'
});

const rateWords = (retryAfter) => {
  const n = Number(retryAfter);
  const minutes = Number.isFinite(n) && n > 0 ? Math.max(1, Math.ceil(n / 60)) : 1;
  return 'You have reached the wallpaper limit for now. Try again in ' + minutes + ' minutes.';
};

/**
 * What a failed generate call says. `code` is the server's error code, `retryAfter` its Retry-After seconds. The result never contains the
 * code, the server's own text or anything not written here. `unpriced` asks the dialog to hide "Surprise me"; `action` names a button.
 */
export function failureWords(status, code, retryAfter) {
  switch (code) {
    case 'needs_gateway_key': return { text: WORDS.noKey, action: 'model-key' };
    case 'key_rejected': return { text: WORDS.keyRejected, action: 'model-key' };
    case 'credits_exhausted': return { text: WORDS.credits };
    case 'zdr_unavailable': return { text: WORDS.zdr };
    case 'wallpaper_zdr_unconfirmed': return { text: WORDS.zdrUnconfirmed };
    case 'wallpaper_timeout': return { text: WORDS.timeout };
    case 'wallpaper_refused': return { text: WORDS.refused };
    case 'wallpaper_image_invalid': return { text: WORDS.invalidImage };
    case 'wallpaper_storage_failed': return { text: WORDS.storage };
    case 'wallpaper_busy': return { text: WORDS.busy };
    case 'wallpaper_library_full': return { text: WORDS.full, action: 'library' };
    case 'unpriced_model': return { text: WORDS.unpriced, unpriced: true };
    case 'prompt_step_failed': return { text: WORDS.promptStep };
    case 'invalid_prompt': return { text: WORDS.prompt };
    case 'wallpaper_failed': return { text: WORDS.failed };
    case 'wallpaper_gateway_busy': return { text: WORDS.gatewayBusy };
    case 'wallpaper_gateway_error': return { text: WORDS.gatewayError };
    case 'wallpaper_gateway_rejected': return { text: WORDS.gatewayRejected };
    case 'wallpaper_unreachable': return { text: WORDS.unreachable };
    case 'wallpaper_bad_reply': return { text: WORDS.badReply };
    default: break;
  }
  if (status === 429) return { text: rateWords(retryAfter) };
  if (status === 401) return { text: WORDS.signIn };
  return { text: WORDS.failed };
}

// ── Labels and ids ─────────────────────────────────────────────────────────────
export const isGenId = (id) => typeof id === 'string' && id.startsWith('gen:') && UUID.test(id.slice(4));
export const imageUrl = (uuid) => API + '/' + encodeURIComponent(uuid) + '/image';

/** A prompt cut to `max` characters (a whole code point is never split), "Untitled wallpaper" when empty; never null or undefined. */
export function labelFor(text, max = 40) {
  const flat = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!flat) return WORDS.untitled;
  const chars = Array.from(flat);
  return chars.length <= max ? flat : chars.slice(0, max - 1).join('').trimEnd() + '…';
}

/** The wallpaper kind for `gen:<uuid>`. The url is the stored image; it is never built from anything but the uuid. */
export function genWallpaper(id, label) {
  if (!isGenId(id)) return null;
  const uuid = id.slice(4);
  return { id: id, type: 'image', label: labelFor(label), url: imageUrl(uuid) };
}

/** A library row's date, or '' when the value is not a date (never "Invalid Date"). */
export function dateLabel(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  try { return new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }); } catch (e) { return ''; }
}

// ── The remembered-previous rules (all pure: {current, previous} in, {current, previous} out) ──
export function afterApply(state, id) {
  if (id === state.current) return { current: state.current, previous: state.previous };
  return { current: id, previous: state.current };
}
/** Undo swaps, so the undo is itself undoable. Null when nothing is remembered. */
export function afterUndo(state) {
  if (!state.previous) return null;
  return { current: state.previous, previous: state.current };
}
/** A wallpaper that is gone (deleted here or elsewhere, or its image would not load): never left active, never left as the previous. */
export function afterGone(state, goneId) {
  if (state.current === goneId) {
    const back = state.previous && state.previous !== goneId ? state.previous : DEFAULT_WALLPAPER;
    return { current: back, previous: null };
  }
  if (state.previous === goneId) return { current: state.current, previous: null };
  return { current: state.current, previous: state.previous };
}

/**
 * After a row is deleted, which row's id (from `ids`, the order before the delete) should take focus: the row that now
 * occupies the deleted row's position, else the new last row, else null (meaning the "Back" button) when none are left.
 */
export function focusAfterDelete(ids, deletedId) {
  const idx = ids.indexOf(deletedId);
  if (idx < 0) return null;
  const rest = ids.filter((id) => id !== deletedId);
  if (!rest.length) return null;
  return rest[Math.min(idx, rest.length - 1)];
}

// ── The library (server) ──────────────────────────────────────────────────────
/** {ok:true, items:[{id,label,date}], limit} or {ok:false}. Read from the server each time; nothing is cached. */
export async function loadLibrary(doFetch = fetch) {
  try {
    const res = await doFetch(API, { credentials: 'include', headers: { Accept: 'application/json' } });
    if (!res.ok) return { ok: false };
    const body = await res.json();
    const rows = body && Array.isArray(body.wallpapers) ? body.wallpapers : [];
    const items = rows.filter((r) => r && typeof r.id === 'string' && UUID.test(r.id))
      .map((r) => ({ id: 'gen:' + r.id, uuid: r.id, label: labelFor(r.label), date: dateLabel(r.created_at) }));
    return { ok: true, items: items, limit: body && Number.isInteger(body.limit) ? body.limit : 10 };
  } catch (e) {
    return { ok: false };
  }
}

/** True when the wallpaper is gone afterwards (deleted now, or already missing). False on a refusal, or on no answer within `timeoutMs`. */
export async function deleteWallpaper(uuid, doFetch = fetch, timeoutMs = DELETE_TIMEOUT_MS) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
  try {
    // The server refuses any mutation without the JSON content type, one with no body included.
    const res = await doFetch(API + '/' + encodeURIComponent(uuid), { method: 'DELETE', credentials: 'include', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, signal: ac ? ac.signal : undefined });
    return res.ok || res.status === 404;
  } catch (e) {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * One generate call. Resolves {ok:true, id, prompt} or {ok:false, text, action?, unpriced?}. The body carries the prompt (or
 * `surprise: true`); the URL and headers carry nothing of it.
 */
export async function generate(body, doFetch = fetch, timeoutMs = REQUEST_TIMEOUT_MS) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
  try {
    const res = await doFetch(API + '/generate', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body), signal: ac ? ac.signal : undefined
    });
    let json = null;
    try { json = await res.json(); } catch (e) { json = null; }
    if (res.ok && json && typeof json.id === 'string' && UUID.test(json.id)) {
      return { ok: true, id: 'gen:' + json.id, uuid: json.id, prompt: typeof json.prompt === 'string' ? json.prompt : '' };
    }
    const code = json && json.error && typeof json.error.code === 'string' ? json.error.code : '';
    return Object.assign({ ok: false }, failureWords(res.status, code, res.headers && res.headers.get ? res.headers.get('Retry-After') : null));
  } catch (e) {
    return { ok: false, text: WORDS.network };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── The dialog ─────────────────────────────────────────────────────────────────
function h(tag, props, kids) {
  const el = document.createElement(tag);
  if (props) {
    Object.keys(props).forEach((k) => {
      if (k === 'text') el.textContent = props[k];
      else if (k === 'class') el.className = props[k];
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), props[k]);
      else el.setAttribute(k, props[k]);
    });
  }
  (kids || []).forEach((k) => { if (k) el.appendChild(k); });
  return el;
}

// One dialog at a time; its model lives here, not in the DOM, so a run that outlives a closed dialog still lands somewhere.
const S = {
  view: 'make', busy: false, text: '', error: null, action: null, preview: null, applied: false, undone: false,
  surpriseHidden: false, lib: { state: 'idle', items: [], limit: 10 }, libError: '',
  // The library's own delete-confirm ask: the id of the row asking (null when none), when it started asking (for the
  // confirm guard below), the success line, and whether a delete is in flight.
  askId: null, askStartedAt: 0, librarySuccess: '', deleteBusy: false
};
let dom = null;
let host = null;
let opener = null;

function focusables() {
  return dom ? Array.from(dom.dialog.querySelectorAll('button, textarea, a[href]')).filter((e) => !e.disabled && !e.hidden && e.offsetParent !== null) : [];
}

function onKey(e) {
  if (e.key === 'Escape') {
    e.stopPropagation();
    if (S.view === 'library' && S.askId !== null) {
      // A delete under way must not look kept: Escape is absorbed (the dialog stays open) but does nothing until it settles.
      if (!S.deleteBusy) keepRow();
      return;
    }
    closeDialog();
    return;
  }
  if (e.key !== 'Tab') return;
  const f = focusables();
  if (!f.length) { e.preventDefault(); return; }
  const first = f[0];
  const last = f[f.length - 1];
  if (e.shiftKey && (document.activeElement === first || !dom.dialog.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (document.activeElement === last || !dom.dialog.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
}

export function closeDialog() {
  if (!dom) return;
  document.removeEventListener('keydown', onKey, true);
  dom.overlay.remove();
  dom = null;
  S.askId = null;
  S.askStartedAt = 0;
  S.librarySuccess = '';
  if (opener && opener.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}

function render() {
  if (!dom) return;
  const signedIn = host.signedIn();
  const make = S.view === 'make';
  dom.makeView.hidden = !make;
  dom.libView.hidden = make;
  dom.title.textContent = make ? 'Generate a wallpaper' : 'My wallpapers';
  if (make) {
    if (dom.input.value !== S.text) dom.input.value = S.text;
    dom.counter.textContent = Array.from(S.text).length + ' / ' + MAX_PROMPT;
    const off = S.busy || !signedIn;
    dom.input.disabled = S.busy;
    dom.generate.disabled = off;
    dom.surprise.disabled = off;
    dom.surprise.hidden = S.surpriseHidden;
    dom.status.textContent = S.busy ? WORDS.making : (!signedIn ? WORDS.signIn : (S.applied ? 'Applied.' : ''));
    dom.error.textContent = S.error || '';
    dom.error.hidden = !S.error;
    dom.errorActions.replaceChildren();
    if (S.error && S.action === 'model-key') dom.errorActions.appendChild(h('button', { type: 'button', class: 'fulc-modal-btn', text: 'Open Model Key', onclick: () => { closeDialog(); host.openModelKey(); } }));
    if (S.error && S.action === 'library') dom.errorActions.appendChild(h('button', { type: 'button', class: 'fulc-modal-btn', text: 'My wallpapers', onclick: () => showLibrary() }));
    dom.errorActions.hidden = !dom.errorActions.childNodes.length;
    dom.previewBox.hidden = !S.preview;
    if (S.preview) {
      dom.img.alt = S.preview.label;
      if (dom.img.getAttribute('src') !== S.preview.url) dom.img.setAttribute('src', S.preview.url);
      dom.caption.textContent = S.preview.label;
    }
    dom.apply.hidden = !S.preview || S.applied;
    dom.apply.disabled = S.busy;
    dom.undo.hidden = !(S.applied && host.canUndo());
    dom.myWalls.disabled = !signedIn;
  } else {
    renderLibrary();
  }
}

function renderLibrary() {
  // A row that starts (or stops) asking is drawn by replaceChildren below, so its own text node is a fresh element each
  // time and is not reliably announced. dom.askStatus lives outside that rebuilt subtree and only ever has its text
  // updated, so a screen reader sees it change rather than appear.
  dom.askStatus.textContent = S.askId === null ? '' : (S.deleteBusy ? WORDS.deleting : WORDS.deleteConfirm);
  const box = dom.libBody;
  box.replaceChildren();
  const L = S.lib;
  if (L.state === 'loading') { box.appendChild(h('p', { role: 'status', text: WORDS.libraryLoading })); return; }
  if (L.state === 'error') {
    box.appendChild(h('p', { role: 'alert', text: WORDS.libraryFailed }));
    box.appendChild(h('button', { type: 'button', class: 'fulc-modal-btn', text: 'Retry', onclick: () => showLibrary() }));
    return;
  }
  if (S.libError) box.appendChild(h('p', { role: 'alert', text: S.libError }));
  else if (S.librarySuccess) box.appendChild(h('p', { role: 'status', text: S.librarySuccess }));
  if (!L.items.length) { box.appendChild(h('p', { text: WORDS.libraryEmpty })); return; }
  const list = h('ul', { class: 'wpgen-list' });
  L.items.forEach((it) => {
    const active = host.current() === it.id;
    const asking = S.askId === it.id;
    const row = h('li', { class: asking ? 'wpgen-row wpgen-row-asking' : 'wpgen-row' }, [
      h('span', { class: 'wpgen-row-label', text: it.label + (active ? ' (in use)' : '') }),
      h('span', { class: 'wpgen-row-date', text: it.date })
    ]);
    if (asking) {
      row.appendChild(h('span', { class: 'wpgen-row-ask', text: S.deleteBusy ? WORDS.deleting : WORDS.deleteConfirm }));
      // No aria-label on either button: with only one row ever asking, the visible text is already the accessible
      // name, so axe's label-in-name rule stays clean.
      const keepBtn = h('button', { type: 'button', class: 'fulc-modal-btn wpgen-keep-btn', text: WORDS.keep, onclick: () => keepRow() });
      const forGoodBtn = h('button', { type: 'button', class: 'fulc-modal-btn wpgen-deleteforgood-btn', text: WORDS.deleteForGood, onclick: () => confirmDelete(it) });
      if (S.deleteBusy) { keepBtn.disabled = true; forGoodBtn.disabled = true; }
      row.appendChild(keepBtn);
      row.appendChild(forGoodBtn);
    } else {
      row.appendChild(h('button', { type: 'button', class: 'fulc-modal-btn wpgen-apply-btn', 'aria-label': 'Apply ' + it.label, text: 'Apply', onclick: () => { host.apply(it.id).then(render); } }));
      const deleteBtn = h('button', { type: 'button', class: 'fulc-modal-btn wpgen-delete-btn', 'aria-label': 'Delete ' + it.label, text: 'Delete', onclick: () => askDelete(it.id) });
      // While another row's delete is in flight, this row's Delete must not look like it is safe to press: a tap on it
      // here cannot start a second ask that would (wrongly) read as the first picture having been kept.
      if (S.deleteBusy) deleteBtn.disabled = true;
      row.appendChild(deleteBtn);
    }
    list.appendChild(row);
  });
  box.appendChild(list);
}

/** The row (by id) now showing in the library view, or null when it is not there (deleted, or the library is not shown). */
function libRow(id) {
  if (!dom) return null;
  const idx = S.lib.items.findIndex((x) => x.id === id);
  if (idx < 0) return null;
  return dom.libBody.querySelectorAll('.wpgen-row')[idx] || null;
}
function focusInRow(id, selector) {
  const row = libRow(id);
  const btn = row && row.querySelector(selector);
  if (btn) btn.focus();
  else if (dom) dom.back.focus();
}

function askDelete(id) {
  S.askId = id;
  S.askStartedAt = Date.now();
  S.libError = '';
  S.librarySuccess = '';
  render();
  focusInRow(id, '.wpgen-keep-btn');
}

function keepRow() {
  if (S.deleteBusy) return; // a delete in flight for this row cannot be waved off as "kept"
  const id = S.askId;
  S.askId = null;
  S.askStartedAt = 0;
  render();
  focusInRow(id, '.wpgen-delete-btn');
}

/** True when the wallpaper ends up gone (removed here, or already missing); never renders — the caller does, once, with the final state. */
export async function removeFromLibrary(it) {
  const gone = await deleteWallpaper(it.uuid);
  if (!gone) return false;
  S.lib.items = S.lib.items.filter((x) => x.id !== it.id);
  await host.onDeleted(it.id);
  if (S.preview && S.preview.id === it.id) { S.preview = null; S.applied = false; }
  return true;
}

async function confirmDelete(it) {
  // Ignored, not merely delayed: a row's layout can change the instant it starts asking, so a tap landing here this
  // soon is read as the leftover of whatever the screen looked like a moment ago, not as this button being meant.
  if (Date.now() - S.askStartedAt < CONFIRM_GUARD_MS) return;
  if (S.deleteBusy) return;
  S.deleteBusy = true;
  S.libError = '';
  S.librarySuccess = '';
  render(); // shows "Deleting..." and disables this row's and every other row's delete controls
  const idsBefore = S.lib.items.map((x) => x.id);
  const gone = await removeFromLibrary(it);
  S.deleteBusy = false;
  if (!gone) {
    S.askId = null;
    S.askStartedAt = 0;
    S.libError = WORDS.deleteFailed;
    render();
    focusInRow(it.id, '.wpgen-delete-btn');
    return;
  }
  S.askId = null;
  S.askStartedAt = 0;
  S.librarySuccess = WORDS.deleted;
  render();
  const nextId = focusAfterDelete(idsBefore, it.id);
  if (nextId) focusInRow(nextId, '.wpgen-apply-btn');
  else if (dom) dom.back.focus();
}

async function showLibrary() {
  S.view = 'library';
  S.libError = '';
  S.librarySuccess = '';
  S.askId = null;
  S.askStartedAt = 0;
  S.lib = { state: 'loading', items: [], limit: 10 };
  render();
  const r = await loadLibrary();
  S.lib = r.ok ? { state: 'ready', items: r.items, limit: r.limit } : { state: 'error', items: [], limit: 10 };
  render();
  if (dom && S.view === 'library') { const b = dom.libBody.querySelector('button') || dom.back; b.focus(); }
}

async function run(body) {
  if (S.busy) return;
  S.busy = true; S.error = null; S.action = null; S.applied = false; S.preview = null;
  render();
  const r = await generate(body);
  S.busy = false;
  if (r.ok) {
    S.error = null;
    S.text = body.surprise ? r.prompt : S.text;
    S.preview = { id: r.id, uuid: r.uuid, label: labelFor(r.prompt || S.text), url: imageUrl(r.uuid) };
    if (!dom) host.notify(WORDS.ready, 'success');
  } else {
    S.error = r.text; S.action = r.action || null;
    if (r.unpriced) S.surpriseHidden = true;
    if (!dom) host.notify(r.text, 'error');
  }
  render();
  if (dom && !r.ok) dom.input.focus();
  else if (dom && r.ok) dom.apply.focus();
}

/** Opens the dialog. `h` is the desktop's side of it: signedIn, current, canUndo, apply(id), undo(), onDeleted(id), openModelKey(), notify(text, kind). */
export function openGenerateDialog(hostApi, view) {
  host = hostApi;
  if (dom) { render(); return; }
  opener = document.activeElement;
  if (!S.busy) { S.error = null; S.action = null; S.preview = null; S.applied = false; }
  S.view = 'make';

  const input = h('textarea', { id: 'wpgen-prompt', class: 'wpgen-input fulc-modal-input', rows: '3', maxlength: String(MAX_PROMPT), placeholder: 'Describe your wallpaper' });
  const counter = h('div', { class: 'wpgen-counter', 'aria-hidden': 'true' });
  const surprise = h('button', { type: 'button', class: 'fulc-modal-btn', text: 'Surprise me' });
  const gen = h('button', { type: 'button', class: 'fulc-modal-btn fulc-modal-btn-primary', text: 'Generate' });
  const myWalls = h('button', { type: 'button', class: 'fulc-modal-btn', text: 'My wallpapers' });
  const status = h('p', { class: 'wpgen-status', role: 'status' });
  const error = h('p', { class: 'wpgen-error', role: 'alert' });
  const errorActions = h('div', { class: 'wpgen-error-actions' });
  const img = h('img', { class: 'wpgen-preview', alt: '' });
  const caption = h('figcaption', { class: 'wpgen-caption' });
  const previewBox = h('figure', { class: 'wpgen-figure' }, [img, caption]);
  const apply = h('button', { type: 'button', class: 'fulc-modal-btn fulc-modal-btn-primary', text: 'Apply' });
  const undo = h('button', { type: 'button', class: 'fulc-modal-btn', text: 'Undo' });
  const close = h('button', { type: 'button', class: 'fulc-modal-btn', text: 'Close' });
  const title = h('h2', { id: 'wpgen-title', class: 'wpgen-title' });
  const back = h('button', { type: 'button', class: 'fulc-modal-btn', text: 'Back' });
  const libBody = h('div', { class: 'wpgen-lib' });
  // Lives outside libBody (which renderLibrary rebuilds wholesale with replaceChildren) and is never itself replaced, so a
  // screen reader hears its text change when a row starts or stops asking, instead of missing a node that only just appeared.
  const askStatus = h('p', { class: 'wpgen-sr-status', role: 'status' });

  const makeView = h('div', { class: 'wpgen-make' }, [
    h('label', { for: 'wpgen-prompt', class: 'wpgen-label', text: 'Describe your wallpaper' }),
    input, counter,
    h('div', { class: 'wpgen-actions' }, [surprise, gen, myWalls]),
    status, error, errorActions, previewBox,
    h('div', { class: 'wpgen-actions' }, [apply, undo])
  ]);
  const libView = h('div', { class: 'wpgen-libview' }, [askStatus, libBody, h('div', { class: 'wpgen-actions' }, [back])]);
  const dialog = h('div', { class: 'wpgen-dialog fulc-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wpgen-title' },
    [h('div', { class: 'fulc-modal-body' }, [title, makeView, libView, h('div', { class: 'wpgen-actions wpgen-foot' }, [close])])]);
  const overlay = h('div', { class: 'wpgen-overlay' }, [dialog]);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeDialog(); });

  dom = { overlay, dialog, input, counter, surprise, generate: gen, myWalls, status, error, errorActions, img, caption, previewBox, apply, undo, makeView, libView, libBody, askStatus, back, title };
  input.addEventListener('input', () => { S.text = input.value; counter.textContent = Array.from(S.text).length + ' / ' + MAX_PROMPT; });
  gen.addEventListener('click', () => {
    const text = S.text.normalize('NFC').trim();
    if (!text) { S.error = WORDS.prompt; S.action = null; render(); input.focus(); return; }
    run({ prompt: text });
  });
  surprise.addEventListener('click', () => run({ surprise: true }));
  apply.addEventListener('click', async () => { if (!S.preview) return; await host.apply(S.preview.id); S.applied = true; render(); if (dom) { if (undo.hidden) close.focus(); else undo.focus(); } });
  undo.addEventListener('click', async () => { await host.undo(); S.applied = false; render(); if (dom) apply.focus(); });
  close.addEventListener('click', closeDialog);
  back.addEventListener('click', () => { S.view = 'make'; S.askId = null; S.askStartedAt = 0; S.librarySuccess = ''; render(); myWalls.focus(); });
  myWalls.addEventListener('click', showLibrary);
  img.addEventListener('error', () => { if (S.preview) { S.error = WORDS.previewFailed; S.action = null; S.preview = null; render(); } });

  document.body.appendChild(overlay);
  document.addEventListener('keydown', onKey, true);
  render();
  if (view === 'library' && host.signedIn()) showLibrary(); else input.focus();
}

/** For the tests: the model behind the dialog. */
export const _dialogState = S;
