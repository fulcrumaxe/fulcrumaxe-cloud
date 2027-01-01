/**
 * The runner pieces the web app's rehearsal needs (apps/web/test/rehearsal). The request path reaches the runner only through the worker, its tests included,
 * so they are handed on from here.
 */
export { CLAUDE_CLI_VERSION, createTestConnectionStatusPort } from "@fx/runner";
export { DETECT_NONE, DETECT_SCRIPT } from "../../../runner/src/depsInstall.js";
export { runPlanePublish } from "../../../runner/src/planePublish/hook.js";
export { parsePlanePublishInput, phaseLine } from "../../../runner/src/planePublish/protocol.js";
export { parseSandboxName, sandboxNameFor } from "../../../runner/src/sandboxNaming.js";
export { buildSandboxEnv } from "../../../runner/src/sandboxEnv.js";
export { createVercelSandboxPort } from "../../../runner/src/vercelSandboxPort.js";
export { recordingSdk } from "../../../runner/test/helpers/recorderSdk.js";
export { createFakeModelConnectionPort } from "../../../runner/test/helpers/sandboxTargetFakes.js";

/** The composition root with its ports open to a test, loaded when first asked for. */
export const loadBuildWorker = async () => (await import("../../src/compositionRoot.js")).buildWorker;
