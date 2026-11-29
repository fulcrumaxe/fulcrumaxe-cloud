import { Buffer } from "node:buffer";

// D#845 MC-9b2: a hostile archive for the state carry's tests. The host's reader takes every entry's size from its ustar header; GNU tar takes it from a pax `size` record when there is one.
// So an archive can show the host one plain file while GNU tar sees that file's body as more headers (a link, a `.git` directory, a credential-named file, a FIFO and a hard link).

/** A 512-byte ustar header. */
export function ustarHeader(name: string, type: string, size: number, link = "", mode = 0o644): Buffer {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, "utf8");
  b.write(mode.toString(8).padStart(7, "0") + "\0", 100);
  b.write("0000000\0", 108);
  b.write("0000000\0", 116);
  b.write(size.toString(8).padStart(11, "0") + "\0", 124);
  b.write("00000000000\0", 136);
  b.write("        ", 148);
  b.write(type, 156);
  b.write(link, 157, 100, "utf8");
  b.write("ustar\0", 257);
  b.write("00", 263);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += b[i] as number;
  b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return b;
}
export const padBlock = (buf: Buffer): Buffer => Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
/** One pax record: `<length> <key>=<value>\n`, the length counting itself. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len++;
  return `${String(len)}${body}`;
}

/** The archive: a pax header with `size=0`, then `a.md` whose ustar size is the length of five hidden headers, then the end. `outside` is where the hidden symlink points. */
export function paxSizeDesyncTar(outside: string): Buffer {
  const pax = Buffer.from(paxRecord("size", "0"));
  const hidden = Buffer.concat([ustarHeader("evil", "2", 0, outside), ustarHeader(".git", "5", 0), ustarHeader("id_rsa", "0", 0), ustarHeader("fifo", "6", 0), ustarHeader("hl", "1", 0, "a.md")]);
  return Buffer.concat([ustarHeader("PaxHeaders/a", "x", pax.length), padBlock(pax), ustarHeader("a.md", "0", hidden.length), hidden, Buffer.alloc(1024)]);
}
