import { describe, expect, it } from 'vitest';
import { stillRedSentence } from '../src/work-items/fixStuck.js';

describe('two empty fix rounds with red checks', () => {
  it('names the checks, and says nothing when no check is named', () => {
    expect(stillRedSentence(['red_check_static'])).toMatch(/^Two fix rounds changed nothing, and this check is still red: check static\./);
    expect(stillRedSentence(['red_check_static', 'red_workspace_e2e_phone'])).toContain('these checks are still red: check static, workspace e2e phone.');
    expect(stillRedSentence(['red_'])).toBeNull();
    expect(stillRedSentence([])).toBeNull();
    expect(stillRedSentence(['code_reviewer'])).toBeNull();
  });
});
