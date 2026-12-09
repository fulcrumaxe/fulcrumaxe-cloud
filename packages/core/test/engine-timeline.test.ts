import { describe, expect, it } from 'vitest';
import { ENGINE_EVENT_KINDS, ENGINE_FORBIDDEN_KEYS } from '@fulcrumaxe/runner-protocol';
import { TIMELINE_FIELDS, TIMELINE_KINDS, TimelineRefused, projectTimelineBody } from '../src/engine/timeline.js';

describe('engine timeline projection (pure)', () => {
  it('shows only the fields listed for the kind and drops every other key', () => {
    const d = projectTimelineBody('merge_lane', { v: 1, engine_instance_id: 'x', seq: 3, ts: 'now', kind: 'merge_lane', pr: 7, discussion: 9, state: 'queued', surprise: 'new field' });
    expect(d).toEqual({ pr: 7, discussion: 9, state: 'queued' });
  });

  it('refuses a body with a forbidden key at any depth, naming neither the key nor its value', () => {
    for (const key of [...ENGINE_FORBIDDEN_KEYS, 'total_spend', 'TEXT']) {
      expect(() => projectTimelineBody('merge_lane', { pr: 7, state: 'queued', [key]: 'secret-value-123' }), key).toThrow(TimelineRefused);
      expect(() => projectTimelineBody('agent_stopped', { agent_id: 'a', usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, nested: { [key]: 'v' } } }), key).toThrow(TimelineRefused);
    }
    try {
      projectTimelineBody('merged', { pr: 1, message: 'secret-value-123' });
    } catch (e) {
      expect(String((e as Error).message)).not.toMatch(/secret|message/);
    }
  });

  it('refuses a kind that is not listed and a body that is not an object', () => {
    expect(() => projectTimelineBody('plan_snapshot', {})).toThrow(TimelineRefused);
    expect(() => projectTimelineBody('merged', null)).toThrow(TimelineRefused);
    expect(() => projectTimelineBody('merged', [])).toThrow(TimelineRefused);
  });

  it('keeps usage only whole, and leaves out a half-read or non-numeric one (never zero)', () => {
    expect(projectTimelineBody('agent_stopped', { usage: { input: 1, output: 2, cache_read: 3, cache_write: 4 } })).toEqual({ usage: { input: 1, output: 2, cache_read: 3, cache_write: 4 } });
    expect(projectTimelineBody('agent_stopped', { usage: { input: 1, output: 2 } })).toEqual({});
    expect(projectTimelineBody('agent_stopped', { usage: { input: 1, output: 2, cache_read: 3, cache_write: '4' } })).toEqual({});
  });

  it('shows host_resumed, which has no fields, as an empty detail and drops any a body adds', () => {
    expect(projectTimelineBody('host_resumed', {})).toEqual({});
    expect(projectTimelineBody('host_resumed', { reason: 'stopped_by_person' })).toEqual({});
  });

  it('drops non-scalar values under an allowed name', () => {
    expect(projectTimelineBody('merged', { pr: { a: 1 }, closes: true })).toEqual({ closes: true });
  });

  it('every listed kind is a real engine event kind, and no listed field is a forbidden key', () => {
    for (const k of TIMELINE_KINDS) expect(ENGINE_EVENT_KINDS as readonly string[], k).toContain(k);
    for (const [k, fields] of Object.entries(TIMELINE_FIELDS)) for (const f of fields) expect(ENGINE_FORBIDDEN_KEYS as readonly string[], `${k}.${f}`).not.toContain(f);
  });
});
