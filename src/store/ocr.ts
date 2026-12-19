// src/store/ocr.ts
import { create } from "zustand";
import { useDocumentStore } from "./document";
import { useAiStore } from "./ai";
import type { SourceFile, SourceId } from "../pdf/types";
import { extractPageText, invalidatePageText } from "../pdf/text";
import { createOcrQueue, type OcrJobState } from "../ocr/queue";
import { ocrStore as defaultOcrStore, type OcrStore } from "../ocr/store";
import { getTesseractEngine } from "../ocr/tesseractEngine";
import { createClaudeEngine } from "../ocr/claudeEngine";
import { rasterizePage, CLAUDE_MAX_EDGE, TESSERACT_MAX_EDGE } from "../ocr/raster";
import { recognizeOriented, unrotateOcrPage, type OcrRotation } from "../ocr/orient";
import { getPage } from "../pdf/render";
import type { Rotation } from "../pdf/types";
import type { OcrEngine, OcrEngineName } from "../ocr/types";

export const AUTO_KEY = "pdfstudio.ocr.auto";
export const pageKey = (sourceId: string, pageIndex: number) => `${sourceId}:${pageIndex}`;
export type OcrPageState = { state: OcrJobState; engine?: OcrEngineName; error?: string; rotation?: number };
export interface TurnOffer { entryIds: string[] }

/** Pushes the quota reported by a successful Deep OCR call into the AI store. */
export function applyQuota(r: { remaining: { requests: number; tokens: number } | null; resetAt?: number; unlimited?: boolean }): void {
  if (!r.remaining) { useAiStore.setState({ remaining: null, unlimited: true }); return; } // owner session: no quota
  const resetAt = r.resetAt ?? 0;
  useAiStore.setState({ remaining: { ...r.remaining, resetAt }, ...(r.remaining.requests <= 0 ? { limitedUntil: resetAt } : {}) });
}

export interface OcrDeps {
  rasterize: typeof rasterizePage;
  /** The PDF's own /Rotate for a source page. */
  pageRotate: (source: SourceFile, pageIndex: number) => Promise<number>;
  tesseract: () => OcrEngine & { load(): Promise<void>; status: string };
  claude: () => OcrEngine;
  store: OcrStore;
  hasText: (source: SourceFile, page: number) => Promise<boolean>;
}
const deps: OcrDeps = {
  rasterize: rasterizePage,
  pageRotate: async (source, pageIndex) => (await getPage(source, pageIndex)).rotate,
  tesseract: getTesseractEngine,
  claude: () => createClaudeEngine(() => useAiStore.getState().client, { onQuota: applyQuota }),
  store: defaultOcrStore,
  // "Has native text": OCR-backed text does not count, so cached scans still get a badge and can be Deep OCR'd.
  hasText: async (source, page) => { const t = await extractPageText(source, page); return !t.ocr && t.text.trim().length > 0; },
};
export function configureOcrDeps(partial: Partial<OcrDeps>): void { Object.assign(deps, partial); }

export interface OcrState {
  enabled: boolean;
  engineStatus: "idle" | "loading" | "ready" | "unavailable";
  engineError: string | null;
  pages: Record<string, OcrPageState>;
  deepOcrAcknowledged: boolean;
  lastWriteFailed: boolean;
  toast: string | null;
  turnOffer: TurnOffer | null;
  setEnabled(on: boolean): void;
  acknowledgeDeepOcr(): void;
  scanSource(sourceId: SourceId): Promise<void>;
  deepOcr(pageEntryIds: string[] | "all-scanned", opts?: { allowText?: boolean }): Promise<void>;
  pagesWithText(pageEntryIds: string[]): Promise<string[]>;
  retryPage(sourceId: SourceId, pageIndex: number): void;
  retryEngine(): Promise<void>;
  cancelAll(): void;
  cancelRecognition(): void;
  clearToast(): void;
  acceptTurnOffer(): void;
  dismissTurnOffer(): void;
  clearAll(): Promise<void>;
  scannedPageEntries(): string[];
  progress(): { done: number; total: number } | null;
  textStatus(): "recognizing" | "none" | "ok";
}

