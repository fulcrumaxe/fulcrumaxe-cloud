import { signalPath, type SignalRead, type SignalReader, type SignalResults } from "@fx/interview";

/** D#291 PI-6b: the real `SignalReader` over a `repo_signals` client. It sends exactly what `signalPath` names (GET, no query, no body) and throws only fixed, textless errors. */
export interface SignalHttp {
  request(req: { method: "GET"; path: string }): Promise<{ status: number; body: unknown }>;
  close?(): Promise<void>;
}
/** One whole inference may take this long (each call has the client's own timeout too). */
export const SIGNAL_DEADLINE_MS = 20_000;
/** GitHub serves a file's text inline up to about 1 MB; a larger file, or a listing longer than this, is read as absent. */
const MAX_FILE_BYTES = 1_000_000;
const MAX_LISTING = 1000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function createSignalReader(http: SignalHttp, repo: { owner: string; name: string }, opts: { deadlineMs?: number } = {}): SignalReader {
  const deadline = Date.now() + (opts.deadlineMs ?? SIGNAL_DEADLINE_MS);
  const fetchOne = async (op: SignalRead): Promise<unknown> => {
    // `signalPath` refuses anything off the allowlist (and a hostile owner or name) before a request is made.
    const path = signalPath(op, repo);
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("signal_deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        http.request({ method: "GET", path }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("signal_deadline")), left);
        }),
      ]);
      if (res.status === 404) return null;
      if (res.status !== 200) throw new Error("signal_status");
      return res.body;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  /** A file's text, or null when it is absent, not a plain file, not the file that was asked for, not base64 text, or too large. */
  const text = (body: unknown, name: string): string | null => {
    // A symlink answers with its target's content and the target's own path: only the named file itself counts.
    if (!isRecord(body) || body["path"] !== name || body["type"] !== "file" || body["encoding"] !== "base64" || typeof body["content"] !== "string") return null;
    const size = body["size"];
    if (typeof size !== "number" || !Number.isFinite(size) || size > MAX_FILE_BYTES || body["content"].length > MAX_FILE_BYTES * 2) return null;
    return Buffer.from(body["content"], "base64").toString("utf8");
  };
  return {
    async read<K extends SignalRead["kind"]>(op: Extract<SignalRead, { kind: K }>): Promise<SignalResults[K]> {
      const body = await fetchOne(op);
      let out: SignalResults[SignalRead["kind"]];
      if (op.kind === "languages") out = isRecord(body) ? body : null;
      else if (op.kind === "root_tree") {
        out = Array.isArray(body)
          ? body.slice(0, MAX_LISTING).flatMap((e: unknown) => (isRecord(e) && typeof e["name"] === "string" && typeof e["type"] === "string" ? [{ name: e["name"], type: e["type"] }] : []))
          : null;
      } else out = text(body, (op as Extract<SignalRead, { name: string }>).name);
      return out as SignalResults[K];
    },
  };
}
