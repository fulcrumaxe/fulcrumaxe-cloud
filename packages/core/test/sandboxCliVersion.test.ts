import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SANDBOX_CLI_VERSION } from '../src/runs/sandboxCliVersion.js';

describe('SANDBOX_CLI_VERSION', () => {
  it('is the version the sandbox image pins, a plain version number', () => {
    const lock = JSON.parse(readFileSync(new URL('../../../infra/sandbox-image/versions.lock.json', import.meta.url), 'utf8'));
    expect(SANDBOX_CLI_VERSION).toBe(lock.artifacts.claude.version);
    expect(SANDBOX_CLI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