const readEnabled = () => { try { return localStorage.getItem(AUTO_KEY) !== "0"; } catch { return true; } };
const scanning = new Map<string, Promise<void>>(); // single-flight per source: auto-scan on open + explicit calls share one pass
const deepPrev = new Map<string, OcrPageState>(); // Tesseract result kept while Deep OCR is in flight, restored if it fails
const dismissedTurns = new Set<string>(); // pageKeys whose "turn upright" offer was dismissed this session
const pageRotates = new Map<string, number>(); // pageKey -> the PDF's own /Rotate, filled lazily for the turn offer
const pageRotateLoading = new Set<string>();
const claudePending = new Set<string>(); // pageKeys with a Deep OCR job queued or running
const scanned = new Set<string>(); // pageKeys known to have no pdf.js text
const textPages = new Set<string>(); // pageKeys with real pdf.js text that were sent to Deep OCR (typed form + handwriting)
/** True for a page with real text that went through Deep OCR; its transcription is for search/AI only and is not added to exports. */
export const isTextPage = (key: string): boolean => textPages.has(key);
let cancelEpoch = 0; // bumped on cancel so an in-flight scan stops enqueuing the rest of its pages
const errorCopy = (code: string, cause?: unknown): string => {
  const resetAt = (cause as { resetAt?: unknown } | null | undefined)?.resetAt;
  const m = useAiStore.getState().errorMessage(code, resetAt === undefined ? undefined : { resetAt });
  return code === "Page image too large" ? code : m;
};
// Errors that will hit every remaining page too, so the rest of the Deep OCR batch is dropped.
const BATCH_FATAL = new Set(["daily_limit", "monthly_limit", "account_required", "pro_required", "too_fast", "verification_failed", "signin_required", "network"]);

/** Cancels all Deep OCR jobs; their pages return to the Tesseract text if any, else fail with `code`. */
function failClaudeJobs(code: string) {
  queue.cancelLane("claude");
  const keys = [...claudePending];
  claudePending.clear();
  if (!keys.length) return;
  useOcrStore.setState((s) => {
    const pages = { ...s.pages };
    for (const k of keys) {
      const prev = deepPrev.get(k);
      deepPrev.delete(k);
      pages[k] = prev ?? { state: "failed", engine: "claude", error: code };
    }
    return { pages };
  });
}
function failTesseractPages() {
  useOcrStore.setState((s) => {
    const pages = { ...s.pages };
    for (const [k, st] of Object.entries(s.pages)) if ((st.state === "queued" || st.state === "running") && st.engine === "tesseract") pages[k] = { state: "failed", engine: "tesseract", error: "cancelled" };
    return { pages };
  });
}

const norm = (deg: number): OcrRotation => ((((deg % 360) + 360) % 360) as OcrRotation);

