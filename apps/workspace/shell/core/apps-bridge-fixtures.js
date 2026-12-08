// ── Forge apps bridge: bundled fixtures for preview windows (D#473 FA-05c) ───────────────────────────────────────
// A preview window (an unreviewed or generated app, not an install) is answered from this file and nothing else: no request, no account data. Every op
// in the closed table has a fixture, so a preview sees the same shapes a live window would. Writes answer a canned success and change nothing.
import { OPS } from "./apps-bridge-schema.js";

const ID = "00000000-0000-4000-8000-000000000001";
const AT = "2026-01-01T00:00:00.000Z";
const page = (items) => ({ items, next_cursor: null });
const run = { id: ID, status: "succeeded", role: "builder", created_at: AT };
const item = { id: ID, title: "Sample work item", stage: "building", priority: 2, created_at: AT };
const repo = { id: ID, name: "sample-repo", default_branch: "main" };
const engineRepo = { repo_id: ID, full_name: "sample/engine-repo", liveness: "live", last_heard_at: AT };
const discussion = { id: ID, title: "Sample discussion", created_at: AT };

export const FIXTURES = Object.freeze({
  "runs.list": page([run]),
  "runs.get": run,
  "work_items.list": page([item]),
  "work_items.get": item,
  "work_items.timeline": page([{ id: ID, kind: "stage_changed", at: AT }]),
  "repos.list": page([repo]),
  "repos.get": repo,
  "discussions.list": page([discussion]),
  "discussions.get": discussion,
  "discussions.comments": page([{ id: ID, body: "Sample comment", created_at: AT }]),
  "engine.timeline": page([{ session_id: ID, seq: 1, ts: AT, kind: "agent_started", detail: { role: "executor" } }]),
  "engine.listRepos": page([engineRepo]),
  "engine.getRepo": engineRepo,
  "work_items.setPriority": { ...item, priority: 1 },
  "runs.cancel": { ...run, status: "cancelled" },
  "discussions.postComment": { id: ID, body: "Sample comment", created_at: AT },
  // A preview has no backend: the canned answer has the relay's shape (status, content type, base64 body of `{}`) and nothing is called.
  "backend.fetch": { status: 200, content_type: "application/json", body_base64: "e30=" },
});

/** The preview bridge's transport: same `{status, body}` contract as the live one. An op without a fixture answers like a refused op, never a guess. */
export async function fixtureTransport({ body }) {
  const op = body && body.op;
  if (typeof op !== "string" || !OPS.includes(op) || !Object.prototype.hasOwnProperty.call(FIXTURES, op)) return { status: 403, body: { error: { code: "op_not_allowed" } } };
  return { status: 200, body: { result: structuredClone(FIXTURES[op]) } };
}
