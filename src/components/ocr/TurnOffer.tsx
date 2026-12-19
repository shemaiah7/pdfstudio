import { useDocumentStore } from "../../store/document";
import { useOcrStore } from "../../store/ocr";
import { useGate } from "../account/useGate";

/** Offers (never forces) to turn scans that OCR found stored upside down or sideways. */
export default function TurnOffer() {
  const offer = useOcrStore((s) => s.turnOffer);
  const accept = useOcrStore((s) => s.acceptTurnOffer);
  const dismiss = useOcrStore((s) => s.dismissTurnOffer);
  const pages = useDocumentStore((s) => s.pages);
  const { require } = useGate();
  if (!offer || offer.entryIds.length === 0) return null;
  const text = offer.entryIds.length === 1
    ? `Page ${pages.findIndex((p) => p.id === offer.entryIds[0]) + 1} looks upside down or sideways.`
    : `${offer.entryIds.length} pages look upside down or sideways.`;
  return (
    <div className="banner" role="status" data-testid="ocr-turn-offer">
      <span>{text}</span>
      <button className="banner-action" onClick={() => { if (require("edit")) accept(); }}>Turn upright</button>
      <button onClick={dismiss} aria-label="Dismiss">×</button>
    </div>
  );
}
