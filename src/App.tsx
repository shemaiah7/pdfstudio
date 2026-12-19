import { useCallback, useEffect, useState } from "react";
import { useDocumentStore, describeOpenResult } from "./store/document";
import DropZone from "./components/DropZone";
import ThumbnailSidebar from "./components/ThumbnailSidebar";
import PageView from "./components/PageView";
import Toolbar from "./components/Toolbar";
import ToolPalette from "./components/ToolPalette";
import ErrorBanner from "./components/ErrorBanner";
import OcrToast from "./components/ocr/OcrToast";
import TurnOffer from "./components/ocr/TurnOffer";
import RightPanel from "./components/search/RightPanel";
import { printDocument } from "./store/print";
import { useToolsStore } from "./store/tools";
import { useAiStore } from "./store/ai";
import { captureSelection } from "./pdf/selection";
import { useAuth } from "@clerk/clerk-react";
import { clerkEnabled } from "./account/clerk";
import TermsDialog from "./components/account/TermsDialog";
import UpgradeSheet from "./components/account/UpgradeSheet";
import PaywallSheet from "./components/account/PaywallSheet";
import ActivatingNotice from "./components/account/ActivatingNotice";
import RolloutBanner from "./components/account/RolloutBanner";
import DefaultAppPrompt from "./components/DefaultAppPrompt";
import { subscribeDesktopFiles, batchFiles, openDesktopBatch } from "./desktop/bridge";
import { subscribeExtensionBridge, watchPendingOpen, clearOpenHash, openOriginal, canOpenOriginal, TIMEOUT_MESSAGE, EXTENSION_INSTALL_URL } from "./extension/bridge";
import { requireFeature } from "./components/account/useGate";
import { useAiClient } from "./components/ai/useAiClient";

/** Needs ClerkProvider, so App only renders it when a Clerk key is configured. */
function SignedInTerms() {
  const { isSignedIn } = useAuth();
  return <TermsDialog signedIn={!!isSignedIn} />;
}

async function toBytes(files: File[]) {
  return Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
}

interface LaunchQueue { setConsumer(cb: (params: { files: { getFile(): Promise<File> }[] }) => void | Promise<void>): void }

