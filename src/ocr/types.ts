/** PDF points, bottom-left origin, relative to the crop-box origin (pdf.js page.view), not absolute user space. */
export interface OcrBox { x: number; y: number; width: number; height: number }
export interface OcrWord { text: string; box: OcrBox; confidence: number }
export interface OcrLine { text: string; box: OcrBox; words: OcrWord[] }
export type OcrEngineName = "tesseract" | "claude";
/** `rotation` is the absolute pdf.js viewport rotation at which the text reads upright (undefined = 0, legacy records). Boxes stay axis-aligned in unrotated page space. */
export interface OcrPage { engine: OcrEngineName; lines: OcrLine[]; confidence: number; at: number; rotation?: 0 | 90 | 180 | 270 }
export interface PageMetaPt { widthPt: number; heightPt: number }
export interface OcrEngine { recognize(canvas: HTMLCanvasElement, meta: PageMetaPt, signal?: AbortSignal): Promise<OcrPage> }
