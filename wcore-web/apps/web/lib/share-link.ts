/** Public link of a saved scan, or "" when it has none or when it has expired. */
export function activeShareUrl(scan: { shareToken?: string | null; expiresAt?: string | null }, origin: string, now = Date.now()): string {
  if (!scan.shareToken) return "";
  if (scan.expiresAt && Date.parse(scan.expiresAt) <= now) return "";
  return `${origin}/share/${scan.shareToken}`;
}
