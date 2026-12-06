import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { switchChainAny, sendTransactionAny, sendViaConnectorProvider, waitForTransactionReceiptAny, type RawProvider } from "../lib/onchain-tx";

function mockProvider(handlers: Record<string, (params?: unknown) => Promise<unknown> | unknown>): {
  provider: RawProvider;
  calls: Array<{ method: string; params?: unknown }>;
} {
  const calls: Array<{ method: string; params?: unknown }> = [];
  const provider: RawProvider = {
    request: async ({ method, params }) => {
      calls.push({ method, params });
      const h = handlers[method];
      if (!h) throw new Error(`unexpected method ${method}`);
      return h(params);
    },
  };
  return { provider, calls };
}

describe("switchChainAny", () => {
  test("uses wagmi when a connector is connected", async () => {
    let wagmiCalled = 0;
    await switchChainAny(
      {
        wagmiConnected: true,
        wagmiSwitch: async (id) => { wagmiCalled = id; },
        rawProvider: undefined,
      },
      8453,
    );
    assert.equal(wagmiCalled, 8453);
  });

  test("falls back to raw wallet_switchEthereumChain with hex chainId", async () => {
    const { provider, calls } = mockProvider({
      wallet_switchEthereumChain: () => null,
    });
    await switchChainAny(
      { wagmiConnected: false, wagmiSwitch: async () => { throw new Error("should not be called"); }, rawProvider: provider },
      8453,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "wallet_switchEthereumChain");
    assert.deepEqual(calls[0]?.params, [{ chainId: "0x2105" }]);
  });

  test("keeps the selected raw provider when wagmi also reports connected", async () => {
    const { provider, calls } = mockProvider({ wallet_switchEthereumChain: () => null });
    let wagmiCalled = false;
    await switchChainAny({
      wagmiConnected: true,
      wagmiSwitch: async () => { wagmiCalled = true; },
      rawProvider: provider,
    }, 8453);
    assert.equal(calls[0]?.method, "wallet_switchEthereumChain");
    assert.equal(wagmiCalled, false);
  });

  test("throws when no provider and wagmi disconnected", async () => {
    await assert.rejects(
      () => switchChainAny(
        { wagmiConnected: false, wagmiSwitch: async () => undefined, rawProvider: undefined },
        1,
      ),
      /No wallet provider available/,
    );
  });

  const reyaAddParams = {
    chainId: "0x6c1",
    chainName: "Reya Network",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://rpc.reya.network"],
  };

  test("falls back to wallet_addEthereumChain on 4902 without retrying the switch", async () => {
    const { provider, calls } = mockProvider({
      wallet_switchEthereumChain: () => {
        throw Object.assign(new Error("Unrecognized chain ID"), { code: 4902 });
      },
      wallet_addEthereumChain: () => null,
    });
    await switchChainAny(
      {
        wagmiConnected: false,
        wagmiSwitch: async () => {},
        rawProvider: provider,
        lookupAddChain: (id) => (id === 1729 ? reyaAddParams : null),
      },
      1729,
    );
    // NO RETRY of wallet_switchEthereumChain after add (KCC lesson).
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.method, "wallet_switchEthereumChain");
    assert.equal(calls[1]?.method, "wallet_addEthereumChain");
    assert.deepEqual(calls[1]?.params, [reyaAddParams]);
  });

  test("handles nested data.originalError.code when falling back to add", async () => {
    const { provider, calls } = mockProvider({
      wallet_switchEthereumChain: () => {
        throw { code: -32603, data: { originalError: { code: 4902 } } };
      },
      wallet_addEthereumChain: () => null,
    });
    await switchChainAny(
      {
        wagmiConnected: false,
        wagmiSwitch: async () => {},
        rawProvider: provider,
        lookupAddChain: () => reyaAddParams,
      },
      1729,
    );
    assert.equal(calls[1]?.method, "wallet_addEthereumChain");
  });

  test("rethrows the switch error when the user rejects it (4001)", async () => {
    const { provider, calls } = mockProvider({
      wallet_switchEthereumChain: () => {
        throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      },
      wallet_addEthereumChain: () => null,
    });
    await assert.rejects(
      () =>
        switchChainAny(
          {
            wagmiConnected: false,
            wagmiSwitch: async () => {},
            rawProvider: provider,
            lookupAddChain: () => reyaAddParams,
          },
          1729,
        ),
      /User rejected/,
    );
    assert.equal(calls.length, 1, "must not call wallet_addEthereumChain on user reject");
  });

  test("rethrows the original error when no add params are available", async () => {
    const { provider, calls } = mockProvider({
      wallet_switchEthereumChain: () => {
        throw Object.assign(new Error("Unrecognized chain ID"), { code: 4902 });
      },
    });
    await assert.rejects(
      () =>
        switchChainAny(
          {
            wagmiConnected: false,
            wagmiSwitch: async () => {},
            rawProvider: provider,
            lookupAddChain: () => null,
          },
          9999999999,
        ),
      /Unrecognized chain ID/,
    );
    assert.equal(calls.length, 1);
  });

  test("rethrows the original switch error when the add also fails", async () => {
    const { provider, calls } = mockProvider({
      wallet_switchEthereumChain: () => {
        throw Object.assign(new Error("Unrecognized chain ID"), { code: 4902 });
      },
      wallet_addEthereumChain: () => {
        throw Object.assign(new Error("add failed"), { code: -32000 });
      },
    });
    await assert.rejects(
      () =>
        switchChainAny(
          {
            wagmiConnected: false,
            wagmiSwitch: async () => {},
            rawProvider: provider,
            lookupAddChain: () => reyaAddParams,
          },
          1729,
        ),
      /Unrecognized chain ID/,
    );
    assert.equal(calls.length, 2);
  });
});

