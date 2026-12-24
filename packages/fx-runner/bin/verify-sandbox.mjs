#!/usr/bin/env node
// The entry of the verify browser server inside a cloud sandbox. It is never run from this folder: scripts/build-sandbox-verify.mjs bundles it, with
// what it imports, into the script the sandbox port writes. The browser library is the one the sandbox image keeps under /opt/fx.
import { createRequire } from "node:module";
import { HIGH_CONFIDENCE_SHAPES, redactShapes, TOKEN_SHAPE_PATTERN_SOURCES } from "@fulcrumaxe/runner-protocol/redact";
import { startSandboxVerifyServer } from "../src/verifyBrowser/sandbox.js";

const imageRequire = createRequire("/opt/fx/lib/");
const server = startSandboxVerifyServer({
  argv: process.argv.slice(2),
  input: process.stdin,
  output: process.stdout,
  redactShapes,
  splitShapes: { tokenSources: TOKEN_SHAPE_PATTERN_SOURCES, shapes: HIGH_CONFIDENCE_SHAPES },
  playwright: { load: async () => imageRequire("playwright-core"), available: () => true },
  log: (line) => process.stderr.write(`${line}\n`),
});
await server.done;
