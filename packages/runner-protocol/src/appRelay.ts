import { z } from "zod";

/**
 * Forge workspace apps FA-15: what a runner says to the cloud about the calls an app's window makes to its backend (the relay). Runner-signed routes, one nonce each. Both messages are closed.
 *
 *   claim   `POST /api/runner/app-relay/claim {}` hands over the calls queued for this runner's own backends, each once (the cloud removes the call's token as it hands it over).
 *   answer  `POST /api/runner/app-relay/calls/:id/answer` is the backend's answer to a call this runner took: a status with an optional content type and body, or one closed error word. Only the type and the body of the
 *           backend's reply travel; no other header does, so a cookie or a hop-by-hop header has no field to ride in.
 */
export const APP_RELAY_CLAIM_PATH = "/api/runner/app-relay/claim";
export const APP_RELAY_ANSWER_PATH = (callId: string): string => `/api/runner/app-relay/calls/${callId}/answer`;
/** The call's own limits (the cloud's relay enforces them first): a request body of 1 MiB, an answer of 4 MiB. */
export const APP_RELAY_REQUEST_MAX_BYTES = 1024 * 1024;
export const APP_RELAY_ANSWER_MAX_BYTES = 4 * 1024 * 1024;
/** The most calls one claim returns. */
export const APP_RELAY_CLAIM_MAX = 4;
/** The audience of the token a call carries: exactly one install's backend. The cloud signs it, the runner's forwarder checks it before delivery, and the backend checks it again against the published key. */
export const APP_BACKEND_TOKEN_AUDIENCE = (installId: string): string => `fx-app-backend:${installId.toLowerCase()}`;
const base64Len =(bytes: number): number => Math.ceil(bytes / 3) * 4;
/** A claim reply is at most this many bytes of JSON: four calls of 1 MiB body in base64, plus their tokens and paths. */
export const APP_RELAY_CLAIM_REPLY_MAX_BYTES = APP_RELAY_CLAIM_MAX * (base64Len(APP_RELAY_REQUEST_MAX_BYTES) + 8192) + 4096;
/** An answer request is at most this many bytes of JSON: a 4 MiB body in base64 and its small fields. */
export const APP_RELAY_ANSWER_MAX_REQUEST_BYTES = base64Len(APP_RELAY_ANSWER_MAX_BYTES) + 4096;

const strict = <S extends z.ZodRawShape>(shape: S) => z.object(shape).strict();
export const APP_RELAY_ERRORS = ["backend_crashed", "response_too_large", "backend_unavailable"] as const;

export const AppRelayClaimRequest = strict({});
export const AppRelayClaimedCall = strict({
  call_id: z.string().uuid(),
  install_id: z.string().uuid(),
  generation: z.number().int().safe().min(1),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().min(1).max(2048),
  body_base64: z.string().max(base64Len(APP_RELAY_REQUEST_MAX_BYTES)).nullable(),
  token: z.string().min(1).max(2048),
});
export const AppRelayClaimReply = strict({ calls: z.array(AppRelayClaimedCall).max(APP_RELAY_CLAIM_MAX) });
export type AppRelayClaimedCall = z.infer<typeof AppRelayClaimedCall>;

/** Exactly one of `status` or `error`; the error carries neither a type nor a body. */
export const AppRelayAnswerRequest = strict({
  status: z.number().int().min(100).max(599).optional(),
  content_type: z.string().max(200).optional(),
  body_base64: z.string().max(base64Len(APP_RELAY_ANSWER_MAX_BYTES)).optional(),
  error: z.enum(APP_RELAY_ERRORS).optional(),
}).refine((m) => (m.status === undefined) !== (m.error === undefined) && (m.error === undefined || (m.content_type === undefined && m.body_base64 === undefined)), "one of status or error");
export type AppRelayAnswerRequest = z.infer<typeof AppRelayAnswerRequest>;
export const AppRelayAnswerReply = strict({ recorded: z.literal(true) });