describe("sendTransactionAny", () => {
  const txParams = { to: "0xcontract", value: 1000n, data: "0xdeadbeef" };

  test("uses wagmi sender when connected", async () => {
    const hash = await sendTransactionAny(
      {
        wagmiConnected: true,
        wagmiSend: async () => "0xwagmihash",
        rawProvider: undefined,
        from: "0xwallet",
      },
      txParams,
    );
    assert.equal(hash, "0xwagmihash");
  });

  test("names the chain in the request itself when one is given (raw and wagmi), and not otherwise", async () => {
    const { provider, calls } = mockProvider({ eth_sendTransaction: () => "0xrawhash" });
    const raw = { wagmiConnected: false, wagmiSend: async () => "no", rawProvider: provider, from: "0xWALLET" };
    await sendTransactionAny(raw, { ...txParams, chainId: 8453 });
    assert.equal((calls[0]?.params as Array<Record<string, unknown>>)[0]?.chainId, "0x2105");
    await sendTransactionAny(raw, txParams);
    assert.equal("chainId" in (calls[1]?.params as Array<Record<string, unknown>>)[0]!, false);
    let seen: unknown;
    await sendTransactionAny({ wagmiConnected: true, wagmiSend: async (p) => { seen = p; return "0xh"; }, rawProvider: undefined, from: "0xw" }, { ...txParams, chainId: 8453 });
    assert.equal((seen as { chainId?: number }).chainId, 8453);
  });

  test("falls back to raw eth_sendTransaction with hex-encoded value", async () => {
    const { provider, calls } = mockProvider({
      eth_sendTransaction: () => "0xrawhash",
    });
    const hash = await sendTransactionAny(
      { wagmiConnected: false, wagmiSend: async () => { throw new Error("should not be called"); }, rawProvider: provider, from: "0xWALLET" },
      txParams,
    );
    assert.equal(hash, "0xrawhash");
    assert.equal(calls[0]?.method, "eth_sendTransaction");
    assert.deepEqual(calls[0]?.params, [
      { from: "0xWALLET", to: "0xcontract", value: "0x3e8", data: "0xdeadbeef" },
    ]);
  });

  test("submits through the selected raw provider when wagmi also reports connected", async () => {
    const { provider, calls } = mockProvider({ eth_sendTransaction: () => "0xselected" });
    let wagmiCalled = false;
    const hash = await sendTransactionAny({
      wagmiConnected: true,
      wagmiSend: async () => { wagmiCalled = true; return "0xwagmi"; },
      rawProvider: provider,
      from: "0xwallet",
    }, txParams);
    assert.equal(hash, "0xselected");
    assert.equal(calls[0]?.method, "eth_sendTransaction");
    assert.equal(wagmiCalled, false);
  });

  test("throws when raw provider returns a non-hash", async () => {
    const { provider } = mockProvider({ eth_sendTransaction: () => null });
    await assert.rejects(
      () => sendTransactionAny(
        { wagmiConnected: false, wagmiSend: async () => "x", rawProvider: provider, from: "0xwallet" },
        txParams,
      ),
      /did not return a transaction hash/,
    );
  });

  test("throws when from address missing in raw path", async () => {
    const { provider } = mockProvider({ eth_sendTransaction: () => "0xhash" });
    await assert.rejects(
      () => sendTransactionAny(
        { wagmiConnected: false, wagmiSend: async () => "x", rawProvider: provider, from: null },
        txParams,
      ),
      /Wallet address unavailable/,
    );
  });
});

