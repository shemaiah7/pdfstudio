// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import DownloadAppLink from "./DownloadAppLink";

type W = Window & { sentinelDesktop?: unknown };
const WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
const MAC_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const as = (ua: string, platform: string, touch = 0) => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  Object.defineProperty(navigator, "maxTouchPoints", { value: touch, configurable: true });
};
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as W).sentinelDesktop; });

describe("DownloadAppLink", () => {
  it("offers the Windows app on Windows, including touch laptops", () => {
    as(WIN, "Win32", 10);
    render(<DownloadAppLink />);
    expect(screen.getByRole("link", { name: "Download for Windows" }).getAttribute("href")).toBe("/download");
  });
  it("offers the Mac app on a Mac, Safari included", () => {
    as(MAC_SAFARI, "MacIntel");
    render(<DownloadAppLink />);
    expect(screen.getByRole("link", { name: "Download for Mac" }).getAttribute("href")).toBe("/download");
  });
  it("shows nothing on an iPad or inside the desktop app", () => {
    as(MAC_SAFARI, "MacIntel", 5);
    const { container, rerender } = render(<DownloadAppLink />);
    expect(container.innerHTML).toBe("");
    as(WIN, "Win32");
    (window as W).sentinelDesktop = { version: "1", onOpenFile: () => () => {} };
    rerender(<DownloadAppLink />);
    expect(container.innerHTML).toBe("");
  });
});
