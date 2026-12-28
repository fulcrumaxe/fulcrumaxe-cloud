import { describe, expect, it } from 'vitest';
import { FORGE_CLOSED_SENTENCE, forgeIntake } from '../src/forgeIntake.js';

describe('what the engine takes that is new', () => {
  it('is nothing, as built; offering it again is this one value', () => {
    expect(forgeIntake).toEqual({ open: false });
    expect(FORGE_CLOSED_SENTENCE).not.toMatch(/forge/i);
  });
});