const queue = createOcrQueue(async (job, signal) => {
  const source = useDocumentStore.getState().sources.get(job.sourceId);
  if (!source) throw new Error("cancelled");
  const engine = job.engine === "tesseract" ? deps.tesseract() : deps.claude();
  // Rotation at which the page currently shows in the viewer: the best first guess for how its text is oriented.
  const entry = useDocumentStore.getState().pages.find((p) => p.sourceId === job.sourceId && p.sourcePageIndex === job.pageIndex);
  const pageRotate = await deps.pageRotate(source, job.pageIndex);
  const hint = norm(pageRotate + (entry?.rotation ?? 0));
  if (signal.aborted) throw new Error("cancelled");
  if (job.engine === "tesseract") {
    const { page } = await recognizeOriented({
      rasterize: (rotation, maxEdge) => deps.rasterize(source, job.pageIndex, maxEdge, rotation),
      engine, hint, maxEdge: TESSERACT_MAX_EDGE, signal,
    });
    return page;
  }
  // Deep OCR is one pass with no probing: reuse the orientation already found for this page, else the hint.
  const stored = source.hash ? await deps.store.get(source.hash, job.pageIndex) : undefined;
  const rotation = stored?.rotation ?? hint;
  const { canvas, meta, baseMeta } = await deps.rasterize(source, job.pageIndex, CLAUDE_MAX_EDGE, rotation);
  if (signal.aborted) throw new Error("cancelled");
  return unrotateOcrPage(await engine.recognize(canvas, meta, signal), rotation, baseMeta);
}, {
  onState(job, state, extra) {
    const { setState, getState } = useOcrStore;
    const k = pageKey(job.sourceId, job.pageIndex);
    const source = useDocumentStore.getState().sources.get(job.sourceId);
    if (!source) return;
    if (state === "done" && extra?.page) {
      // A late Tesseract result must never replace a Deep OCR result already on the page.
      if (job.engine === "tesseract" && getState().pages[k]?.engine === "claude" && getState().pages[k]?.state === "done") return;
      void (async () => {
        if (source.hash) {
          await deps.store.put(source.hash, job.pageIndex, extra.page!);
          if (deps.store.lastWriteFailed && !getState().lastWriteFailed) setState({ lastWriteFailed: true, toast: "OCR text could not be saved; it will be recognized again next time." });
        }
        if (!useDocumentStore.getState().sources.has(job.sourceId)) return; // closed while saving
        invalidatePageText(job.sourceId, job.pageIndex);
        const doneState: OcrPageState = { state: "done", engine: job.engine, ...(extra.page!.rotation !== undefined ? { rotation: extra.page!.rotation } : {}) };
        // A Tesseract result landing while Deep OCR is pending becomes the state to restore if Deep OCR fails.
        if (job.engine === "tesseract" && claudePending.has(k)) deepPrev.set(k, doneState); else deepPrev.delete(k);
        if (job.engine === "claude") claudePending.delete(k);
        setState((s) => ({ pages: { ...s.pages, [k]: doneState } }));
      })();
      return;
    }
    if (job.engine === "claude") {
      if (state === "queued") { claudePending.add(k); const cur = getState().pages[k]; if (cur?.state === "done") deepPrev.set(k, cur); }
      else if (state === "failed" || state === "empty") {
        // Keep the Tesseract text if any; report the reason once.
        const prev = deepPrev.get(k);
        deepPrev.delete(k);
        claudePending.delete(k);
        setState((s) => ({
          ...(state === "failed" ? { toast: errorCopy(extra?.error ?? "upstream", extra?.cause) } : {}),
          pages: { ...s.pages, [k]: prev ?? { state, engine: "claude", ...(extra?.error ? { error: extra.error } : {}) } },
        }));
        if (state === "failed" && extra?.error && BATCH_FATAL.has(extra.error)) failClaudeJobs(extra.error);
        return;
      }
    }
    if (state === "failed" && extra?.error && /cdn|load|worker|wasm|fetch/i.test(extra.error) && deps.tesseract().status === "unavailable") {
      setState({ engineStatus: "unavailable", engineError: extra.error });
    }
    setState((s) => ({ pages: { ...s.pages, [k]: { state, engine: job.engine, ...(extra?.error ? { error: extra.error } : {}) } } }));
  },
});

async function enqueueTesseract(sourceId: string, pageIndex: number) {
  const epoch = cancelEpoch;
  useOcrStore.setState({ engineStatus: deps.tesseract().status === "unavailable" ? "unavailable" : "loading" });
  const open = () => useDocumentStore.getState().sources.has(sourceId);
  try { await deps.tesseract().load(); useOcrStore.setState({ engineStatus: "ready", engineError: null }); }
  catch (err) {
    if (!open()) return;
    const message = err instanceof Error ? err.message : String(err);
    // Mark the page failed so retryEngine() can find and re-queue it once the engine loads.
    useOcrStore.setState((s) => ({ engineStatus: "unavailable", engineError: message, pages: { ...s.pages, [pageKey(sourceId, pageIndex)]: { state: "failed", engine: "tesseract", error: message } } }));
    return;
  }
  if (!open() || epoch !== cancelEpoch) return;
  queue.enqueue({ sourceId, pageIndex, engine: "tesseract" });
}

