"use client";

import { useCallback, useMemo } from "react";
import { useAccount, useConfig, useSendTransaction } from "wagmi";
import { getAccount, getPublicClient } from "@wagmi/core";

import { useWallet } from "../components/ConnectButton";
import type { BridgeWalletPort } from "../lib/bridge-exec";
import { sendTransactionAny, switchChainAny, waitForTransactionReceiptAny, type RawProvider } from "../lib/onchain-tx";
import { useSafeSwitchChain } from "./useSafeSwitchChain";

const RECEIPT_TIMEOUT_MS = 180_000;

/**
 * The wallet side of the bridge: the same sender set as the GM flows (raw EIP-6963 provider first, wagmi otherwise),
 * plus reads of the account and the chain made from the wallet itself, never from React state.
 */
export function useBridgeWallet() {
  const { address, openPicker, rawProvider } = useWallet();
  const { isConnected } = useAccount();
  const { sendTransactionAsync } = useSendTransaction();
  const safeSwitchChain = useSafeSwitchChain();
  const wagmiConfig = useConfig();

  const executableChainIds = useMemo(() => new Set<number>(wagmiConfig.chains.map((c) => c.id)), [wagmiConfig]);

  const explorerBase = useCallback((chainId: number) => wagmiConfig.chains.find((c) => c.id === chainId)?.blockExplorers?.default.url, [wagmiConfig]);

  const buildPort = useCallback(
    (chainId: number): BridgeWalletPort | null => {
      if (!address) return null;
      const raw = rawProvider as RawProvider | null;
      const senders = {
        wagmiConnected: isConnected,
        wagmiSend: async (p: { to: string; value: bigint; data: string; chainId?: number }) => {
          // viem drops chainId from the final RPC and wagmi picks its default account: the request is sent to the connector's
          // own provider instead, with `from` and `chainId` written in it, so the wallet itself refuses a different account or chain.
          const provider = (await getAccount(wagmiConfig).connector?.getProvider?.().catch(() => null)) as RawProvider | null | undefined;
          if (provider && typeof provider.request === "function") {
            return sendTransactionAny({ wagmiConnected: false, wagmiSend: async () => "", rawProvider: provider, from: address }, p);
          }
          return sendTransactionAsync({
            account: address as `0x${string}`,
            to: p.to as `0x${string}`,
            value: p.value,
            data: p.data as `0x${string}`,
            ...(p.chainId === undefined ? {} : { chainId: p.chainId }),
          });
        },
        wagmiSwitch: (id: number) => safeSwitchChain(id),
        rawProvider: raw ?? undefined,
        from: address,
        lookupAddChain: (id: number) => {
          const chain = wagmiConfig.chains.find((c) => c.id === id);
          if (!chain) return null;
          return { chainId: "0x" + id.toString(16), chainName: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: [...chain.rpcUrls.default.http] };
        },
      };
      const publicClient = () => getPublicClient(wagmiConfig, { chainId: chainId as never });
      return {
        async readAccount() {
          if (raw) {
            const accounts = (await raw.request({ method: "eth_accounts" })) as unknown;
            return Array.isArray(accounts) && typeof accounts[0] === "string" ? accounts[0] : null;
          }
          return getAccount(wagmiConfig).address ?? null;
        },
        async readChainId() {
          if (raw) {
            const hex = (await raw.request({ method: "eth_chainId" })) as unknown;
            return typeof hex === "string" && /^0x[0-9a-fA-F]+$/.test(hex) ? Number(hex) : null;
          }
          const account = getAccount(wagmiConfig);
          return account.connector ? await account.connector.getChainId() : (account.chainId ?? null);
        },
        switchChain: (id) => switchChainAny(senders, id),
        // Only to, value and data: the wallet estimates the gas itself.
        // The wallet is read again right before the request: what WCORE checked (account, chain) must still be what is connected.
        async send(tx) {
          const drift = (reason: string) => Object.assign(new Error("wallet drift"), { code: "WALLET_DRIFT", reason });
          const account = await this.readAccount();
          if (!account || account.toLowerCase() !== tx.from.toLowerCase()) throw drift("wallet_account");
          if ((await this.readChainId()) !== tx.chainId) throw drift("wallet_chain");
          return sendTransactionAny(senders, { to: tx.to, value: tx.value, data: tx.data, chainId: tx.chainId });
        },
        async call(tx) {
          if (raw) return (await raw.request({ method: "eth_call", params: [{ to: tx.to, data: tx.data }, "latest"] })) as string;
          const result = await publicClient()?.call({ to: tx.to as `0x${string}`, data: tx.data as `0x${string}` });
          return result?.data ?? "0x";
        },
        async estimate(tx) {
          if (raw) {
            await raw.request({ method: "eth_estimateGas", params: [{ from: tx.from, to: tx.to, value: "0x" + tx.value.toString(16), data: tx.data }] });
            return;
          }
          const client = publicClient();
          if (!client) throw new Error("No public client for this chain");
          await client.estimateGas({ account: tx.from as `0x${string}`, to: tx.to as `0x${string}`, value: tx.value, data: tx.data as `0x${string}` });
        },
        async waitReceipt(hash) {
          const client = raw ? undefined : publicClient();
          const receipt = await waitForTransactionReceiptAny(
            raw ?? undefined,
            client ? (h, timeout) => client.waitForTransactionReceipt({ hash: h as `0x${string}`, timeout }) : undefined,
            hash,
            RECEIPT_TIMEOUT_MS,
          );
          return receipt.status === "0x1" ? "success" : "reverted";
        },
      };
    },
    [address, isConnected, rawProvider, sendTransactionAsync, safeSwitchChain, wagmiConfig],
  );

  return { address, openPicker, executableChainIds, explorerBase, buildPort };
}
