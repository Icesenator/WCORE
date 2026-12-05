// Texts of a degraded scan, safe to write to the service log: RPC URLs (which can carry a key)
// and full addresses are masked; the 8-character mint prefixes of the messages stay readable.
export function redactScanErrors(errors: ReadonlyArray<unknown>, max = 20): string[] {
  return errors.slice(0, max).map((e) => String(e ?? "")
    .replace(/\b[a-z]+:\/\/\S+/gi, "[url]")
    .replace(/0x[0-9a-f]{40,}/gi, "[addr]")
    .replace(/[1-9A-HJ-NP-Za-km-z]{32,}/g, "[addr]")
    .slice(0, 200));
}