export default function App() {
  const hasSources = useDocumentStore((s) => s.sources.size > 0);
  const openFiles = useDocumentStore((s) => s.openFiles);
  const addFiles = useDocumentStore((s) => s.addFiles);
  const setError = useDocumentStore((s) => s.setError);
  const [scale, setScale] = useState(() => (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 700px)").matches ? 0.6 : 1.2));
  const [pagesOpen, setPagesOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  // File name while the browser extension is fetching a PDF for us; shown on the empty screen.
  const [opening, setOpening] = useState<string | null>(null);
  // Create the AI client on every screen (not just with a document open): the account plan and
  // the post-checkout "Activating Pro" poll both need it on the empty state.
  useAiClient();

  useEffect(() => {
    const isEditing = () => {
      const el = document.activeElement as HTMLElement | null;
      return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
    };
    const onKey = (e: KeyboardEvent) => {
      const st = useDocumentStore.getState();
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === "z" && !e.shiftKey) { e.preventDefault(); st.undo(); }
      else if (mod && (e.key === "y" || (e.key === "z" && e.shiftKey))) { e.preventDefault(); st.redo(); }
      else if (mod && e.key.toLowerCase() === "p") { e.preventDefault(); void printDocument(); }
      else if ((e.key === "Delete" || e.key === "Backspace") && st.selectedAnnotationId && !isEditing()) { e.preventDefault(); st.removeAnnotation(st.selectedAnnotationId); }
      else if ((e.key === "Delete" || e.key === "Backspace") && st.selection.size && !isEditing()) { e.preventDefault(); if (requireFeature("edit")) st.remove([...st.selection]); }
    };
    const onUnload = (e: BeforeUnloadEvent) => {
      if (useDocumentStore.getState().isDirty()) { e.preventDefault(); e.returnValue = ""; }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeunload", onUnload);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("beforeunload", onUnload); };
  }, []);

  useEffect(() => {
    if (!pagesOpen) return;
    const onEsc = (e: KeyboardEvent) => { if (e.key === "Escape") setPagesOpen(false); };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [pagesOpen]);

  useEffect(() => {
    const onSel = () => { const sel = captureSelection(); if (sel) useAiStore.getState().setSelection(sel); };
    document.addEventListener("selectionchange", onSel);
    const onMouseUp = (e: MouseEvent) => {
      const tools = useToolsStore.getState();
      if (tools.tool !== "highlight") return;
      const sel = captureSelection();
      const hitPage = e.target instanceof Element ? e.target.closest<HTMLElement>(".page") : null;
      if (sel && sel.boxes.length) {
        if (!hitPage || hitPage.dataset.pageEntry !== sel.pageEntryId) return;
        useDocumentStore.getState().addAnnotation({ kind: "highlight", pageEntryId: sel.pageEntryId, boxes: sel.boxes, color: tools.color });
        window.getSelection()?.removeAllRanges();
        return;
      }
      const page = hitPage;
      if (page && !page.querySelector(".textLayer span")) tools.setMessage("No selectable text on this page");
    };
    document.addEventListener("mouseup", onMouseUp);
    return () => { document.removeEventListener("selectionchange", onSel); document.removeEventListener("mouseup", onMouseUp); };
  }, []);

  const handleFiles = useCallback(async (files: File[], mode: "open" | "add" | "auto" = "auto") => {
    if (files.length === 0) return;
    const empty = useDocumentStore.getState().sources.size === 0;
    const useOpen = mode === "open" || (mode === "auto" && empty);
    const res = await (useOpen ? openFiles : addFiles)(await toBytes(files));
    const msgs = describeOpenResult(res);
    if (msgs.length) setError(msgs.join(" "));
  }, [openFiles, addFiles, setError]);

  // Installed app: PDFs opened from the OS arrive through the File Handling API (Chromium only).
  useEffect(() => {
    const lq = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
    if (!lq) return;
    lq.setConsumer(async (p) => {
      const files = await Promise.all(p.files.map((h) => h.getFile()));
      if (files.length) void handleFiles(files, "open");
    });
  }, [handleFiles]);

  // Desktop app: PDFs opened from Finder/Explorer arrive through the Electron preload bridge.
  useEffect(() => {
    const batch = batchFiles<File>((files) => {
      openDesktopBatch(files, useDocumentStore.getState().isDirty(), (m) => window.confirm(m), (f) => { void handleFiles(f, "open"); });
    }, 300);
    const off = subscribeDesktopFiles((files) => files.forEach(batch.add));
    return () => { off(); batch.flush(); };
  }, [handleFiles]);

  // Browser extension: PDFs it fetched (with the browser's login) arrive as window messages. The page itself never fetches the URL.
  useEffect(() => {
    const done = () => { setOpening(null); useToolsStore.getState().setMessage(null); };
    const install = EXTENSION_INSTALL_URL;
    const watch = watchPendingOpen(() => {
      done();
      setError(TIMEOUT_MESSAGE, install ? { label: "Get the extension", run: () => { window.open(install, "_blank", "noopener"); } } : undefined);
      clearOpenHash();
    });
    const off = subscribeExtensionBridge({
      onFetching(name) {
        watch.cancel();
        setOpening(name);
        useToolsStore.getState().setMessage(`Opening ${name}…`);
      },
      onFiles(files) {
        watch.cancel();
        done();
        openDesktopBatch(files, useDocumentStore.getState().isDirty(), (m) => window.confirm(m), (f) => { void handleFiles(f, "open"); });
        clearOpenHash();
      },
      onError(message, info) {
        watch.cancel();
        done();
        setError(message, canOpenOriginal(info.reason) && info.url ? { label: "Open it without SentinelPDF", run: () => openOriginal(info.url) } : undefined);
        clearOpenHash();
      },
    });
    return () => { off(); watch.cancel(); };
  }, [handleFiles, setError]);

  useEffect(() => {
    const on = (e: globalThis.DragEvent) => { e.preventDefault(); setDragging(true); };
    const off = () => setDragging(false);
    // Drops that miss the overlay would make the browser navigate to the file; handle them here.
    // The overlay's own onDrop stops propagation, so files are never handled twice.
    const onDrop = (e: globalThis.DragEvent) => {
      e.preventDefault();
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length) void handleFiles(files);
    };
    window.addEventListener("dragover", on);
    window.addEventListener("dragleave", off);
    window.addEventListener("drop", onDrop);
    return () => { window.removeEventListener("dragover", on); window.removeEventListener("dragleave", off); window.removeEventListener("drop", onDrop); };
  }, [handleFiles]);

  const empty = !hasSources;
  return (
    <div className="app">
      <RolloutBanner />
      <DefaultAppPrompt />
      <ErrorBanner />
      <OcrToast />
      <TurnOffer />
      <ActivatingNotice />
      {clerkEnabled() ? <SignedInTerms /> : null}
      <UpgradeSheet />
      <PaywallSheet />
      {empty ? <DropZone onFiles={handleFiles} empty opening={opening ?? undefined} /> : (
        <>
        <Toolbar scale={scale} setScale={setScale} onFiles={handleFiles} onTogglePages={() => setPagesOpen((o) => !o)} pagesOpen={pagesOpen} />
        <div className="workspace">
          {pagesOpen ? <button type="button" className="pages-scrim" aria-label="Close pages" onClick={() => setPagesOpen(false)} /> : null}
          <ThumbnailSidebar open={pagesOpen} onPick={() => setPagesOpen(false)} />
          <div className="canvas-area">
            <PageView scale={scale} onFitScale={setScale} />
            <ToolPalette />
          </div>
          <RightPanel />
          <DropZone onFiles={handleFiles} empty={false} forceOver={dragging} />
        </div>
        </>
      )}
    </div>
  );
}
