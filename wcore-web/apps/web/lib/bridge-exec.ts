import {
  buildAllowanceData,
  buildApproveData,
  checkPrepared,
  checkWalletChain,
  GUARD_MESSAGES,
  lower,
  type BridgeQuoteRequest,
  type PreparedBridge,
} from "@wcore/shared";

/**
 * Bridge lot 2, the part that talks to the wallet. Everything it may ask the wallet to sign is built or re-checked here:
 * WCORE's own `approve(listed contract, exact amount)` and the single provider transaction that passed `checkPrepared`.
 * The wallet chain and account are read again before every send. The wallet estimates gas itself: no gas field is forwarded.
 */
export interface BridgeWalletPort {
  /** Account the wallet reports now (`eth_accounts`). */
  readAccount(): Promise<string | null>;
  /** Chain the wallet reports now (`eth_chainId`). */
  readChainId(): Promise<number | null>;
  switchChain(chainId: number): Promise<void>;
  /** Sends one transaction. Only `to`, `value` and `data` exist: nothing else can be forwarded. */
  send(tx: { to: string; value: bigint; data: string }): Promise<string>;
  /** `eth_call` on the departure chain. */
  call(tx: { to: string; data: string }): Promise<string>;
  /** Rejects when the node would revert the transaction. */
  estimate(tx: { from: string; to: string; value: bigint; data: string }): Promise<void>;
  waitReceipt(hash: string): Promise<"success" | "reverted">;
}

export type ExecStage = "check" | "switch" | "approve" | "estimate" | "send" | "confirm";
export type ExecEvent = { type: "switching" | "approving" | "approved" | "sending" | "sent" | "confirmed"; hash?: string };

export type ExecuteResult =
  | { ok: true; txHash: string; approvalHashes: string[]; /** false: sent, but the receipt could not be read (timeout, node error): not a success yet. */ confirmed: boolean }
  | { ok: false; stage: ExecStage; reasons: string[]; approvalHashes: string[]; txHash?: string };