async function scanSourceOnce(sourceId: string): Promise<void> {
  const source = useDocumentStore.getState().sources.get(sourceId);
  if (!source) return;
  const epoch = cancelEpoch;
  for (let p = 0; p < source.pageCount; p++) {
    const open = () => useDocumentStore.getState().sources.has(sourceId);
    const hasText = await deps.hasText(source, p);
    if (!open() || epoch !== cancelEpoch) return;
    if (hasText) {
      // A typed page only carries OCR if it was sent to Deep OCR (form + handwriting): restore that after a reload.
      const tk = pageKey(sourceId, p);
      if (!source.hash || useOcrStore.getState().pages[tk]) continue;
      const cached = await deps.store.get(source.hash, p);
      if (!open()) return;
      if (cached?.engine === "claude") {
        textPages.add(tk);
        useOcrStore.setState((s) => ({ pages: { ...s.pages, [tk]: { state: "done", engine: "claude", ...(cached.rotation !== undefined ? { rotation: cached.rotation } : {}) } } }));
      }
      continue;
    }
    const k = pageKey(sourceId, p);
    scanned.add(k);
    if (useOcrStore.getState().pages[k]) continue; // already queued/finished: a repeat scan must not redo it
    const found = source.hash ? await deps.store.get(source.hash, p) : undefined;
    if (!open()) { scanned.delete(k); return; }
    // A Tesseract record from before orientation handling has no rotation: it may be garbage from a sideways scan, so read it again. Deep OCR records cost quota and are kept. With auto OCR off nothing would re-read it, so the old text stays.
    const cached = found && found.engine === "tesseract" && found.rotation === undefined && useOcrStore.getState().enabled ? undefined : found;
    if (cached) { invalidatePageText(sourceId, p); useOcrStore.setState((s) => ({ pages: { ...s.pages, [k]: { state: "done", engine: cached.engine, ...(cached.rotation !== undefined ? { rotation: cached.rotation } : {}) } } })); continue; }
    if (!useOcrStore.getState().enabled) continue;
    await enqueueTesseract(sourceId, p);
  }
}

/**
 * Recomputes which document pages should be offered a turn: those whose OCR text reads upright at a rotation other than the one they show at.
 * Derived from OCR state, the document's pages and the PDFs' own /Rotate (loaded lazily), so manual rotation, removal and undo all keep it current.
 */
function refreshTurnOffer(): void {
  const doc = useDocumentStore.getState();
  const ocrPages = useOcrStore.getState().pages;
  const ids: string[] = [];
  for (const e of doc.pages) {
    const k = pageKey(e.sourceId, e.sourcePageIndex);
    const st = ocrPages[k];
    // A page the user has already turned by hand is left alone: they chose that view.
    if (e.rotation !== 0 || st?.state !== "done" || st.rotation === undefined || textPages.has(k) || dismissedTurns.has(k)) continue;
    const own = pageRotates.get(k);
    if (own === undefined) {
      const source = doc.sources.get(e.sourceId);
      if (source && !pageRotateLoading.has(k)) {
        pageRotateLoading.add(k);
        deps.pageRotate(source, e.sourcePageIndex).then((r) => { pageRotates.set(k, r); }, () => { /* unreadable page: no offer */ }).finally(() => { pageRotateLoading.delete(k); refreshTurnOffer(); });
      }
      continue;
    }
    if ((own + e.rotation) % 360 !== st.rotation) ids.push(e.id);
  }
  const cur = useOcrStore.getState().turnOffer?.entryIds ?? [];
  if (ids.length === cur.length && ids.every((id, i) => id === cur[i])) return;
  useOcrStore.setState({ turnOffer: ids.length ? { entryIds: ids } : null });
}

