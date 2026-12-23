import type { BrowserMethod, LocalOnlyEvent } from "@fulcrumaxe/runner-protocol";
import type { CleanEnvOptions, CredentialMode } from "../job/cleanEnv.js";
import type { SessionPlan } from "../job/runJob.js";
import type { InterruptibleRuntime } from "../sandbox/hostSandbox.js";
import type { JobLimits } from "../sandbox/jobLimits.js";
import type { ProtectedPaths } from "../sandbox/sandboxSettings.js";
import type { VerifyServerSpec } from "../verifyBrowser/spec.js";
import type { InstructionCanaryResult } from "../instructionCanaryState.js";
import type { GitCapture } from "./git.js";

/** The detail of the `claude_binary_missing` refusal when no runnable copy of the CLI exists at all (as opposed to copies the user-owned rule refused, which carry their own sentence). */
export const NO_CLAUDE_FOUND = "no runnable claude found on the search path";

/** Runs a program in `cwd` with exactly this environment and no shell; ends its whole process group on the time limit or the signal; keeps the last `tailChars` of its output. */
export type InstallCapture = (command: string, args: readonly string[], env: Record<string, string>, cwd: string, timeoutMs: number, tailChars: number, signal: AbortSignal | undefined, feed: Buffer | undefined, onLine?: (line: string) => void, onData?: (stream: "stdout" | "stderr", chunk: Buffer) => void) => Promise<{ code: number | null; tail: string; timedOut: boolean; aborted: boolean }>;

/** What `doctor` shows of the agent CLI: its version against the minimum, the flags it lacks, and whether a login of the right kind exists. */
export interface EngineReport {
  /** Undefined when `--version` did not parse. */
  version: string | undefined;
  minimumVersion: string;
  versionSupported: boolean;
  /** Undefined when not checked: the version is unreadable or too old, or `--help` could not be read. */
  missingFlags: readonly string[] | undefined;
  /** D#587 bug 23: what the engine host's argument vector needs and `--help` does not list (empty when none; undefined when `--help` was not read). */
  missingHostFlags?: readonly string[] | undefined;
  /** `unknown` when no login mode was given. */
  login: "yes" | "no" | "unknown";
  /** A short plain label such as `claude.ai`; nothing else of the CLI's answer. */
  authMethod?: string;
}

/**
 * What `fx-runner run` is given of the agent runtime, so that the command itself names no engine (D#6 R4a-2b). The program's entry
 * point builds one for the user's installed agent CLI (`createClaudeKit`); another engine would bring its own.
 */
export interface EngineKit {
  /** Setup time: the absolute real path of the installed agent binary, found once along `searchPath`. Throws an `EngineRefusal` if there is none. */
  locate(searchPath: string): string;
  /** `fx-runner doctor`: what the installed agent CLI at `binaryPath` answers about itself. It makes no model request. */
  inspect(input: { binaryPath: string; envOptions: CleanEnvOptions; stateDir: string; loginMode: "subscription" | "api_key" | undefined; /** Aborting ends the CLI children the reading started (and starts no further one). */ signal?: AbortSignal }): Promise<EngineReport>;
  /**
   * D#601 MEM-7: runs the agent CLI once in a directory holding a canary instruction file, with the engine's own arguments, and says whether the file was
   * loaded. One short model turn. `argv` keys the stored answer, so a change of arguments checks again. Absent: no such check is wired.
   */
  instructionCanary?(input: { binaryPath: string; credentials: CredentialMode; envOptions: CleanEnvOptions; signal?: AbortSignal }): Promise<InstructionCanaryResult>;
  /** The key a stored `instructionCanary` pass is tied to (a fingerprint of the engine's argument list). Present when `instructionCanary` is. */
  instructionCanaryKey?(): string;
  /** The runtime for one job, from the `sandbox` block the host tier built for it. */
  makeRuntime(input: {
    binaryPath: string;
    credentials: CredentialMode;
    envOptions: CleanEnvOptions;
    sandboxSettings: Record<string, unknown>;
    protectedPaths: ProtectedPaths;
    stateDir: string;
    onLocalEvent: (event: LocalOnlyEvent) => void;
    /** D#6 C43-6: the agent's near-limit warning, as it appears in its stream. Not uploaded. */
    onNearLimit?: (info: { resetsAtMs?: number }) => void;
    /** D#6 R7b: the per-job variables of a job that carries sandbox allowances (see `CleanEnvOptions.jobEnv`); absent for a job without any. */
    jobEnv?: Readonly<Record<string, string>>;
    /** D#6 C43-5: the hard limits this job's agent runs under; absent where they cannot be enforced. */
    limits?: JobLimits;
    /** D#749 V2c-2b: how a playwright deploy verifier job starts the `fxverify` server (this program and the owner's browser settings). Absent or undefined: such a job is refused at its start. */
    verifyServer?: () => VerifyServerSpec | undefined;
  }): InterruptibleRuntime;
  /** Resume or fresh, from the local session index in the state directory. */
  planSession(stateDir: string, continues: { session_id: string | null; branch: string } | null): SessionPlan;
  recordSession(stateDir: string, sessionId: string, workspace: string): Promise<void>;
  /** The session a run was in, read from the run's own local transcript; undefined when it has none. The checkpoint turn of a handed-off run resumes it. Absent: no such lookup is wired. */
  sessionOfRun?(stateDir: string, runId: string): string | undefined;
  /** The bounded, shell-less capture the daemon runs git through. */
  capture: GitCapture;
  /** Like `capture`, with a large output limit (8 MB), for `nix print-dev-env`. Absent: no dev shell step is wired (D#6 R7c). */
  captureLarge?: GitCapture;
  /**
   * Runs a program in the foreground on the terminal's own streams (no shell, an explicit environment) and gives its exit code (null if it could
   * not start). The tmux client of `attach` goes through it.
   */
  foreground(command: string, args: readonly string[], env: Record<string, string>): Promise<number | null>;
  /** Resumes a taken-over run's agent session interactively, in its workspace, under the job's own settings (D#6 R4a-7). Throws an `EngineRefusal` if the run has no session left to resume. */
  takeOver(input: { /** The pid that holds the workspace for the session (the take-over pane process). */ pid: number; binaryPath: string; credentials: CredentialMode; envOptions: CleanEnvOptions; stateDir: string; runId: string; role: string; browserMethod?: BrowserMethod | undefined; /** Called once the session is about to start: every check has passed. */ onStart?: () => void }): Promise<number | null>;
  /** D#6 C44-4: runs the host-side dependency install in a directory, in its own process group that is ended on the time limit or the stop signal. Absent: no install is wired. */
  installCapture?: InstallCapture;
  /** The same capture with a short piece of the error output kept too: what the sandbox probe (`doctor`) reads its reason from. */
  captureWithStderr(command: string, args: readonly string[], env: Record<string, string>, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;
}
