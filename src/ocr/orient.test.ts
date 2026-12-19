import { describe, it, expect, beforeAll } from "vitest";
import { PDFDocument } from "pdf-lib";
import { openPdf } from "../test/pdfjs";
import { ocrScore, recognizeOriented, textFrame, unrotateOcrPage, MIN_SWITCH_SCORE, PROBE_MAX_EDGE, FIRST_PASS_SLOW_MS, ORIENT_BUDGET_MS, type OcrRotation, type OrientedRaster } from "./orient";
import type { OcrBox, OcrEngine, OcrPage, OcrWord } from "./types";

const W = 200, H = 300; // non-square on purpose: 90/270 swap the axes, 180 hides sign flips
const base = { widthPt: W, heightPt: H };
const ROTS: OcrRotation[] = [0, 90, 180, 270];
let page: Awaited<ReturnType<Awaited<ReturnType<typeof openPdf>>["getPage"]>>;
beforeAll(async () => {
  const doc = await PDFDocument.create();
  doc.addPage([W, H]);
  page = await (await openPdf(await doc.save())).getPage(1);
});
const viewport = (rotation: number) => page.getViewport({ scale: 1, rotation });
const viewSize = (r: number) => (r === 90 || r === 270 ? { w: H, h: W } : { w: W, h: H });
/** pdf.js view frame (top-left, y down) -> bottom-left origin, as the engines return boxes. */
const toView = (p: { x: number; y: number }, r: number) => { const [x, y] = viewport(r).convertToViewportPoint(p.x, p.y); return { x, y: viewSize(r).h - y }; };
const viewBoxOf = (b: OcrBox, r: number): OcrBox => {
  const pts = [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]].map(([x, y]) => toView({ x, y }, r));
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
};
const closeBox = (a: OcrBox, b: OcrBox) => { for (const k of ["x", "y", "width", "height"] as const) expect(a[k]).toBeCloseTo(b[k], 6); };
const unrotated: OcrBox = { x: 20, y: 50, width: 60, height: 30 };

describe("textFrame", () => {
  it.each(ROTS)("rotation %i agrees with the pdf.js viewport: origin is the view box's bottom-left, dir runs right, up runs up", (r) => {
    const f = textFrame(unrotated, r);
    const v = viewBoxOf(unrotated, r);
    const o = toView(f.origin, r);
    expect(o.x).toBeCloseTo(v.x, 6); expect(o.y).toBeCloseTo(v.y, 6);
    const end = toView({ x: f.origin.x + f.dir.x * f.length, y: f.origin.y + f.dir.y * f.length }, r);
    expect(end.x).toBeCloseTo(v.x + v.width, 6); expect(end.y).toBeCloseTo(v.y, 6);
    const top = toView({ x: f.origin.x + f.up.x * f.thickness, y: f.origin.y + f.up.y * f.thickness }, r);
    expect(top.x).toBeCloseTo(v.x, 6); expect(top.y).toBeCloseTo(v.y + v.height, 6);
    expect(f.length).toBeCloseTo(v.width, 6); expect(f.thickness).toBeCloseTo(v.height, 6);
  });
  it("matches the documented table at 0 and 180", () => {
    expect(textFrame(unrotated, 0)).toEqual({ origin: { x: 20, y: 50 }, dir: { x: 1, y: 0 }, up: { x: 0, y: 1 }, length: 60, thickness: 30 });
    expect(textFrame(unrotated, 180)).toEqual({ origin: { x: 80, y: 80 }, dir: { x: -1, y: 0 }, up: { x: 0, y: -1 }, length: 60, thickness: 30 });
  });
});

describe("unrotateOcrPage", () => {
  const word = (text: string, box: OcrBox): OcrWord => ({ text, box, confidence: 0.9 });
  it.each(ROTS)("maps view-frame boxes at rotation %i back to unrotated space and records the rotation", (r) => {
    const w2: OcrBox = { x: 100, y: 200, width: 40, height: 12 };
    const page: OcrPage = { engine: "tesseract", confidence: 0.9, at: 1, lines: [{ text: "ab cd", box: viewBoxOf({ x: 20, y: 50, width: 150, height: 162 }, r), words: [word("ab", viewBoxOf(unrotated, r)), word("cd", viewBoxOf(w2, r))] }] };
    const out = unrotateOcrPage(page, r, base);
    expect(out.rotation).toBe(r);
    closeBox(out.lines[0].words[0].box, unrotated);
    closeBox(out.lines[0].words[1].box, w2);
    closeBox(out.lines[0].box, { x: 20, y: 50, width: 150, height: 162 });
  });
});

describe("ocrScore", () => {
  it("sums confidence over word-like words only", () => {
    const w = (text: string, confidence: number): OcrWord => ({ text, confidence, box: unrotated });
    const page: OcrPage = { engine: "tesseract", confidence: 1, at: 1, lines: [{ text: "", box: unrotated, words: [w("hello", 0.9), w("|", 0.9), w("a", 0.9), w("b2", 0.5)] }] };
    expect(ocrScore(page)).toBeCloseTo(1.4);
  });
});

