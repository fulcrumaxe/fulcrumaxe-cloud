/**
 * The model's whole vocabulary: four tools, validated before anything runs. Anything outside it (an unknown tool, a width that is not one of the three,
 * a coordinate outside the image, extra or mistyped arguments) is rejected without being executed. Pure: no I/O.
 */
export const WIDTHS = [390, 820, 1280] as const;
export type Width = (typeof WIDTHS)[number];
export interface Size {
  w: number;
  h: number;
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export type Severity = 'low' | 'medium' | 'high';
export interface Bug {
  title: string;
  severity: Severity;
  width: Width;
  box: Box;
  note: string;
}

export type Action =
  | { tool: 'zoom'; width: Width; region: Box }
  | { tool: 'recapture'; width: Width }
  | { tool: 'click'; width: Width; x: number; y: number }
  | { tool: 'report_bugs'; bugs: Bug[] };

export type Rejection = 'unknown_tool' | 'bad_arguments' | 'bad_width' | 'out_of_range' | 'too_many_bugs';
export type Validated = { ok: true; action: Action } | { ok: false; reason: Rejection };

const BOX = { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, w: { type: 'integer' }, h: { type: 'integer' } }, required: ['x', 'y', 'w', 'h'] };
const WIDTH = { type: 'integer', enum: [...WIDTHS] };
export const TOOL_DEFS = [
  { name: 'zoom', description: 'Look closer at a region of the latest screenshot at one width (pixels of that screenshot). Returns a 2x crop.', input_schema: { type: 'object', properties: { width: WIDTH, region: BOX }, required: ['width', 'region'] } },
  { name: 'recapture', description: 'Take the page again at one width.', input_schema: { type: 'object', properties: { width: WIDTH }, required: ['width'] } },
  { name: 'click', description: 'Click a point of the latest screenshot at one width (pixels of that screenshot), then take the page again. Same-site links only.', input_schema: { type: 'object', properties: { width: WIDTH, x: { type: 'integer' }, y: { type: 'integer' } }, required: ['width', 'x', 'y'] } },
  {
    name: 'report_bugs',
    description: 'Finish with the list of visual bugs found (an empty list when there are none). Boxes are in pixels of the screenshot at that width.',
    input_schema: {
      type: 'object',
      properties: { bugs: { type: 'array', maxItems: 20, items: { type: 'object', properties: { title: { type: 'string' }, severity: { type: 'string', enum: ['low', 'medium', 'high'] }, width: WIDTH, box: BOX, note: { type: 'string' } }, required: ['title', 'severity', 'width', 'box', 'note'] } } },
      required: ['bugs'],
    },
  },
];
export const TOOL_NAMES: readonly string[] = TOOL_DEFS.map((t) => t.name);
export const MAX_BUGS = 20;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const onlyKeys = (o: Record<string, unknown>, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const isWidth = (v: unknown): v is Width => (WIDTHS as readonly unknown[]).includes(v);

/** A box with a positive size lying wholly inside an image of `size`; with `clamp`, a box that only overlaps the image is cut to it (one wholly outside is still refused). */
function parseBox(v: unknown, size: Size | undefined, clamp = false): Box | 'bad_arguments' | 'out_of_range' {
  if (!isObj(v) || !onlyKeys(v, ['x', 'y', 'w', 'h']) || !isInt(v.x) || !isInt(v.y) || !isInt(v.w) || !isInt(v.h)) return 'bad_arguments';
  if (v.w < 1 || v.h < 1 || size === undefined) return 'out_of_range';
  if (!clamp) return v.x < 0 || v.y < 0 || v.x + v.w > size.w || v.y + v.h > size.h ? 'out_of_range' : { x: v.x, y: v.y, w: v.w, h: v.h };
  const x0 = Math.max(0, v.x);
  const y0 = Math.max(0, v.y);
  const x1 = Math.min(size.w, v.x + v.w);
  const y1 = Math.min(size.h, v.y + v.h);
  return x1 <= x0 || y1 <= y0 ? 'out_of_range' : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** `sizes` is the size of the latest screenshot at each width: a width with none cannot be zoomed, clicked or reported on. */
export function validateToolCall(name: string, input: Record<string, unknown>, sizes: Partial<Record<Width, Size>>): Validated {
  const fail = (reason: Rejection): Validated => ({ ok: false, reason });
  if (!TOOL_NAMES.includes(name)) return fail('unknown_tool');
  if (name === 'report_bugs') {
    if (!onlyKeys(input, ['bugs']) || !Array.isArray(input.bugs)) return fail('bad_arguments');
    if (input.bugs.length > MAX_BUGS) return fail('too_many_bugs');
    const bugs: Bug[] = [];
    for (const b of input.bugs) {
      if (!isObj(b) || !onlyKeys(b, ['title', 'severity', 'width', 'box', 'note'])) return fail('bad_arguments');
      if (typeof b.title !== 'string' || typeof b.note !== 'string' || (b.severity !== 'low' && b.severity !== 'medium' && b.severity !== 'high')) return fail('bad_arguments');
      if (!isWidth(b.width)) return fail('bad_width');
      const box = parseBox(b.box, sizes[b.width], true);
      if (typeof box === 'string') return fail(box);
      bugs.push({ title: b.title.slice(0, 120), severity: b.severity, width: b.width, box, note: b.note.slice(0, 400) });
    }
    return { ok: true, action: { tool: 'report_bugs', bugs } };
  }
  if (!isWidth(input.width)) return fail(input.width === undefined ? 'bad_arguments' : 'bad_width');
  const width = input.width;
  if (name === 'recapture') return onlyKeys(input, ['width']) ? { ok: true, action: { tool: 'recapture', width } } : fail('bad_arguments');
  if (name === 'zoom') {
    if (!onlyKeys(input, ['width', 'region'])) return fail('bad_arguments');
    const region = parseBox(input.region, sizes[width]);
    return typeof region === 'string' ? fail(region) : { ok: true, action: { tool: 'zoom', width, region } };
  }
  if (!onlyKeys(input, ['width', 'x', 'y']) || !isInt(input.x) || !isInt(input.y)) return fail('bad_arguments');
  const size = sizes[width];
  if (size === undefined || input.x < 0 || input.y < 0 || input.x >= size.w || input.y >= size.h) return fail('out_of_range');
  return { ok: true, action: { tool: 'click', width, x: input.x, y: input.y } };
}
