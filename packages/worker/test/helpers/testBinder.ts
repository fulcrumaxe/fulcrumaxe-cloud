import { generateKeyPairSync } from "node:crypto";
import { bindJob } from "@fulcrumaxe/runner-protocol";

/**
 * PH-4.10x: a runner at the current protocol is handed only a job bound to it, so a claim facade that serves one needs a binder. These tests do not read the binding
 * (runnerClaims.pg.test.ts pins it), so any Ed25519 key signs it.
 */
const key = generateKeyPairSync("ed25519").privateKey;
export const testBinder = { bindJob: (signed: Parameters<typeof bindJob>[0], input: Parameters<typeof bindJob>[1]) => bindJob(signed, input, key) };