describe("waitForTransactionReceiptAny", () => {
  test("polls the selected EIP-6963 provider instead of the public client", async () => {
    const { provider, calls } = mockProvider({
      eth_getTransactionReceipt: () => ({ status: "0x1", logs: [] }),
    });
    let publicCalls = 0;
    const receipt = await waitForTransactionReceiptAny(provider, async () => {
      publicCalls += 1;
      return { status: "success", logs: [] };
    }, "0xhash", 100);
    assert.equal(receipt.status, "0x1");
    assert.equal(calls[0]?.method, "eth_getTransactionReceipt");
    assert.equal(publicCalls, 0);
  });

  test("uses a wagmi public client when WalletConnect has no raw provider", async () => {
    const receipt = await waitForTransactionReceiptAny(undefined, async (hash, timeout) => {
      assert.equal(hash, "0xhash");
      assert.equal(timeout, 60_000);
      return { status: "success", logs: [] };
    }, "0xhash", 60_000);
    assert.equal(receipt.status, "0x1");
  });
});

describe("sendViaConnectorProvider", () => {
  const params = { to: "0x000000000000000000000000000000000000dEaD", value: 1n, data: "0x", chainId: 8453 };
  test("writes from and chainId in the request the connector's provider receives", async () => {
    const seen: unknown[] = [];
    const provider = { request: async (a: { method: string; params?: unknown[] }) => { seen.push(a); return "0x" + "ab".repeat(32); } };
    const hash = await sendViaConnectorProvider(async () => provider, "0x00000000000000000000000000000000000000aa", params);
    assert.equal(hash, "0x" + "ab".repeat(32));
    const tx = (seen[0] as { method: string; params: Array<Record<string, string>> }).params[0]!;
    assert.equal(tx.from, "0x00000000000000000000000000000000000000aa");
    assert.equal(tx.chainId, "0x2105");
  });
  test("a provider that cannot be obtained sends nothing and says so", async () => {
    await assert.rejects(sendViaConnectorProvider(async () => { throw new Error("no provider"); }, "0xaa", params), /reconnect your wallet/);
    await assert.rejects(sendViaConnectorProvider(async () => null, "0xaa", params), /reconnect your wallet/);
    await assert.rejects(sendViaConnectorProvider(async () => ({}), "0xaa", params), /reconnect your wallet/);
  });
});
