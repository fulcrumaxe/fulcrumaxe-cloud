import { describe, expect, it, vi } from 'vitest';

/**
 * The excused-names module reads the route table, so a route file that imports it at the top makes a cycle: whichever file is loaded first then sees the other
 * half built. It shows only when the route file is the way in, so each test loads it that way, in a fresh module graph.
 */
describe('the route table and verifyExcusedNames', () => {
  it.each(['../src/routes/work-item-activity.js', '../src/verifyExcusedNames.js'])('loads when %s is the first module asked for', async (first) => {
    vi.resetModules();
    await import(first);
    const { ROUTES } = await import('../src/routes/index.js');
    expect(ROUTES.map((r) => r.operationId)).toContain('approveWorkItem');
  });
});