export const useOcrStore = create<OcrState>((set, get) => ({
  enabled: readEnabled(),
  engineStatus: "idle", engineError: null, pages: {}, deepOcrAcknowledged: false, lastWriteFailed: false, toast: null, turnOffer: null,

  setEnabled(on) { try { localStorage.setItem(AUTO_KEY, on ? "1" : "0"); } catch { /* ignore */ } set({ enabled: on }); },
  acknowledgeDeepOcr() { set({ deepOcrAcknowledged: true }); },
  clearToast() { set({ toast: null }); },
  acceptTurnOffer() {
    const offer = get().turnOffer;
    if (!offer) return;
    const doc = useDocumentStore.getState();
    const map: Record<string, Rotation> = {};
    for (const id of offer.entryIds) {
      const e = doc.pages.find((p) => p.id === id);
      const k = e && pageKey(e.sourceId, e.sourcePageIndex);
      const target = k && get().pages[k]?.rotation, own = k && pageRotates.get(k);
      if (e && typeof target === "number" && typeof own === "number") map[id] = norm(target - own) as Rotation;
    }
    doc.setRotations(map); // one undo step; the document subscription then clears the offer
    refreshTurnOffer();
  },
  dismissTurnOffer() {
    const doc = useDocumentStore.getState();
    for (const id of get().turnOffer?.entryIds ?? []) {
      const e = doc.pages.find((p) => p.id === id);
      if (e) dismissedTurns.add(pageKey(e.sourceId, e.sourcePageIndex));
    }
    refreshTurnOffer();
  },

  scanSource(sourceId) {
    const existing = scanning.get(sourceId);
    if (existing) return existing;
    const run: Promise<void> = scanSourceOnce(sourceId).finally(() => { if (scanning.get(sourceId) === run) scanning.delete(sourceId); });
    scanning.set(sourceId, run);
    return run;
  },
  retryPage(sourceId, pageIndex) { void enqueueTesseract(sourceId, pageIndex); },
  async retryEngine() {
    set({ engineStatus: "idle", engineError: null });
    const { sources } = useDocumentStore.getState();
    for (const [id] of sources) {
      for (const [k, st] of Object.entries(get().pages)) {
        if (!k.startsWith(`${id}:`) || st.state !== "failed" || st.engine !== "tesseract") continue;
        await enqueueTesseract(id, Number(k.slice(id.length + 1)));
        if (get().engineStatus === "unavailable") return;
      }
    }
  },
  async pagesWithText(ids) {
    const doc = useDocumentStore.getState();
    const out: string[] = [];
    for (const id of ids) {
      const entry = doc.pages.find((p) => p.id === id);
      const source = entry && doc.sources.get(entry.sourceId);
      if (!entry || !source) continue;
      try { if (await deps.hasText(source, entry.sourcePageIndex)) out.push(id); } catch { /* unreadable page: treat as no text */ }
    }
    return out;
  },
  async deepOcr(target, opts) {
    const doc = useDocumentStore.getState();
    const ids = target === "all-scanned" ? get().scannedPageEntries() : target;
    const send: { sourceId: string; pageIndex: number }[] = [];
    const sent: number[] = [], done: number[] = [], skipped: number[] = [];
    for (const id of ids) {
      const index = doc.pages.findIndex((p) => p.id === id);
      const entry = doc.pages[index];
      if (!entry) continue;
      const k = pageKey(entry.sourceId, entry.sourcePageIndex);
      const cur = get().pages[k];
      if (cur?.state === "done" && cur.engine === "claude") { done.push(index + 1); continue; }
      if (target !== "all-scanned" && !scanned.has(k)) {
        // Not scanned yet: decide from the page itself. Pages with real text are sent only when the user allowed it.
        const source = doc.sources.get(entry.sourceId);
        if (!source) continue;
        if (await deps.hasText(source, entry.sourcePageIndex)) {
          if (!opts?.allowText) { skipped.push(index + 1); continue; }
          if (!useDocumentStore.getState().sources.has(entry.sourceId)) continue;
          textPages.add(k);
        } else {
          if (!useDocumentStore.getState().sources.has(entry.sourceId)) continue;
          scanned.add(k);
        }
      }
      send.push({ sourceId: entry.sourceId, pageIndex: entry.sourcePageIndex });
      sent.push(index + 1);
    }
    // One message per action, set before the jobs start so a job's error toast replaces it rather than the reverse.
    const list = (nums: number[]) => `${nums.length === 1 ? "page" : "pages"} ${nums.join(", ")}`;
    const parts: string[] = [];
    if (sent.length) parts.push(sent.length === 1 ? `Deep OCR started on page ${sent[0]}.` : `Deep OCR started on ${sent.length} pages.`);
    if (done.length) parts.push(done.length === 1 ? `Page ${done[0]} already has Deep OCR.` : `Pages ${done.join(", ")} already have Deep OCR.`);
    if (skipped.length) parts.push(`Skipped ${list(skipped)}: ${skipped.length === 1 ? "it already has" : "they already have"} typed text.`);
    set({ toast: parts.length ? parts.join(" ") : "No page to read." });
    for (const j of send) queue.enqueue({ ...j, engine: "claude" });
  },
  cancelAll() {
    cancelEpoch++;
    queue.cancelAll();
    failClaudeJobs("cancelled");
    failTesseractPages();
  },
  cancelRecognition() {
    cancelEpoch++;
    queue.cancelLane("tesseract");
    failTesseractPages();
  },
  async clearAll() {
    queue.cancelAll();
    await deps.store.clear();
    for (const k of scanned) { const i = k.lastIndexOf(":"); invalidatePageText(k.slice(0, i), Number(k.slice(i + 1))); }
    scanned.clear(); textPages.clear(); deepPrev.clear(); claudePending.clear(); scanning.clear(); dismissedTurns.clear();
    set({ pages: {}, toast: null, lastWriteFailed: false, turnOffer: null });
    // Open sources are re-scanned so badges and Deep OCR targets come back (and pages re-OCR if enabled).
    await Promise.all([...useDocumentStore.getState().sources.keys()].map((id) => get().scanSource(id)));
  },

  scannedPageEntries() {
    const doc = useDocumentStore.getState();
    return doc.pages.filter((p) => scanned.has(pageKey(p.sourceId, p.sourcePageIndex))).map((p) => p.id);
  },
  progress() {
    const doc = useDocumentStore.getState();
    let total = 0, done = 0;
    for (const [k, st] of Object.entries(get().pages)) {
      const sid = k.slice(0, k.lastIndexOf(":"));
      if (!doc.sources.has(sid) || st.engine !== "tesseract") continue;
      if (st.state === "queued" || st.state === "running") total++;
      else { total++; done++; }
    }
    return total > done ? { done, total } : null;
  },
  textStatus() {
    const doc = useDocumentStore.getState();
    let any = false, pending = false, ok = false;
    for (const p of doc.pages) {
      const st = get().pages[pageKey(p.sourceId, p.sourcePageIndex)];
      if (!st) continue;
      any = true;
      if (st.state === "queued" || st.state === "running") pending = true;
      if (st.state === "done") ok = true;
    }
    if (pending) return "recognizing";
    return any && !ok ? "none" : "ok";
  },
}));

