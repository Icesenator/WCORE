"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { encodeFunctionData } from "viem";
import { useSendTransaction, useAccount, useConfig } from "wagmi";
import { getPublicClient } from "@wagmi/core";
import { getFactory } from "@wcore/shared";
import { gmOnChainAbi } from "@/lib/gm-abi";
import { apiFetch } from "@/lib/api";
import { useSafeSwitchChain } from "./useSafeSwitchChain";
import { switchChainAny, sendTransactionAny, waitForTransactionReceiptAny } from "@/lib/onchain-tx";
import { useWallet } from "@/components/ConnectButton";

const WITHDRAW_RECEIPT_TIMEOUT_MS = 120_000;
const LEGACY_GM_CHAIN_IDS: Record<string, number> = {
  duckchain: 5545,
  degen: 666666666,
  superposition: 55244,
};
let cachedContracts: GmContractWithBalance[] = [];
let cachedKey = "";
// Each listener is bound to a specific cacheKey (the wallet address it cares
// about). publishContracts publishes the (key, contracts) pair, and each
// listener filters on its own key — so a stale response for user A can never
// overwrite the state of a hook subscribed for user B.
type ContractsListener = (key: string, contracts: GmContractWithBalance[]) => void;
const contractListeners = new Set<ContractsListener>();

export interface GmContractWithBalance {
  id: string;
  chainKey: string;
  contractAddress: string;
  creatorBalance: string;
  platformBalance: string;
  role?: string;
}

import nativeSymbolsMap from "@/lib/chain-native-symbols.json";

export function getNativeSymbol(chainKey: string): string {
  return (nativeSymbolsMap as Record<string, string>)[chainKey.toLowerCase()] || "NATIVE";
}

export function weiToNative(value: string): number {
  try {
    const wei = BigInt(value || "0");
    return wei > 0n ? Number(wei) / 1e18 : 0;
  } catch {
    return 0;
  }
}

/**
 * Any positive balance can be withdrawn: the contract only requires amount > 0
 * (GmOnChain.sol). The former UI floor of 1e12 wei blocked BTC-native chains
 * (Mezo, Merlin) at a few cents; removed at Florian's request on 09/12/2026.
 */
export function hasWithdrawableBalance(value: string): boolean {
  try {
    return BigInt(value || "0") > 0n;
  } catch {
    return false;
  }
}

/**
 * Why a withdraw click stops, or null when the balance can be withdrawn.
 * Shown under the button instead of returning silently (B2, 24/11/2026).
 */
export function withdrawBlockedMessage(value: string, _symbol: string, language: string): string | null {
  if (hasWithdrawableBalance(value)) return null;
  return language === "fr" ? "Rien à retirer" : "Nothing to withdraw";
}

/**
 * A click that cannot read the balance on-chain (no wallet, wrong network, RPC down) used to return
 * silently, so a contract whose server balance was unreadable looked like "nothing to withdraw".
 * P3-REL-SENTINEL-SUITES (1), 21/12/2026.
 */
export function balanceUnreadableMessage(language: string): string {
  return language === "fr"
    ? "Solde illisible : connectez votre portefeuille sur le bon réseau puis réessayez."
    : "Balance unreadable: connect your wallet on the right network and try again.";
}

export function getGmContractChainId(chainKey: string): number | undefined {
  const normalized = chainKey.trim().toLowerCase();
  return getFactory(normalized)?.chainId ?? LEGACY_GM_CHAIN_IDS[normalized];
}

function contractPriority(contract: GmContractWithBalance): number {
  if (hasWithdrawableBalance(contract.creatorBalance)) return 3;
  if (hasWithdrawableBalance(contract.platformBalance)) return 2;
  return 1;
}

function publishContracts(key: string, contracts: GmContractWithBalance[]) {
  cachedKey = key;
  cachedContracts = contracts;
  for (const listener of contractListeners) listener(key, contracts);
}

