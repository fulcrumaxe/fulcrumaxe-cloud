/**
 * Bug 175 (D#587): the proof a verify browser gives for a download control. No file is ever saved: the browser context keeps `acceptDownloads: false`, and the driver aborts the
 * triggered response as soon as its HEADERS are in (the body is never requested, read or stored). All that is kept is what the headers said: the status, the media type, the file name
 * of a `Content-Disposition` and, when the header gives one, the length. Every value comes from the app under test, so each is cut down to a short fixed alphabet before anyone sees it.
 */
export interface DownloadProof {
  status: number;
  /** The media type alone ("text/csv"), lower case, no parameters. Empty when the header is missing or does not fit the alphabet. */
  contentType: string;
  /** The file name of the disposition: a base name of letters, digits and `._ -` only. Empty when there is none. */
  filename: string;
  /** The `Content-Length` header, when it is a plain whole number. The body is never counted. */
  bytes?: number;
}

export interface HeaderEntry {
  name: string;
  value: string;
}

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,60}$/;
const SAFE_NAME = /[^A-Za-z0-9._ -]/g;

function header(headers: readonly HeaderEntry[], name: string): string | undefined {
  return headers.find((h) => h.name.toLowerCase() === name)?.value;
}

/** Removes what a name must not show, on the name as the header gave it. */
export type CleanName = (name: string) => string;

/** The base name a `Content-Disposition` value carries (`filename*` first, then `filename`), passed through `clean` when given, reduced to the safe alphabet and at most 100 characters. */
export function dispositionFilename(value: string | undefined, clean: CleanName = (name) => name): string {
  if (value === undefined) return "";
  let raw = "";
  const star = value.match(/filename\*\s*=\s*(?:[A-Za-z0-9-]*'[A-Za-z0-9-]*')?("?)([^;"]*)\1/i);
  if (star?.[2] !== undefined && star[2] !== "") {
    try {
      raw = decodeURIComponent(star[2]);
    } catch {
      // fx-swallow-ok: a name that does not decode is read as it came, then cut to the safe alphabet
      raw = star[2];
    }
  } else {
    const plain = value.match(/filename\s*=\s*(?:"([^"]*)"|([^;\s]*))/i);
    raw = plain?.[1] ?? plain?.[2] ?? "";
  }
  const base = raw.split(/[\\/]/).pop() ?? "";
  return clean(base).replace(SAFE_NAME, "").replace(/^\.+/, "").slice(0, 100);
}

/** Whether the headers announce a file for download: an `attachment` disposition (a bare `filename` counts too, as browsers save it). */
export function isDownloadResponse(headers: readonly HeaderEntry[]): boolean {
  const d = header(headers, "content-disposition");
  return d !== undefined && (/^\s*attachment\b/i.test(d) || /filename/i.test(d));
}

/** What the headers of one response show, in the closed shape above. */
export function proofFromHeaders(status: number, headers: readonly HeaderEntry[], clean?: CleanName): DownloadProof {
  const type = (header(headers, "content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const length = header(headers, "content-length")?.trim();
  const bytes = length !== undefined && /^\d{1,12}$/.test(length) ? Number(length) : undefined;
  return { status, contentType: MEDIA_TYPE.test(type) ? type : "", filename: dispositionFilename(header(headers, "content-disposition"), clean), ...(bytes === undefined ? {} : { bytes }) };
}

/** The values alone, as a page would show them: this is what the answer may quote. */
export function proofValues(p: DownloadProof): string {
  return [String(p.status), p.contentType, p.filename, ...(p.bytes === undefined ? [] : [`${p.bytes} bytes`])].filter((x) => x !== "").join(" ");
}

/** The reply the tool gives, labelled. */
export function proofLine(p: DownloadProof): string {
  return `status: ${p.status}; content-type: ${p.contentType === "" ? "none" : p.contentType}; filename: ${p.filename === "" ? "none" : p.filename}${p.bytes === undefined ? "" : `; length: ${p.bytes} bytes`}`;
}
