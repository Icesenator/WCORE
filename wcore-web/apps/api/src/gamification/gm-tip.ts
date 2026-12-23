/** What the site announces, and asks the wallet, for a GM and for a contract (apps/web/lib/gm-tip.ts, hooks/useOnChainGm.ts). */
export const GM_TIP_USD = 0.05;
export const GM_DEPLOY_FEE_USD = 0.1;
/** The price may have moved between the wallet's request and this check. */
const MIN_SHARE = 0.5;

/** Without a price nothing is refused: the transaction is already paid for. */
export function isBelowAnnounced(wei: bigint, announcedUsd: number, nativePriceUsd: number | null): boolean {
  return nativePriceUsd !== null && (Number(wei) / 1e18) * nativePriceUsd < announcedUsd * MIN_SHARE;
}

/** The price if it comes in time, null otherwise. */
export async function priceInTime(read: () => Promise<number | null>, ms = 3_000): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([read(), new Promise<null>((resolve) => { timer = setTimeout(resolve, ms, null); })]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