export interface ExecuteArgs {
  prepared: PreparedBridge;
  request: BridgeQuoteRequest;
  port: BridgeWalletPort;
  executableChainIds: ReadonlySet<number>;
  /** Minimum received the user last confirmed: a lower one needs a new confirmation. */
  confirmedMinRaw?: string | null;
  /** Reads the execution flag from the API right now. A failed read counts as "off". */
  readFlag: () => Promise<boolean>;
  onEvent?: (event: ExecEvent) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const MESSAGES: Record<string, string> = {
  ...GUARD_MESSAGES,
  wallet_account: "Your wallet account changed: reconnect and start again",
  min_unconfirmed: "The minimum you receive was not confirmed: WCORE cannot check it on its own for this route",
  min_lowered: "The minimum you receive went down: check the new summary",
  allowance: "The authorization could not be read or did not take effect",
  estimate_failed: "Your wallet could not estimate this transaction, it would probably fail",
  rejected: "Cancelled in your wallet",
  reverted: "The transaction failed on the chain",
  wallet_error: "Your wallet refused or could not send the transaction",
};

export function describeReasons(reasons: readonly string[]): string[] {
  return reasons.map((code) => MESSAGES[code] ?? code);
}

const isRejection = (error: unknown): boolean => {
  const e = error as { code?: unknown; message?: unknown } | null;
  return e?.code === 4001 || e?.code === "ACTION_REJECTED" || /user (rejected|denied)|rejected the request/i.test(String(e?.message ?? ""));
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const WORD = /^0x[0-9a-fA-F]{64}$/;

export async function executeBridge(a: ExecuteArgs): Promise<ExecuteResult> {
  const { prepared, request, port } = a;
  const approvalHashes: string[] = [];
  const fail = (stage: ExecStage, reasons: string[], txHash?: string): ExecuteResult => ({ ok: false, stage, reasons, approvalHashes, ...(txHash ? { txHash } : {}) });
  const emit = (event: ExecEvent) => a.onEvent?.(event);
  const sleep = a.sleep ?? defaultSleep;
  const context = (account: string, walletChainId: number | null) => ({
    walletAddress: account,
    walletChainId,
    executableChainIds: a.executableChainIds,
    request,
    confirmedMinRaw: a.confirmedMinRaw ?? null,
    now: a.now?.(),
  });

  /** The kill switch is read again before the first wallet request and before every send. */
  const flagOn = async (): Promise<boolean> => (await a.readFlag().catch(() => false)) === true;
  if (!(await flagOn())) return fail("check", ["disabled"]);
  const account = await port.readAccount().catch(() => null);
  if (!account || lower(account) !== lower(prepared.user)) return fail("check", ["wallet_account"]);

  // 1. Everything but the wallet chain, before the wallet is asked for anything.
  const first = checkPrepared(prepared, context(account, null));
  if (!first.ok) return fail("check", first.reasons);
  const { plan } = first;
  if (plan.minLowered) return fail("check", ["min_lowered"]);
  // WCORE could not bound this minimum itself: it signs only what the user confirmed in clear (the summary shows it).
  // Only a plain decimal above zero counts as a confirmation ("0", "-5", "1e3", "" and non-strings are not).
  const confirmedMin = typeof a.confirmedMinRaw === "string" && /^[1-9][0-9]*$/.test(a.confirmedMinRaw) ? BigInt(a.confirmedMinRaw) : null;
  if (!plan.minVerified && (confirmedMin === null || BigInt(prepared.toAmountMinRaw) < confirmedMin)) return fail("check", ["min_unconfirmed"]);

  // 2. The wallet on the departure chain, read back from the wallet itself.
  const onChain = async () => checkWalletChain(await port.readChainId().catch(() => null), request.fromChainId);
  if (!(await onChain())) {
    emit({ type: "switching" });
    try {
      await port.switchChain(request.fromChainId);
    } catch (error) {
      return fail("switch", [isRejection(error) ? "rejected" : "wallet_chain"]);
    }
    let settled = false;
    for (let i = 0; i < 12 && !settled; i++) {
      settled = await onChain();
      if (!settled) await sleep(250);
    }
    if (!settled) return fail("switch", ["wallet_chain"]);
  }

  /** Right before each send: same account, same chain. */
  const drift = async (): Promise<"wallet_account" | "wallet_chain" | null> => {
    const now = await port.readAccount().catch(() => null);
    if (now === null || lower(now) !== lower(account)) return "wallet_account";
    return (await onChain()) ? null : "wallet_chain";
  };

  const sendAndWait = async (stage: ExecStage, tx: { to: string; value: bigint; data: string }, hook: "approving" | "sending"): Promise<{ hash: string } | { error: ExecuteResult }> => {
    if (!(await flagOn())) return { error: fail(stage, ["disabled"]) };
    const moved = await drift();
    if (moved) return { error: fail(stage, [moved]) };
    emit({ type: hook });
    let hash: string;
    try {
      hash = await port.send(tx);
    } catch (error) {
      return { error: fail(stage, [isRejection(error) ? "rejected" : "wallet_error"]) };
    }
    emit({ type: hook === "approving" ? "approved" : "sent", hash });
    return { hash };
  };

  // 3. WCORE's own approval: the listed contract, the exact amount, nothing already in place is repeated.
  if (plan.approve) {
    const { token, spender, amountRaw } = plan.approve;
    const amount = BigInt(amountRaw);
    const readAllowance = async (): Promise<bigint | null> => {
      try {
        const word = await port.call({ to: token, data: buildAllowanceData(account, spender) });
        return WORD.test(word) ? BigInt(word) : null;
      } catch {
        return null;
      }
    };
    const moved = await drift();
    if (moved) return fail("check", [moved]);
    const allowance = await readAllowance();
    if (allowance === null) return fail("approve", ["allowance"]);
    if (allowance < amount) {
      // Some tokens (USDT) refuse a new non-zero allowance over a non-zero one: reset first, only in that case.
      let reset = false;
      if (allowance > 0n) {
        try {
          await port.estimate({ from: account, to: token, value: 0n, data: buildApproveData(spender, amount) });
        } catch {
          reset = true;
        }
      }
      for (const value of reset ? [0n, amount] : [amount]) {
        const sent = await sendAndWait("approve", { to: token, value: 0n, data: buildApproveData(spender, value) }, "approving");
        if ("error" in sent) return sent.error;
        approvalHashes.push(sent.hash);
        const receipt = await port.waitReceipt(sent.hash).catch(() => "reverted" as const);
        if (receipt !== "success") return fail("approve", ["reverted"], sent.hash);
      }
      const after = await readAllowance();
      if (after === null || after < amount) return fail("approve", ["allowance"]);
    }
  }

  // 4. The transaction. The wallet's node must accept it; the check runs once more with the chain read just now.
  const bridge = { to: plan.bridge.to, value: BigInt(plan.bridge.value), data: plan.bridge.data };
  const movedBefore = await drift();
  if (movedBefore) return fail("check", [movedBefore]);
  try {
    await port.estimate({ from: account, ...bridge });
  } catch {
    return fail("estimate", ["estimate_failed"]);
  }
  // The account is read again for this last check, not taken from the start.
  const accountNow = await port.readAccount().catch(() => null);
  if (!accountNow || lower(accountNow) !== lower(account)) return fail("check", ["wallet_account"]);
  const last = checkPrepared(prepared, context(accountNow, await port.readChainId().catch(() => null)));
  if (!last.ok) return fail("check", last.reasons);
  const sent = await sendAndWait("send", bridge, "sending");
  if ("error" in sent) return sent.error;
  // A receipt that cannot be read (timeout, node error) is not a success: the transaction was sent, so it is reported as such.
  const receipt = await port.waitReceipt(sent.hash).catch(() => null);
  if (receipt === "reverted") return fail("confirm", ["reverted"], sent.hash);
  if (receipt !== "success") return { ok: true, txHash: sent.hash, approvalHashes, confirmed: false };
  emit({ type: "confirmed", hash: sent.hash });
  return { ok: true, txHash: sent.hash, approvalHashes, confirmed: true };
}