useDocumentStore.subscribe((s, prev) => {
  if (s.sources === prev.sources) return;
  for (const id of prev.sources.keys()) {
    if (s.sources.has(id)) continue;
    queue.cancelSource(id);
    useOcrStore.setState((st) => { const pages = { ...st.pages }; for (const k of Object.keys(pages)) if (k.startsWith(`${id}:`)) delete pages[k]; return { pages }; });
    for (const k of [...scanned]) if (k.startsWith(`${id}:`)) scanned.delete(k);
    for (const k of [...textPages]) if (k.startsWith(`${id}:`)) textPages.delete(k);
    for (const k of [...deepPrev.keys()]) if (k.startsWith(`${id}:`)) deepPrev.delete(k);
    for (const k of [...claudePending]) if (k.startsWith(`${id}:`)) claudePending.delete(k);
    for (const set_ of [dismissedTurns, pageRotateLoading]) for (const k of [...set_]) if (k.startsWith(`${id}:`)) set_.delete(k);
    for (const k of [...pageRotates.keys()]) if (k.startsWith(`${id}:`)) pageRotates.delete(k);
  }
  for (const id of s.sources.keys()) if (!prev.sources.has(id)) useOcrStore.getState().scanSource(id).catch((err) => console.warn("OCR scan failed", err));
});

useOcrStore.subscribe((s, prev) => { if (s.pages !== prev.pages) refreshTurnOffer(); });
useDocumentStore.subscribe((s, prev) => { if (s.pages !== prev.pages || s.sources !== prev.sources) refreshTurnOffer(); });

const syncAiStatus = () => useAiStore.setState({ ocrTextStatus: useOcrStore.getState().textStatus() });
useOcrStore.subscribe((s, prev) => { if (s.pages !== prev.pages) syncAiStatus(); });
useDocumentStore.subscribe((s, prev) => { if (s.pages !== prev.pages) syncAiStatus(); });
