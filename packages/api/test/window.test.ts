import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors.js';
import { checkWindowOrder, parseTimestamp, resolveRunsWindow } from '../src/window.js';

describe('resolveRunsWindow', () => {
  it('neither from nor to given resolves to {} -- no predicate at all', () => {
    expect(resolveRunsWindow({})).toEqual({ from: undefined, to: undefined });
  });

  it('a bare from=YYYY-MM-DD resolves to that day\'s start in UTC', () => {
    expect(resolveRunsWindow({ from: '2026-12-01' }).from).toEqual(new Date('2026-12-01T00:00:00.000Z'));
  });

  it('a bare to=YYYY-MM-DD resolves to the start of the NEXT day in UTC, so the picked day is covered through its end', () => {
    expect(resolveRunsWindow({ to: '2026-12-15' }).to).toEqual(new Date('2026-12-16T00:00:00.000Z'));
  });

  it('a full ISO 8601 timestamp with an offset is used exactly as written, for from and to alike', () => {
    const { from, to } = resolveRunsWindow({ from: '2026-12-01T09:30:00Z', to: '2026-12-15T23:00:00+02:00' });
    expect(from).toEqual(new Date('2026-12-01T09:30:00Z'));
    expect(to).toEqual(new Date('2026-12-15T23:00:00+02:00'));
  });

  it('from=to=D is a valid one-day window, not an error, because the ordering check compares resolved instants', () => {
    const { from, to } = resolveRunsWindow({ from: '2026-12-15', to: '2026-12-15' });
    expect(from).toEqual(new Date('2026-12-15T00:00:00.000Z'));
    expect(to).toEqual(new Date('2026-12-16T00:00:00.000Z'));
  });

  it('an unparseable from or to is 422 invalid_request, with details naming the field', () => {
    for (const path of ['from', 'to'] as const) {
      try {
        resolveRunsWindow({ [path]: 'not-a-date' });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).status).toBe(422);
        expect((err as ApiError).code).toBe('invalid_request');
        expect((err as ApiError).details).toEqual([{ path, code: 'invalid_string' }]);
      }
    }
  });

  it('a resolved from at or after a resolved to is 422 invalid_window', () => {
    try {
      resolveRunsWindow({ from: '2026-12-16', to: '2026-12-15' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(422);
      expect((err as ApiError).code).toBe('invalid_window');
    }
  });

  it('a full-offset from at or after a full-offset to is also 422 invalid_window', () => {
    expect(() => resolveRunsWindow({ from: '2026-12-15T10:00:00Z', to: '2026-12-15T09:00:00Z' })).toThrow(ApiError);
  });

  it('accepts a full-year window: no span cap, unlike resolveWindow', () => {
    expect(() => resolveRunsWindow({ from: '2020-01-01', to: '2026-12-31' })).not.toThrow();
  });
});

describe('parseTimestamp (shared with GET /api/v1/stats)', () => {
  it('refuses a bare, offsetless date -- callers that want to widen one use their own logic, not this', () => {
    expect(() => parseTimestamp('2026-12-01', 'from')).toThrow(ApiError);
  });

  it('accepts a full ISO 8601 timestamp with a Z or numeric offset', () => {
    expect(parseTimestamp('2026-12-01T00:00:00Z', 'from')).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(parseTimestamp('2026-12-01T00:00:00+02:00', 'to')).toEqual(new Date('2026-12-01T00:00:00+02:00'));
  });
});

describe('checkWindowOrder', () => {
  it('throws invalid_window when from is at or after to, never when from is strictly earlier', () => {
    expect(() => checkWindowOrder(new Date('2026-01-02'), new Date('2026-01-01'))).toThrow(ApiError);
    expect(() => checkWindowOrder(new Date('2026-01-01'), new Date('2026-01-01'))).toThrow(ApiError);
    expect(() => checkWindowOrder(new Date('2026-01-01'), new Date('2026-01-02'))).not.toThrow();
  });
});
