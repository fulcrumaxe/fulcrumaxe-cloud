import lock from "../../../../infra/sandbox-image/versions.lock.json" with { type: "json" };

/**
 * The CLI version the pinned sandbox image carries: `artifacts.claude.version` of the lockfile that builds the image. The runner checks a sandbox against it, and the
 * API offers a model by it. It lives here because the request path must not import the runner.
 */
export const SANDBOX_CLI_VERSION: string = lock.artifacts.claude.version;
