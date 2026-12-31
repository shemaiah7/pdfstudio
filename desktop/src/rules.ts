import { MAX_PDF_BYTES } from "./config";

export type NavTarget = "app" | "external" | "block";

export function navigationTarget(url: string, origins: string[]): NavTarget {
  let u: URL;
  try { u = new URL(url); } catch { return "block"; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "block";
  return origins.includes(u.origin) ? "app" : "external";
}

export function allowPermission(permission: string, requestingUrl: string, origins: string[], mediaTypes?: string[]): boolean {
  if (permission === "media") {
    if (mediaTypes && !mediaTypes.every((t) => t === "audio")) return false; // microphone only, never the camera
  } else if (permission !== "clipboard-sanitized-write") return false;
  try { return origins.includes(new URL(requestingUrl).origin); } catch { return false; }
}

export function isOpenablePdf(path: string, size: number): boolean {
  return /\.pdf$/i.test(path) && size > 0 && size <= MAX_PDF_BYTES;
}

/** What to tell the user when a PDF they opened can't be read. */
export function openFailedMessage(name: string, code: string | undefined, platform: string): { message: string; detail: string } {
  const message = `SentinelPDF couldn't open "${name}".`;
  if (code === "EPERM" || code === "EACCES") {
    return { message, detail: platform === "darwin"
      ? "macOS is blocking access to this file. In System Settings, open Privacy & Security, then Files and Folders, and allow SentinelPDF."
      : "You don't have permission to read this file." };
  }
  if (code === "ENOENT") return { message, detail: "The file was moved or deleted, or its drive is disconnected." };
  return { message, detail: "The file couldn't be read. If it's on a network or cloud drive, check that the drive is connected and try again." };
}

export function pdfPathsFromArgv(argv: string[]): string[] {
  return argv.slice(1).filter((a) => !a.startsWith("-") && !/^sentinelpdf:/i.test(a) && /\.pdf$/i.test(a));
}

/** Safe basename for a file handed to the share sheet, or null when it is not a usable .pdf name. */
export function shareFileName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const base = name.split(/[\\/]/).pop()!.replace(/[\x00-\x1f]/g, "").trim();
  return /\.pdf$/i.test(base) && base.length > 4 && base !== ".." ? base : null;
}

export const LINK_SCHEME = "sentinelpdf";

/** Owner key from a sentinelpdf://owner#<key> link: the key ("" means turn off), or null if the URL isn't an owner link. */
export function ownerKeyFromLink(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== `${LINK_SCHEME}:`) return null;
  if (u.host.toLowerCase() !== "owner") return null;
  if (u.pathname !== "" && u.pathname !== "/") return null;
  if (u.search !== "") return null;
  let key: string;
  try { key = decodeURIComponent(u.hash.replace(/^#/, "")); } catch { return null; }
  key = key.trim();
  if (key.length > 512 || /[\u0000-\u001f\u007f-\u009f]/.test(key)) return null;
  return key;
}

export function linkFromArgv(argv: string[]): string | null {
  return argv.find((a) => a.toLowerCase().startsWith(`${LINK_SCHEME}:`)) ?? null;
}
