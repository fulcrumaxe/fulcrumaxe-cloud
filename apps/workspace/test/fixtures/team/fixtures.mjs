// Fixtures for the Team app, in exactly the shapes the engine read routes document: the per-repo list envelope
// ({items, next_cursor, as_of, heard_age_s, source_ages_s, gaps, missing_events, held_events, oldest_seq}), the settings read, and the repo list row.
// Everything is relative to `nowMs`, so a unit test (a fixed time) and a browser test (the real clock) build the same states.
// Names are made up: no real repository, runner or person appears here.

export const REPO_A = "6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c22";
export const REPO_B = "6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c33";
export const RUNNER_A = "9d2c7b1e-5f3a-4e8b-8a6d-1c2b3a4d5e66";
export const RUNNER_B = "9d2c7b1e-5f3a-4e8b-8a6d-1c2b3a4d5e77";
export const SESSION = "0a8d1c52-7a0e-4c1a-9a53-0b1d2e3f4a55";
export const HOSTILE = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script> **bold** [x](javascript:window.__pwned=3) &amp;';

export function makeFixtures(nowMs) {
  const iso = (agoS) => new Date(nowMs - agoS * 1000).toISOString();
  const envelope = (items, over = {}) => ({
    items, next_cursor: null, as_of: iso(30), heard_age_s: 20,
    source_ages_s: { loop: 60, team_log: 120, plan: 3600, merge_queue: 300 }, gaps: [], missing_events: 0, held_events: 0, oldest_seq: null, ...over,
  });
  const repo = (over = {}) => ({
    repo_id: REPO_A, full_name: "acme-labs/widgets", runner_id: "9d2c7b1e-5f3a-4e8b-8a6d-1c2b3a4d5e66", runner_name: "Workshop laptop",
    session_id: SESSION, last_event_at: iso(30), last_heard_at: iso(20), liveness: "live", watch_enabled: true, operate_enabled: false, halted: false, halt_pending: false,
    // ON-14b: the setup, the session and the day's event quota, as GET /api/v1/engine/repos serves them.
    machine_name: over.runner_name !== undefined ? over.runner_name : "Workshop laptop", machine: "online", setup: { status: "done", phase: "done", sub_step: null, state: "ok", failure_code: null },
    session: { state: "running", last_start_mode: null, last_start_at: null, stopped_reason: null, state_at: null },
    quota: { state: "ok", session_used: 120, session_limit: 5000, repo_used: 340, repo_limit: 20000, resets_at: new Date(Math.floor(nowMs / 86_400_000) * 86_400_000 + 86_400_000).toISOString() }, ...over,
  });
  const settingsRepo = (over = {}) => ({ repo_id: REPO_A, full_name: "acme-labs/widgets", enabled: true, eligible: true, refusal: null, bridged_runner_id: null, ...over });
  const settings = (over = {}) => ({
    watch_enabled: true, operate_enabled: false, can_edit: true,
    repos: [settingsRepo(), settingsRepo({ repo_id: REPO_B, full_name: "acme-labs/site", enabled: false, eligible: false, refusal: "repo_not_runner_local" })], ...over,
  });
  const agent = (over = {}) => ({
    agent_id: "a1b2c3d4e5f60718", role: "executor", discussion: 42, pr: null, background: false, started_at: iso(600), stopped_at: null, verdict: null, state: "running", model: "sonnet-5", credential_mode: "subscription", ...over,
  });
  // The page sets a merged PR apart as "merged today" by the viewer's calendar day, so a merged lane stamped minutes in the past falls on yesterday
  // when a run starts just after midnight (and the lane silently drops out). A merged lane defaults to the fixture's own "now"; any other state keeps its age.
  const lane = (over = {}) => ({ pr: 7, discussion: 42, state: "testing", updated_at: iso(over.state === "merged" ? 0 : 300), ...over });
  const gate = (over = {}) => ({ pr: 7, gate: "gate1", result: "pass", head_sha: "a".repeat(40), at: iso(200), ...over });
  const list = (items) => ({ items });
  /** One runner of GET /api/runners, in the shape the Runners app reads. */
  const runner = (over = {}) => ({ id: RUNNER_A, name: "Workshop laptop", has_name: true, state: "online_idle", last_seen_at: iso(120), binary_version: "1.2.3", registered_by: { id: "u1", name: "Ada" }, repos: [], labels: [], ...over });
  const fleet = (runners, role = "owner") => ({ runners, viewer: { role }, account: { limit: 16, capacity: 8, running: 0, runner_count: runners.length, runner_limit: 5 } });
  // The command channel and the decision dials, in the shapes engine-commands.ts and decision-settings.ts document.
  const command = (over = {}) => ({
    id: "c0000000-0000-4000-8000-000000000001", command_seq: 1, kind: "pause_loop", args: {}, state: "pending", refusal: null, issued_by: "u0000000-0000-4000-8000-000000000009",
    issued_at: iso(60), expires_at: new Date(nowMs + 540000).toISOString(), delivered_at: null, acked_at: null, halt_epoch_at_issue: 0, ...over,
  });
  const commands = (items) => ({ commands: items });
  const dial = (type, over = {}) => ({ decision_type: type, label: "Server label for " + type, class: "human_over_the_loop", adjustable: true, disposition: "ask", allowed_dispositions: ["act", "announce", "ask"], source: "default", preset: null, version: null, ...over });
  const dials = (over = {}) => ({ repo_id: REPO_A, can_change: true, catalogue_version: 11, active_preset: null, presets: [], invariants: [], dials: [dial("start_small_item"), dial("engine_spawn"), dial("engine_merge", { disposition: "announce" }), dial("engine_spec_ready", { allowed_dispositions: ["act", "ask"] })], ...over });
  /** Operate on, for the account and the repo: what an owner sees once the switch is on. */
  const operateOn = () => ({ settings: settings({ operate_enabled: true }), repos: list([repo({ operate_enabled: true })]) });
  const logLine = (over = {}) => ({ line_id: "0123456789abcdef", actor_role: "team-lead", category: "merged", discussion: 42, pr: 7, ts: iso(180), ...over });
  /** `n` distinct log lines, newest first, the first one `start` lines in. */
  const logLines = (n, start = 0) => Array.from({ length: n }, (_, i) => logLine({ line_id: "l" + String(start + i).padStart(15, "0"), ts: iso(60 + (start + i) * 2), pr: 1 + ((start + i) % 50) }));
  const plan = (over = {}) => ({
    plan_date: new Date(nowMs).toISOString().slice(0, 10), snapshot_at: iso(90), received_at: iso(89), age_s: 90,
    items: [{ discussion: 42, ordinal: 1, state: "in_progress" }, { discussion: 43, ordinal: 2, state: "planned" }],
    roadmap: [{ row_key: "EB-6b", discussion: 42, status: "in_progress", planned_prs: 3 }, { row_key: "", discussion: 44, status: "done", planned_prs: null }],
    newer_partial: null, as_of: iso(30), heard_age_s: 20, source_ages_s: { plan: 40 }, gaps: [], missing_events: 0, ...over,
  });
  const prov = (count) => ({ kinds: ["agent_stopped"], count, seqs: [] });
  const usageItem = (over = {}) => ({
    subject_kind: "agent", subject_id: "a1b2c3d4e5f60718", model: "sonnet-5", credential_mode: "subscription", tokens: { input: 1200, output: 300, cache_read: 5000, cache_write: 100 },
    api_equivalent_usd: 1.2345, state: "recorded", note: null, provenance: { session_id: SESSION, seqs: [4, 5] }, ...over,
  });
  const usage = (over = {}) => ({
    items: [usageItem(), usageItem({ subject_id: "t1", subject_kind: "tick", model: null, credential_mode: null, tokens: null, api_equivalent_usd: null, state: "not_priced", note: "No API price for this model. That is not the same as $0." })],
    next_cursor: null, as_of: iso(30), heard_age_s: 20, source_ages_s: { loop: 60, team_log: 120, plan: 3600, merge_queue: 300 }, gaps: [], missing_events: 0,
    window: { from: iso(30 * 86400), to: iso(0) }, totals: { api_equivalent_usd: 12.3456, tokens: { input: 1200, output: 300, cache_read: 5000, cache_write: 100 } }, ...over,
  });
  const stats = (over = {}) => ({
    next_cursor: null, as_of: iso(30), heard_age_s: 20, source_ages_s: { loop: 60, team_log: 120, plan: 3600, merge_queue: 300 }, gaps: [], missing_events: 0,
    window: { from: iso(30 * 86400), to: iso(0) },
    agents_by_role: { value: { executor: 2, "code-reviewer": 1 }, provenance: prov(6) }, duration_s: { n: 3, median: 120.5, p90: 300, provenance: prov(3) },
    merges: { value: 4, provenance: prov(4) }, gate_pass_rate: { value: 0.75, numerator: 3, denominator: 4, provenance: prov(1) }, ...over,
  });
  // The timeline route's closed items (newest first) and body: one agent that started, was linked and stopped with tokens, one still running, one blocked spawn, one merge.
  const SID = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
  const tl = (seq, agoS, kind, detail) => ({ session_id: SID, seq, ts: iso(agoS), kind, detail });
  const timelineItems = () => [
    tl(9, 20, "merged", { pr: 7, discussion: 42 }), tl(8, 40, "spawn_blocked", { role: "security-reviewer", discussion: 43, reason: "dial_denied" }),
    tl(7, 60, "agent_started", { spawn_id: "sp-2", role: "code-reviewer", discussion: 43 }),
    tl(5, 300, "agent_stopped", { agent_id: "ag-1", role: "executor", verdict: "pass", discussion: 42, pr: 7, duration_s: 600, usage: { input: 1200, output: 340, cache_read: 9000, cache_write: 150 } }),
    tl(3, 800, "agent_linked", { spawn_id: "sp-1", agent_id: "ag-1" }), tl(2, 900, "agent_started", { spawn_id: "sp-1", role: "executor", discussion: 42 }),
  ];
  const timeline = (items = timelineItems(), over = {}) => ({ ...envelope(items), withheld_events: 0, ...over });
  return { timeline, timelineItems, runner, fleet, iso, envelope, repo, settingsRepo, settings, agent, lane, gate, list, command, commands, dial, dials, operateOn, logLine, logLines, plan, stats, usage, usageItem, prov };
}
