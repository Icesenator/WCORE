import { test, expect } from "@playwright/test";

// Etape 1 du plan script-src (audit du 11/11, W9, voir lib/security-headers.mjs) : la politique
// « script-src 'self' 'unsafe-inline' » est seulement signalee (Content-Security-Policy-Report-Only).
// Ce test echoue au moindre signalement sur les pages principales : c'est la preuve attendue avant
// de l'appliquer. Le navigateur emet securitypolicyviolation pour une politique signalee aussi.

const PAGES = ["/", "/gm", "/sentinel", "/cmc/crypto", "/cmc/crypto/bubbles", "/cmc/stocks/bubbles", "/cmc/crypto/bubbles/embed", "/cmc/crypto/bubbles/popup"];

for (const p of PAGES) {
  test(`${p} : aucun script hors de « script-src 'self' 'unsafe-inline' »`, async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __cspViolations: string[] };
      w.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        w.__cspViolations.push(`${e.disposition} ${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}:${e.columnNumber} ${e.sample}`);
      });
    });
    const res = await page.goto(p);
    expect(res?.headers()["content-security-policy-report-only"]).toBe("script-src 'self' 'unsafe-inline'");
    await expect(page.locator("main").first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(1500);
    const violations = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations);
    expect(violations, "signalements de la politique script-src").toEqual([]);
  });
}
