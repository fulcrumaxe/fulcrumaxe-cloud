// PH-3.13 H6b: "Disconnect everything" removes keys the Vercel, Runners (Hetzner token) and Model key windows may have open. Each of them
// must listen for the change event its removal emits, or it keeps showing a connection that is gone.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../apps/${p}`, import.meta.url), "utf8");

describe("windows that hold a removable key refresh when it is removed elsewhere", () => {
  for (const [file, event] of [
    ["vercel/vercel-app.js", "vercel_connection.changed"],
    ["runners/runners-app.js", "machine_credential.changed"],
    ["model-key/model-key-app.js", "model_connection.changed"],
  ]) {
    it(`${file} listens for ${event}`, () => {
      expect(read(file)).toContain(`on("${event}"`);
    });
  }
});
