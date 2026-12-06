/**
 * WCORE bridge fees (lot 2): provided for, OFF. Nothing is configured in the repository.
 * Rate and collector come from server variables that only Florian sets (Railway); with a rate of 0, or without the
 * collector Relay needs, no fee or integrator parameter is sent to the provider.
 *   BRIDGE_FEE_RELAY_BPS + BRIDGE_FEE_RELAY_ADDRESS : Relay `appFees` (basis points of the sent amount, EVM collector).
 *   BRIDGE_FEE_LIFI_BPS + LIFI_INTEGRATOR            : LI.FI `fee` (fraction); the collector wallet is set in the LI.FI portal.
 */
export const MAX_FEE_BPS = 100; // 1 %: ceiling in the code, a higher value disables the fee instead of being clamped.

export interface FeeSetting {
  bps: number;
  /** Relay only: where `appFees` go. */
  collector: string | null;
}

export interface BridgeFeeConfig {
  lifi: FeeSetting | null;
  relay: FeeSetting | null;
  lifiIntegrator: string | undefined;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const INTEGRATOR = /^[A-Za-z0-9._-]{1,64}$/;

function bpsOf(raw: string | undefined): number {
  const text = raw?.trim();
  if (!text || !/^\d{1,4}$/.test(text)) return 0;
  const bps = Number(text);
  return bps >= 1 && bps <= MAX_FEE_BPS ? bps : 0;
}

export function readFeeConfig(env: Record<string, string | undefined>): BridgeFeeConfig {
  const integrator = env.LIFI_INTEGRATOR?.trim();
  const lifiIntegrator = integrator && INTEGRATOR.test(integrator) ? integrator : undefined;
  const lifiBps = bpsOf(env.BRIDGE_FEE_LIFI_BPS);
  const relayBps = bpsOf(env.BRIDGE_FEE_RELAY_BPS);
  const collector = env.BRIDGE_FEE_RELAY_ADDRESS?.trim() ?? "";
  return {
    lifiIntegrator,
    lifi: lifiBps > 0 && lifiIntegrator ? { bps: lifiBps, collector: null } : null,
    relay: relayBps > 0 && ADDRESS.test(collector) ? { bps: relayBps, collector: collector.toLowerCase() } : null,
  };
}
