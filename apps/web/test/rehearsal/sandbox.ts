/**
 * The `@vercel/sandbox` stand-in. Every sandbox is "running"; the agent command answers with what the scripted agent for that sandbox's role says, and a publish
 * sandbox (pp-) answers with what the scripted publish says. The recorder behaviour the real VM has comes from the runner package's `recordingSdk`.
 */
import type { SdkCommand, SdkSandbox, VercelSandboxSdk } from "@fx/runner";
import { RUNNER_ELIGIBLE_ROLES } from "../../../../packages/runner-protocol/src/job.js";
import { CLAUDE_CLI_VERSION, DETECT_NONE, DETECT_SCRIPT, parseSandboxName, recordingSdk } from "../../../../packages/worker/test/support/rehearsalRunner.js";

export interface AgentCall {
  sandbox: string;
  role: string;
  /** Every file written into the sandbox, by path (the prompt is among them). */
  files: Map<string, string>;
  /** The agent command line the product built (set for an agent run). */
  argv: readonly string[];
  /** The one file the product feeds the agent on its standard input, byte for byte (set for an agent run). */
  promptFile: string;
}

export interface SandboxScript {
  /** The agent's final message for one run. */
  agent(call: AgentCall): Promise<string>;
  /** What the publish script prints (its phase lines) for one publish sandbox. */
  publish(call: AgentCall): Promise<string>;
  /** What `git rev-parse HEAD` answers in a run's checkout. */
  checkoutHead(call: AgentCall): string;
}

/**
 * The role a sandbox's name says, read by the product's own parser, against the product's own list of roles: no second list to fall behind it. A name of neither
 * kind is "unknown"; a role the product does not list is "unknown (its name)". Both fail the run.
 */
export function roleOf(sandbox: string): string {
  const parsed = parseSandboxName(sandbox);
  const role = parsed?.kind === "executor" ? "executor" : parsed?.kind === "ephemeral" ? parsed.role : undefined;
  if (role === undefined) return "unknown";
  return (RUNNER_ELIGIBLE_ROLES as readonly string[]).includes(role) ? role : `unknown (${role})`;
}

export function createSandboxSdk(script: SandboxScript, ran: string[]): VercelSandboxSdk {
  const boxes = new Map<string, SdkSandbox>();
  const make = (name: string): SdkSandbox => {
    const files = new Map<string, string>();
    let argv: readonly string[] = [];
    let promptFile = "";
    const call = (): AgentCall => ({ sandbox: name, role: roleOf(name), files, argv, promptFile });
    return {
      name,
      status: "running",
      currentSession: () => ({ sessionId: `sess-${name}` }),
      async runCommand(params: { cmd: string; args?: string[] }): Promise<SdkCommand> {
        const args = params.args ?? [];
        let out = "";
        let exitCode = 0;
        /** What an agent run prints, once the agent is done. */
        let answering: Promise<string> | undefined;
        if (args.includes(DETECT_SCRIPT)) exitCode = DETECT_NONE;
        else if (args[2] === "fx-pin") out = `${CLAUDE_CLI_VERSION}\n`;
        else if (params.cmd === "sh" && args[0] === "-c" && String(args[1]).includes("proc")) out = "12.5 3000 4096\n";
        else if (args.includes("fx-agent")) {
          ran.push(`agent ${call().role}`);
          argv = args.slice(args.indexOf("--") + 1);
          promptFile = files.get(args[args.indexOf("fx-agent") + 1]!) ?? "";
          // The command starts at once and answers when the agent does, as a real one: the product gives a start three minutes, and a recorded step takes longer.
          answering = script.agent(call()).then((result) => `${JSON.stringify({ type: "result", is_error: false, result, session_id: `cc-${name}`, total_cost_usd: 0.4, usage: { input_tokens: 1000, output_tokens: 200 } })}\n`);
          answering.catch(() => undefined);
        } else if (params.cmd === "git" && args.includes("rev-parse")) out = `${script.checkoutHead(call())}\n`;
        else if (name.startsWith("pp-")) {
          ran.push("publish");
          out = await script.publish(call());
        }
        return {
          async *logs() {
            const data = answering ? await answering : out;
            if (data) yield { stream: "stdout", data };
          },
          wait: async () => ({ exitCode: answering ? await answering.then(() => 0, () => 1) : exitCode }),
          kill: async () => undefined,
        } as SdkCommand;
      },
      async writeFiles(written: ReadonlyArray<{ path: string; content: unknown }>) {
        for (const f of written) files.set(f.path, String(f.content));
      },
      updateNetworkPolicy: async () => undefined,
      extendTimeout: async () => undefined,
      stop: async () => undefined,
      delete: async () => undefined,
      listSessions: async () => ({
        sessions: [{ id: `sess-${name}`, memory: 4096, region: "iad1", duration: 60_000, activeCpuDurationMs: 10_000, networkTransfer: { ingress: 5, egress: 100 } }],
        pagination: { next: null },
      }),
    } as unknown as SdkSandbox;
  };
  const box = (name: string): SdkSandbox => boxes.get(name) ?? (boxes.set(name, make(name)), boxes.get(name)!);
  return recordingSdk({ list: async () => ({ sandboxes: [], pagination: { next: null } }), create: async (p: { name: string }) => box(p.name), get: async (p: { name: string }) => box(p.name) } as unknown as VercelSandboxSdk) as VercelSandboxSdk;
}