export function useGmContracts(address: string | undefined | null) {
  const cacheKey = address?.toLowerCase() ?? "";
  const [contracts, setContracts] = useState<GmContractWithBalance[]>(cachedKey === cacheKey ? cachedContracts : []);
  const [loading, setLoading] = useState(false);
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);
  const activeKeyRef = useRef(cacheKey);
  const { sendTransactionAsync } = useSendTransaction();
  const safeSwitchChain = useSafeSwitchChain();
  const { isConnected } = useAccount();
  const { rawProvider } = useWallet();
  const wagmiConfig = useConfig();

  // Keep the selected EIP-6963 provider authoritative; otherwise use wagmi.
  // The wallet picker connects via the raw
  // EIP-6963 path (no wagmi connector), so wagmi's sendTransaction would throw
  // "connector not connected" for withdrawals. See lib/onchain-tx.ts.
  const buildSenders = useCallback(() => {
    return {
      wagmiConnected: isConnected,
      wagmiSend: (p: { to: string; value: bigint; data: string }) =>
        sendTransactionAsync({ to: p.to as `0x${string}`, value: p.value, data: p.data as `0x${string}` }),
      wagmiSwitch: (chainId: number) => safeSwitchChain(chainId),
      rawProvider: rawProvider ?? undefined,
      from: cacheKey || null,
      // Chains missing from the user's wallet (e.g. Merlin 4200) fail
      // wallet_switchEthereumChain with 4902. Feed the wagmi-config chain
      // metadata so switchChainAny can add the chain instead of throwing.
      lookupAddChain: (id: number) => {
        const chain = wagmiConfig.chains.find((c) => c.id === id);
        if (!chain) return null;
        return {
          chainId: "0x" + id.toString(16),
          chainName: chain.name,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: [...chain.rpcUrls.default.http],
        };
      },
    };
  }, [isConnected, sendTransactionAsync, safeSwitchChain, rawProvider, cacheKey, wagmiConfig]);

  const refreshContracts = useCallback(async (signal?: AbortSignal) => {
    if (!address) {
      return [];
    }

    setLoading(true);
    try {
      const res = await apiFetch("/api/gm/my-contracts", { signal });
      if (!res.ok) {
        return [];
      }

      const data = (await res.json()) as { contracts?: Array<GmContractWithBalance> };
      const withBalances = (data.contracts ?? []).map((contract) => ({
        ...contract,
        creatorBalance: contract.creatorBalance || "0",
        platformBalance: contract.platformBalance || "0",
      }));
      if (!signal?.aborted && activeKeyRef.current === cacheKey) publishContracts(cacheKey, withBalances);
      return withBalances;
    } finally {
      if (activeKeyRef.current === cacheKey) setLoading(false);
    }
  }, [address, cacheKey]);

  useEffect(() => {
    activeKeyRef.current = cacheKey;
    const listener = (publishedKey: string, nextContracts: GmContractWithBalance[]) => {
      if (publishedKey === cacheKey) setContracts(nextContracts);
    };
    contractListeners.add(listener);
    setContracts(cachedKey === cacheKey ? cachedContracts : []);
    setWithdrawingId(null);
    return () => { contractListeners.delete(listener); };
  }, [cacheKey]);

  useEffect(() => {
    const controller = new AbortController();
    void refreshContracts(controller.signal).catch((error) => {
      if (!controller.signal.aborted) console.error("Failed to load GM contracts:", error);
    });
    return () => controller.abort();
  }, [refreshContracts]);

  const contractsByChain = useMemo(() => {
    const map = new Map<string, GmContractWithBalance[]>();
    for (const contract of contracts) {
      const key = contract.chainKey.toLowerCase();
      const current = map.get(key) ?? [];
      current.push(contract);
      current.sort((a, b) => contractPriority(b) - contractPriority(a));
      map.set(key, current);
    }
    return map;
  }, [contracts]);

  // Wait for the withdrawal to be mined before re-reading balances: the button stays
  // disabled meanwhile (withdrawingId), so a pending tx cannot be signed twice and the
  // refreshed balances are post-confirmation (PR 279, 09/12/2026).
  const waitForReceipt = useCallback(async (txHash: string, chainId: number) => {
    const publicClient = rawProvider ? undefined : getPublicClient(wagmiConfig, { chainId });
    // No receipt reader for this chain (not in the wagmi config): the tx is already sent,
    // so keep the former behaviour (refresh at once) rather than report a false failure.
    if (!rawProvider && !publicClient) return;
    const receipt = await waitForTransactionReceiptAny(
      rawProvider ?? undefined,
      publicClient ? (hash, timeout) => publicClient.waitForTransactionReceipt({ hash: hash as `0x${string}`, timeout }) : undefined,
      txHash,
      WITHDRAW_RECEIPT_TIMEOUT_MS,
    );
    if (receipt.status === "0x0") throw new Error("Withdrawal reverted on-chain. Check your wallet for details.");
  }, [rawProvider, wagmiConfig]);

  const withdrawCreator = useCallback(async (contract: GmContractWithBalance) => {
    const chainId = getGmContractChainId(contract.chainKey);
    setWithdrawingId(contract.id);
    try {
      if (!chainId) throw new Error(`Unsupported GM contract chain: ${contract.chainKey}`);
      const senders = buildSenders();
      await switchChainAny(senders, chainId);
      const data = encodeFunctionData({ abi: gmOnChainAbi, functionName: "withdrawCreator" });
      const txHash = await sendTransactionAny(senders, { to: contract.contractAddress, value: 0n, data });
      await waitForReceipt(txHash, chainId);
      await refreshContracts();
    } finally {
      setWithdrawingId(null);
    }
  }, [refreshContracts, buildSenders, waitForReceipt]);

  const withdrawPlatform = useCallback(async (contract: GmContractWithBalance) => {
    const chainId = getGmContractChainId(contract.chainKey);
    setWithdrawingId(contract.id);
    try {
      if (!chainId) throw new Error(`Unsupported GM contract chain: ${contract.chainKey}`);
      const senders = buildSenders();
      await switchChainAny(senders, chainId);
      const data = encodeFunctionData({ abi: gmOnChainAbi, functionName: "withdrawPlatform" });
      const txHash = await sendTransactionAny(senders, { to: contract.contractAddress, value: 0n, data });
      await waitForReceipt(txHash, chainId);
      await refreshContracts();
    } finally {
      setWithdrawingId(null);
    }
  }, [refreshContracts, buildSenders, waitForReceipt]);

  return { contracts, contractsByChain, loading, withdrawingId, refreshContracts, withdrawCreator, withdrawPlatform };
}

export interface HistoricalGmContract {
  id: string;
  chainKey: string;
  contractAddress: string;
  createdAt: string;
  creatorAddress: string | null;
  isHistorical: true;
}

export function useHistoricalGmContracts(address: string | null) {
  const [contracts, setContracts] = useState<HistoricalGmContract[]>([]);
  const [loading, setLoading] = useState(false);

  const fetchHistorical = useCallback(async () => {
    if (!address) {
      setContracts([]);
      return;
    }
    setLoading(true);
    try {
      const res = await apiFetch("/api/gm/historical-contracts");
      if (res.ok) {
        const data = await res.json();
        setContracts(data);
      } else {
        setContracts([]);
      }
    } catch {
      setContracts([]);
    } finally {
      setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    fetchHistorical();
  }, [fetchHistorical]);

  return { contracts, loading, refreshHistorical: fetchHistorical };
}
