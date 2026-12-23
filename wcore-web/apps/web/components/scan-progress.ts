export type ScanProgressDisplayInput = {
  walletDone: number;
  walletTotal: number;
  currentChainDone: number;
  currentChainTotal: number;
  overallChainDone?: number;
  overallChainTotal?: number;
  deepScan: boolean;
};

/** A text of lib/i18n and the two numbers it shows. */
export type ScanProgressLabel = { key: "scanChainChecks" | "scanWalletsDone" | "scanPreparing"; n: number; total: number };

export type ScanProgressDisplay = {
  percent: number;
  primary: ScanProgressLabel;
  secondary: ScanProgressLabel | null;
};

function percent(done: number, total: number): number {
  if (total <= 0) return 0;
  const safeDone = Math.min(done, total);
  if (safeDone <= 0) return 0;
  return Math.max(1, Math.round((safeDone / total) * 100));
}

export function getScanProgressDisplay(input: ScanProgressDisplayInput): ScanProgressDisplay {
  const walletDone = Math.min(Math.ceil(input.walletDone), input.walletTotal);
  const wallets: ScanProgressLabel = { key: "scanWalletsDone", n: walletDone, total: input.walletTotal };
  const overallChainTotal = input.overallChainTotal ?? input.currentChainTotal;
  if (input.deepScan && overallChainTotal > 0 && walletDone < input.walletTotal) {
    const overallChainDone = Math.min(Math.ceil(input.overallChainDone ?? input.currentChainDone), overallChainTotal);
    return {
      percent: percent(overallChainDone, overallChainTotal),
      primary: { key: "scanChainChecks", n: overallChainDone, total: overallChainTotal },
      secondary: wallets,
    };
  }

  return {
    percent: percent(walletDone, input.walletTotal),
    primary: input.walletTotal > 0 ? wallets : { key: "scanPreparing", n: 0, total: 0 },
    secondary: null,
  };
}
