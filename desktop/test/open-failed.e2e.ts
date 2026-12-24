import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("a double-clicked PDF that can't be read shows a message instead of doing nothing", async () => {
  const dir = mkdtempSync(tmpdir() + "/sentinel-e2e-");
  const app = await electron.launch({
    args: [resolve(__dirname, "..")],
    env: { ...process.env, SENTINEL_APP_URL: "data:text/html,stub", SENTINEL_USER_DATA: dir } as Record<string, string>,
  });
  try {
    await app.firstWindow();
    await app.evaluate(({ app: a, dialog }, p) => {
      (dialog as unknown as { showMessageBox: (o: { message: string }) => Promise<unknown> }).showMessageBox = async (o) => { (globalThis as unknown as { __msg: string }).__msg = o.message; return { response: 0 }; };
      a.emit("open-file", { preventDefault() {} }, p);
    }, join(dir, "missing.pdf"));
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __msg?: string }).__msg ?? "")).toContain("missing.pdf");
  } finally {
    await app.evaluate(({ app: a }) => a.exit(0)).catch(() => {});
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Electron may still hold profile files while exiting */ }
  }
});
