import { z } from "zod";

/**
 * D#845 ON-19b1: what a runner says about the GitHub account signed in on its machine, so the project setting can check that the person who switches a project to "acting as you" is the person signed in there. The runner
 * sends the numeric id and the login (the login is for the dialog; the id is what is compared, because a login can be renamed) and the token's scope names. The token itself is not in this message and never reaches the cloud:
 * the schema has no field that could hold one. `state` `ok` carries all three; `invalid` is GitHub refusing the token (nothing else is kept); `signed_out` clears what was kept.
 */
export const GITHUB_IDENTITY_PATH = "/api/runner/github-identity";
/** The scope names GitHub documents for classic tokens. A name outside this list is refused, not stored. */
export const GITHUB_SCOPE_NAMES = [
  "repo", "repo:status", "repo_deployment", "public_repo", "repo:invite", "security_events", "workflow", "gist", "notifications", "user", "read:user", "user:email", "user:follow", "project", "read:project",
  "delete_repo", "write:discussion", "read:discussion", "write:packages", "read:packages", "delete:packages", "admin:org", "write:org", "read:org", "admin:public_key", "write:public_key", "read:public_key",
  "admin:repo_hook", "write:repo_hook", "read:repo_hook", "admin:org_hook", "admin:gpg_key", "write:gpg_key", "read:gpg_key", "codespace", "copilot", "admin:enterprise",
  "manage_billing:enterprise", "read:enterprise", "manage_runners:enterprise", "manage_runners:org", "admin:ssh_signing_key", "write:ssh_signing_key", "read:ssh_signing_key",
  "manage_billing:copilot", "manage_billing:org", "sudo",
] as const;
const strict = <S extends z.ZodRawShape>(shape: S) => z.object(shape).strict();
export const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const GithubIdentityMessage = z.discriminatedUnion("state", [
  strict({ state: z.literal("ok"), github_user_id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), github_login: z.string().regex(GITHUB_LOGIN_PATTERN), scopes: z.array(z.enum(GITHUB_SCOPE_NAMES)).max(40) }),
  strict({ state: z.literal("invalid") }),
  strict({ state: z.literal("signed_out") }),
]);
export type GithubIdentityMessage = z.infer<typeof GithubIdentityMessage>;
export const GithubIdentityReply = strict({ recorded: z.literal(true) });
export type GithubIdentityReply = z.infer<typeof GithubIdentityReply>;
