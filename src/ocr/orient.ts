import { localToPdf } from "../pdf/geometry";
import type { OcrBox, OcrEngine, OcrLine, OcrPage, OcrWord, PageMetaPt } from "./types";

export type OcrRotation = 0 | 90 | 180 | 270;
export const ROTATIONS: readonly OcrRotation[] = [0, 90, 180, 270];

/** A first pass at least this confident, with enough real words, is trusted without probing other orientations. */
export const STRONG_CONFIDENCE = 0.75;
export const MIN_WORDS = 5;
export const PROBE_MAX_EDGE = 1200;
export const MIN_SWITCH_SCORE = 3;
export const SWITCH_RATIO = 1.5;
/** Probing stops once this much time has gone, so the first-pass result is still saved before the queue's own timeout. */
export const ORIENT_BUDGET_MS = 40_000;
/** A first pass slower than this means probing four more passes would not fit: keep the first result. */
export const FIRST_PASS_SLOW_MS = 12_000;

const WORDLIKE = /[A-Za-z0-9]{2,}/;

/** Maps a box from the view frame at `rotation` (bottom-left origin, points) back to unrotated page space. */
function unrotateBox(b: OcrBox, rotation: OcrRotation, baseMeta: PageMetaPt): OcrBox {
  const viewH = rotation === 90 || rotation === 270 ? baseMeta.widthPt : baseMeta.heightPt;
  const meta = { widthPt: baseMeta.widthPt, heightPt: baseMeta.heightPt, scale: 1, rotation };
  const pts = [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]]
    .map(([vx, vy]) => localToPdf(vx, viewH - vy, meta)); // local px are top-left, y down
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Converts an engine result read in the view frame at `rotation` into the stored form: unrotated boxes plus `rotation`. */
export function unrotateOcrPage(page: OcrPage, rotation: OcrRotation, baseMeta: PageMetaPt): OcrPage {
  if (rotation === 0) return { ...page, rotation: 0 };
  const lines: OcrLine[] = page.lines.map((l) => ({
    ...l,
    box: unrotateBox(l.box, rotation, baseMeta),
    words: l.words.map((w): OcrWord => ({ ...w, box: unrotateBox(w.box, rotation, baseMeta) })),
  }));
  return { ...page, lines, rotation };
}

export interface TextFrame { origin: { x: number; y: number }; dir: { x: number; y: number }; up: { x: number; y: number }; length: number; thickness: number }

/**
 * Where the baseline-start corner of an unrotated-space box sits, which way the text runs and which way is up, for text that reads upright
 * at absolute viewport `rotation`. `length` is the box extent along the baseline, `thickness` across it.
 */
export function textFrame(box: OcrBox, rotation: OcrRotation = 0): TextFrame {
  const { x, y, width, height } = box;
  switch (rotation) {
    case 90: return { origin: { x: x + width, y }, dir: { x: 0, y: 1 }, up: { x: -1, y: 0 }, length: height, thickness: width };
    case 180: return { origin: { x: x + width, y: y + height }, dir: { x: -1, y: 0 }, up: { x: 0, y: -1 }, length: width, thickness: height };
    case 270: return { origin: { x, y: y + height }, dir: { x: 0, y: -1 }, up: { x: 1, y: 0 }, length: height, thickness: width };
    default: return { origin: { x, y }, dir: { x: 1, y: 0 }, up: { x: 0, y: 1 }, length: width, thickness: height };
  }
}

/** Sum of word confidences over words that look like real words; robust to the noise upside-down text produces. */
export function ocrScore(page: OcrPage): number {
  let s = 0;
  for (const l of page.lines) for (const w of l.words) if (WORDLIKE.test(w.text)) s += w.confidence;
  return s;
}

const scoringWords = (page: OcrPage) => page.lines.reduce((n, l) => n + l.words.filter((w) => WORDLIKE.test(w.text)).length, 0);

export interface OrientedRaster { canvas: HTMLCanvasElement; meta: PageMetaPt; baseMeta: PageMetaPt }
export interface RecognizeOrientedOpts {
  rasterize(rotation: OcrRotation, maxEdge: number): Promise<OrientedRaster>;
  engine: OcrEngine;
  hint: OcrRotation;
  maxEdge: number;
  signal?: AbortSignal;
  budgetMs?: number;
  now?: () => number;
}

/** Reads a page at the hinted rotation; when that looks wrong, probes all four orientations and re-reads at the best one. */
export async function recognizeOriented(o: RecognizeOrientedOpts): Promise<{ page: OcrPage; detected: boolean }> {
  const { engine, hint, signal } = o;
  const budget = o.budgetMs ?? ORIENT_BUDGET_MS;
  const now = o.now ?? (() => performance.now());
  const t0 = now();
  const check = () => { if (signal?.aborted) throw new Error("cancelled"); };
  const pass = async (rotation: OcrRotation, maxEdge: number): Promise<OcrPage> => {
    const r = await o.rasterize(rotation, maxEdge);
    check();
    return unrotateOcrPage(await engine.recognize(r.canvas, r.meta, signal), rotation, r.baseMeta);
  };
  const first = await pass(hint, o.maxEdge);
  const firstMs = now() - t0;
  if (first.confidence >= STRONG_CONFIDENCE && scoringWords(first) >= MIN_WORDS) return { page: first, detected: false };
  if (firstMs > FIRST_PASS_SLOW_MS) return { page: first, detected: false };
  try {
    check();
    const scores = new Map<OcrRotation, number>();
    for (const rotation of ROTATIONS) {
      if (now() - t0 >= budget) return { page: first, detected: false };
      scores.set(rotation, ocrScore(await pass(rotation, PROBE_MAX_EDGE)));
      check();
    }
    let best = hint;
    for (const rotation of ROTATIONS) if (scores.get(rotation)! > scores.get(best)!) best = rotation;
    const bestScore = scores.get(best)!;
    if (best === hint || bestScore < Math.max(MIN_SWITCH_SCORE, SWITCH_RATIO * scores.get(hint)!)) return { page: first, detected: false };
    const elapsed = now() - t0;
    if (elapsed >= budget || elapsed + firstMs >= budget) return { page: first, detected: false };
    const second = await pass(best, o.maxEdge);
    return ocrScore(second) > ocrScore(first) ? { page: second, detected: true } : { page: first, detected: false };
  } catch {
    if (signal?.aborted) throw new Error("cancelled");
    return { page: first, detected: false };
  }
}
