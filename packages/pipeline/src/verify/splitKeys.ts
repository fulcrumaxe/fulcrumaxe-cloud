import { SPLIT_MASK_SHAPES, TOKEN_SHAPE_PATTERN_SOURCES } from '@fulcrumaxe/runner-protocol';

/**
 * D#6: a key that a page shows in pieces. The mask that follows reads text as it stands, so a key broken by a line, a space, an accent or a blank character is not
 * recognised there. Here the known key forms are looked for with those passed over. Only shapes that are keys by their own prefix are used, and pieces that all read
 * as ordinary words are left alone: a masked sentence takes from a person the reason they need.
 */

/** Read past between the pieces of a key: white space (a no-break space too), combining marks, the blank braille cell and what shows as nothing. */
const PASSED_OVER = /[\s\p{Default_Ignorable_Code_Point}\p{Mn}\u2800]/u;
/** Only the start of a string is read: what is stored is cut far shorter. */
const READ = 8_000;
/** A match is not longer than this: the slice tried at each word start. */
const LONGEST = 600;

/** A private key block, a database address and an address with a sign-in in it are not keys cut into pieces: they are told by what surrounds them. */
const NOT_BY_PREFIX: readonly string[] = ['pem_private_key', 'postgres_uri', 'url_userinfo'];
const SHAPES: readonly RegExp[] = [
  ...TOKEN_SHAPE_PATTERN_SOURCES.map((source) => new RegExp(source, 'y')),
  ...SPLIT_MASK_SHAPES.filter((shape) => !NOT_BY_PREFIX.includes(shape.name)).map((shape) => new RegExp(shape.source, `${shape.flags.replace('g', '')}y`)),
];

/** A piece a sentence could hold: words, numbers, "v2", "2nd", or a marker that is only named ("sk_live_"). */
const ORDINARY = /^(?:(?:[A-Z]?[a-z]+|[A-Z]+|[0-9]+)(?:-(?:[A-Z]?[a-z]+|[0-9]+))*|[vV][0-9]{1,2}|[0-9]{1,2}(?:st|nd|rd|th)|.*[-_])?$/;

/** A letter under its accent: a precomposed letter is read as the letter. */
function plain(char: string): string {
  if (char < '\u0080') return char;
  const parts = char.normalize('NFD');
  return /^[A-Za-z][\u0300-\u036f]+$/.test(parts) ? parts[0]! : char;
}

const matchAt = (shape: RegExp, text: string): string | undefined => {
  shape.lastIndex = 0;
  return shape.exec(text)?.[0];
};

/**
 * The length, from `k`, of a key that stands cut into one width: three or more whole pieces of the same length, the first holding more than the key's marker,
 * with a shorter piece that closes the match. 0 when the text does not stand so.
 */
function evenlyCut(squeezed: string, at: readonly number[], k: number, starts: readonly number[], length: number): number {
  /** Does a piece end after `end` characters: nothing follows, or something was passed over. */
  const ends = (end: number): boolean => k + end >= at.length || at[k + end]! !== at[k + end - 1]! + 1;
  const width = starts[1] ?? 0;
  if (width === 0 || /[-_]$/.test(squeezed.slice(k, k + width))) return 0;
  let n = 1;
  while (n < starts.length && (starts[n + 1] ?? length) - starts[n]! === width && ends(starts[n]! + width)) n += 1;
  if (n < 3) return 0;
  const piece = (i: number): string => squeezed.slice(k + starts[i]!, k + starts[i]! + width);
  let m = n;
  // A key in lower-case letters only reads as words all through. In any other, a word at the end of the run is the sentence.
  if (starts.slice(1, n - 1).some((_from, i) => !/^[a-z]+$/.test(piece(i + 1)))) while (m > 1 && ORDINARY.test(piece(m - 1))) m -= 1;
  if (m < 2) return 0;
  let end = starts[m - 1]! + width;
  // What is shorter than the width and closes the match is the key's last piece.
  const stopped = ends(length) || (/^[.,;:!?)\]"']/.test(squeezed.slice(k + length)) && ends(length + 1));
  if (m === n && n === starts.length - 1 && length - starts[n]! < width && stopped) end = length;
  return end;
}

/** `text` with every key that stands in pieces shown as `[redacted]`. A key in one piece is left for the mask that follows. */
export function maskSplitKeys(text: string): string {
  let squeezed = '';
  /** Where each character of `squeezed` stands in `text`. */
  const at: number[] = [];
  for (let i = 0; i < Math.min(text.length, READ); i += 1) {
    const point = String.fromCodePoint(text.codePointAt(i)!);
    if (PASSED_OVER.test(point)) {
      i += point.length - 1;
      continue;
    }
    squeezed += plain(text[i]!);
    at.push(i);
  }
  const hidden: [number, number][] = [];
  for (let k = 0; k < at.length; k += 1) {
    if (at[k]! > 0 && /[A-Za-z0-9]/.test(text[at[k]! - 1]!)) continue; // only where a word starts in the text as it reads
    const rest = squeezed.slice(k, k + LONGEST);
    for (const shape of SHAPES) {
      const found = matchAt(shape, rest);
      if (found === undefined) continue;
      /** Where the pieces begin, counted from `k`. */
      const starts = [0];
      for (let j = 1; j < found.length; j += 1) if (at[k + j] !== at[k + j - 1]! + 1) starts.push(j);
      // A key cut into one width stays a key when its pieces read as words. This only ever hides more than what follows does.
      const cutTo = evenlyCut(squeezed, at, k, starts, found.length);
      if (cutTo !== 0) hidden.push([at[k]!, at[k + cutTo - 1]! + 1]);
      let end = found.length;
      // A shape with no fixed end runs on into the sentence. Two plain words in a row are the sentence, and so is one after a marker that goes on in plain words.
      const piece = (n: number): string => found.slice(starts[n], starts[n + 1] ?? end);
      const word = (n: number): boolean => /^[a-z]+$/.test(piece(n));
      const tail = piece(0).replace(/^.*[-_]/, '');
      if (starts.length > 1 && word(1) && tail !== '' && ORDINARY.test(tail)) continue;
      const prose = starts.findIndex((_from, n) => n > 0 && n + 1 < starts.length && word(n) && word(n + 1));
      if (prose !== -1) {
        // Where the cut leaves no key, the word it cut at was a piece of the key: the cut is put one piece later.
        let cut = prose;
        while (cut < starts.length && matchAt(shape, found.slice(0, starts[cut]!)) !== found.slice(0, starts[cut]!)) cut += 1;
        if (cut === starts.length) continue;
        end = starts[cut]!;
        starts.length = cut;
      }
      // Words after a key are not part of it, as far as what is left is still one.
      while (starts.length > 1) {
        const last = starts[starts.length - 1]!;
        if (!ORDINARY.test(found.slice(last, end)) || matchAt(shape, found.slice(0, last)) !== found.slice(0, last)) break;
        starts.pop();
        end = last;
      }
      if (starts.length < 2) continue;
      const pieces = starts.map((from, n) => found.slice(from, starts[n + 1] ?? end));
      pieces[0] = pieces[0]!.replace(/^.*[-_]/, '');
      if (pieces.every((piece) => ORDINARY.test(piece))) continue;
      hidden.push([at[k]!, at[k + end - 1]! + 1]);
    }
  }
  let out = '';
  let done = 0;
  for (const [from, to] of hidden.sort((a, b) => a[0] - b[0])) {
    if (from >= done) out += `${text.slice(done, from)}[redacted]`;
    done = Math.max(done, to);
  }
  return out + text.slice(done);
}