describe("recognizeOriented", () => {
  const words = (n: number, conf: number) => Array.from({ length: n }, (_, i): OcrWord => ({ text: `word${i}`, confidence: conf, box: { x: 10 * i, y: 10, width: 8, height: 8 } }));
  const mk = (n: number, conf: number, pageConf = conf): OcrPage => ({ engine: "tesseract", confidence: pageConf, at: 1, lines: n ? [{ text: "x", box: { x: 0, y: 10, width: 100, height: 8 }, words: words(n, conf) }] : [] });
  type Seen = { rotation: OcrRotation; maxEdge: number };
  function setup(results: (s: Seen) => OcrPage | Error) {
    const calls: Seen[] = [];
    const rasterize = async (rotation: OcrRotation, maxEdge: number): Promise<OrientedRaster> => {
      const v = viewSize(rotation);
      return { canvas: { rotation, maxEdge } as unknown as HTMLCanvasElement, meta: { widthPt: v.w, heightPt: v.h }, baseMeta: base };
    };
    const engine: OcrEngine = { recognize: async (canvas) => { const s = canvas as unknown as Seen; calls.push(s); const r = results(s); if (r instanceof Error) throw r; return r; } };
    return { calls, rasterize, engine };
  }

  it("a strong first pass costs one engine call", async () => {
    const t = setup(() => mk(6, 0.9));
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500 });
    expect(t.calls).toEqual([{ rotation: 0, maxEdge: 2500 }]);
    expect(r.page.rotation).toBe(0);
    expect(r.detected).toBe(false);
  });
  it("a weak first pass with a clearly better 180 switches to 180", async () => {
    const t = setup((s) => (s.rotation === 180 ? mk(8, 0.9) : mk(2, 0.3, 0.2)));
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500 });
    expect(t.calls.filter((c) => c.maxEdge === PROBE_MAX_EDGE).map((c) => c.rotation)).toEqual([0, 90, 180, 270]);
    expect(t.calls.at(-1)).toEqual({ rotation: 180, maxEdge: 2500 });
    expect(r.page.rotation).toBe(180);
    expect(r.detected).toBe(true);
  });
  it("keeps the first pass when nothing reads well anywhere", async () => {
    const t = setup(() => mk(2, 0.3, 0.2));
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 90, maxEdge: 2500 });
    expect(r.page.rotation).toBe(90);
    expect(r.detected).toBe(false);
    expect(t.calls.length).toBe(5); // first pass + four probes, no re-read
    expect(MIN_SWITCH_SCORE).toBeGreaterThan(0.6 * 2);
  });
  it("keeps the first pass when the full re-read at the best rotation does not beat it", async () => {
    const t = setup((s) => (s.maxEdge === PROBE_MAX_EDGE ? (s.rotation === 270 ? mk(8, 0.9) : mk(1, 0.2, 0.2)) : s.rotation === 270 ? mk(1, 0.1, 0.1) : mk(3, 0.5, 0.5)));
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500 });
    expect(r.page.rotation).toBe(0);
    expect(r.detected).toBe(false);
  });
  it("returns the first pass when a probe throws", async () => {
    const t = setup((s) => (s.maxEdge === PROBE_MAX_EDGE ? new Error("boom") : mk(2, 0.3, 0.2)));
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500 });
    expect(r.page.rotation).toBe(0);
    expect(r.detected).toBe(false);
  });
  it("maps a switched result back to unrotated space", async () => {
    const t = setup((s) => (s.rotation === 90 ? { ...mk(8, 0.9), lines: [{ text: "x", box: viewBoxOf(unrotated, 90), words: [{ text: "word", confidence: 0.9, box: viewBoxOf(unrotated, 90) }, ...words(7, 0.9)] }] } : mk(1, 0.2, 0.2)));
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500 });
    expect(r.page.rotation).toBe(90);
    closeBox(r.page.lines[0].words[0].box, unrotated);
  });
  it("a slow first pass skips probing", async () => {
    let clock = 0;
    const t = setup(() => { clock += FIRST_PASS_SLOW_MS + 1; return mk(2, 0.3, 0.2); });
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500, now: () => clock });
    expect(t.calls.length).toBe(1);
    expect(r.page.rotation).toBe(0);
  });
  it("stops probing when the budget runs out and returns the first pass", async () => {
    let clock = 0;
    const t = setup((s) => { clock += 5000; return s.rotation === 180 ? mk(8, 0.9) : mk(2, 0.3, 0.2); });
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500, now: () => clock, budgetMs: 12_000 });
    expect(t.calls.length).toBe(3); // first pass (5s) + two probes (15s) hit the 12s budget before the third probe
    expect(r.page.rotation).toBe(0);
    expect(r.detected).toBe(false);
    expect(ORIENT_BUDGET_MS).toBeGreaterThan(FIRST_PASS_SLOW_MS);
  });
  it("skips the second full pass when it would not fit in the budget", async () => {
    let clock = 0;
    const t = setup((s) => { clock += s.maxEdge === PROBE_MAX_EDGE ? 1000 : 10_000; return s.rotation === 180 ? mk(8, 0.9) : mk(2, 0.3, 0.2); });
    // elapsed after first pass + 4 probes = 14s; another 10s full pass would reach 24s >= 20s budget
    const r = await recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500, now: () => clock, budgetMs: 20_000 });
    expect(t.calls.length).toBe(5);
    expect(r.page.rotation).toBe(0);
    expect(r.detected).toBe(false);
  });
  it("throws cancelled when aborted between passes, and when the abort lands during a probe", async () => {
    const ctl = new AbortController();
    const t = setup((s) => { if (s.maxEdge === PROBE_MAX_EDGE) ctl.abort(); return mk(2, 0.3, 0.2); });
    await expect(recognizeOriented({ rasterize: t.rasterize, engine: t.engine, hint: 0, maxEdge: 2500, signal: ctl.signal })).rejects.toThrow("cancelled");
    const pre = new AbortController(); pre.abort();
    const t2 = setup(() => mk(6, 0.9));
    await expect(recognizeOriented({ rasterize: t2.rasterize, engine: t2.engine, hint: 0, maxEdge: 2500, signal: pre.signal })).rejects.toThrow("cancelled");
  });
});
