// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { ocrTextContent, hideCoveredSpans } from "./TextLayer";
import { linesToOcrPage } from "../ocr/layout";
import type { OcrPage } from "../ocr/types";

describe("ocrTextContent", () => {
  it("builds pdf.js text items with a transform per word and EOL per line", () => {
    const tc = ocrTextContent(linesToOcrPage(["alpha beta", "gamma"], { widthPt: 300, heightPt: 400 }));
    const items = tc.items as { str: string; transform: number[]; width: number; height: number; hasEOL: boolean; fontName: string }[];
    expect(items.map((i) => i.str)).toEqual(["alpha", " ", "beta", "gamma"]);
    expect(items[0].transform).toEqual([14, 0, 0, 14, 36, 400 - 36 - 14]);
    expect(items[0].hasEOL).toBe(false);
    expect(items[2].hasEOL).toBe(true);
    expect(items[3].hasEOL).toBe(true);
    expect(items[0].fontName).toBe("ocr");
    expect(tc.styles).toHaveProperty("ocr");
  });

  it("offsets transforms by the crop-box origin", () => {
    const page = linesToOcrPage(["alpha beta"], { widthPt: 300, heightPt: 400 });
    const items = ocrTextContent(page, { x: 10, y: 20 }).items as { transform: number[] }[];
    expect(items[0].transform).toEqual([14, 0, 0, 14, 36 + 10, 400 - 36 - 14 + 20]);
    expect(items[1].transform[4]).toBe(page.lines[0].words[0].box.x + page.lines[0].words[0].box.width + 10);
    expect(items[1].transform[5]).toBe(400 - 36 - 14 + 20);
  });
});

describe("ocrTextContent on a turned scan", () => {
  // Unrotated-space boxes: a 60x12 pt word at (20,50) and a neighbour 10 pt further along the baseline for each rotation.
  const page = (rotation: 90 | 180 | 270, a: { x: number; y: number; width: number; height: number }, b: typeof a): OcrPage => ({
    engine: "tesseract", confidence: 0.9, at: 1, rotation,
    lines: [{ text: "ab cd", box: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x), height: Math.max(a.y + a.height, b.y + b.height) - Math.min(a.y, b.y) }, words: [{ text: "ab", box: a, confidence: 0.9 }, { text: "cd", box: b, confidence: 0.9 }] }],
  });
  type Item = { str: string; transform: number[]; width: number; height: number };
  const close = (got: number[], want: number[]) => want.forEach((v, i) => expect(got[i]).toBeCloseTo(v, 9));
  it("180: runs leftwards, up is down, the space item sits after the word along the baseline", () => {
    const items = ocrTextContent(page(180, { x: 100, y: 50, width: 60, height: 12 }, { x: 20, y: 50, width: 70, height: 12 }), { x: 1, y: 2 }).items as Item[];
    expect(items.map((i) => i.str)).toEqual(["ab", " ", "cd"]);
    close(items[0].transform, [-12, 0, 0, -12, 161, 64]);
    expect(items[0].width).toBe(60);
    close(items[1].transform, [-12, 0, 0, -12, 101, 64]);
    expect(items[1].width).toBeCloseTo(10);
    close(items[2].transform, [-12, 0, 0, -12, 91, 64]);
  });
  it("90: text runs up the page and its up vector points left", () => {
    const items = ocrTextContent(page(90, { x: 40, y: 20, width: 12, height: 60 }, { x: 40, y: 90, width: 12, height: 50 })).items as Item[];
    close(items[0].transform, [0, 12, -12, 0, 52, 20]);
    expect(items[0].width).toBe(60);
    close(items[1].transform, [0, 12, -12, 0, 52, 80]);
    expect(items[1].width).toBeCloseTo(10);
    close(items[2].transform, [0, 12, -12, 0, 52, 90]);
  });
  it("270: text runs down the page and its up vector points right", () => {
    const items = ocrTextContent(page(270, { x: 40, y: 90, width: 12, height: 60 }, { x: 40, y: 20, width: 12, height: 60 })).items as Item[];
    close(items[0].transform, [0, -12, 12, 0, 40, 150]);
    close(items[1].transform, [0, -12, 12, 0, 40, 90]);
    expect(items[1].width).toBeCloseTo(10);
    close(items[2].transform, [0, -12, 12, 0, 40, 80]);
  });
});

it("hides spans that intersect edit boxes", () => {
  const c = document.createElement("div");
  const a = document.createElement("span"); a.getBoundingClientRect = () => ({ left: 10, top: 10, width: 50, height: 10, right: 60, bottom: 20 } as DOMRect); c.appendChild(a);
  const b = document.createElement("span"); b.getBoundingClientRect = () => ({ left: 10, top: 200, width: 50, height: 10, right: 60, bottom: 210 } as DOMRect); c.appendChild(b);
  c.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 } as DOMRect);
  hideCoveredSpans(c, [{ x: 0, y: 380, width: 100, height: 15 }], 1, 400);
  expect(a.style.visibility).toBe("hidden");
  expect(b.style.visibility).toBe("");
});
