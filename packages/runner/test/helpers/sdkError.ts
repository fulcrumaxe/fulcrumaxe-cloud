import { APIError } from "@vercel/sandbox";

/** What the installed SDK throws for a refusal of the provider: its own `APIError`, built as its client builds it (the status is on the real `Response`). */
export const providerRefusal = (status: number): APIError<unknown> => new APIError(new Response(null, { status }), { message: "refused" });
