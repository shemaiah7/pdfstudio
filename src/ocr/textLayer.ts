// src/ocr/textLayer.ts
import { PDFFont, PDFPage, beginMarkedContent, beginText, endMarkedContent, endText, setFontAndSize, setTextMatrix, setTextRenderingMode, showText, TextRenderingMode, pushGraphicsState, popGraphicsState } from "pdf-lib";
import { toWinAnsi } from "../pdf/winansi";
import { textFrame } from "./orient";
import type { OcrBox, OcrPage } from "./types";

const ASCENT = 0.8; // baseline sits this far below the box top, as a fraction of box height

/** Draws every OCR word as invisible text (render mode 3) so other readers can search and select it. */
export function addInvisibleText(page: PDFPage, font: PDFFont, ocr: OcrPage, cropOrigin: { x: number; y: number }): void {
  const fontKey = page.node.newFontDictionary(font.name, font.ref);
  const rotation = ocr.rotation ?? 0;
  const ops = [pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible)];
  for (const line of ocr.lines) {
    for (const w of line.words) {
      const text = toWinAnsi(w.text).replace(/[^\x20-\xFF]/g, "?");
      if (!text.trim()) continue;
      const f = textFrame(w.box, rotation); // text reads upright at `rotation`; the matrix runs along f.dir with f.up as its vertical axis
      const size = Math.max(1, f.thickness * 0.9);
      const natural = font.widthOfTextAtSize(text, size) || 1;
      const sx = Math.min(10, Math.max(0.1, f.length / natural));           // squeeze or stretch so the word spans its box
      const drop = f.thickness * (1 - ASCENT);
      const x = f.origin.x + cropOrigin.x + f.up.x * drop;
      const y = f.origin.y + cropOrigin.y + f.up.y * drop;
      ops.push(beginMarkedContent("Span"), beginText(), setFontAndSize(fontKey, size), setTextMatrix(sx * f.dir.x, sx * f.dir.y, f.up.x, f.up.y, x, y), showText(font.encodeText(text)), endText(), endMarkedContent()); // marked content per word stops readers merging neighbouring words into one run
    }
  }
  ops.push(popGraphicsState());
  page.pushOperators(...ops);
}

const overlaps = (a: OcrBox, b: OcrBox) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Drops OCR words that touch any of the given boxes (e.g. edit rectangles that white out the scan beneath). */
export function withoutCoveredWords(ocr: OcrPage, boxes: OcrBox[]): OcrPage {
  if (!boxes.length) return ocr;
  const lines = ocr.lines
    .map((l) => ({ ...l, words: l.words.filter((w) => !boxes.some((b) => overlaps(w.box, b))) }))
    .filter((l) => l.words.length > 0);
  return { ...ocr, lines };
}
