import { expect, test, type Page } from "@playwright/test";

// Bridge lot 2, mocked end to end: a fake EIP-1193 wallet that records everything it is asked to send, and a mocked API.
// The API address is baked into the Next.js build (see critical-flows.spec.ts).
const API = process.env.E2E_API_URL ?? "http://127.0.0.1:4000";
const WEB = process.env.E2E_WEB_URL ?? "http://localhost:3000";
const USER = "0x1234567890123456789012345678901234567890";
const NATIVE = "0x0000000000000000000000000000000000000000";
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const USDC_ARB = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
// Relay's canonical depository on Base: it is on the frozen list (packages/shared/src/bridge-contracts.ts).
const DEPOSITORY = "0x4cd00e387622c35bddb9b4c962c136462338bc31";
const EVIL = "0x000000000000000000000000000000000000beef";
const ORDER_ID = "3510d0e6ff1a735c61d17a13982817abfc8b45e4036f6c7302c6b19a9be53f67";
const REQUEST_ID = "0x" + "12".repeat(32);

const pad = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const depositNative = (depositor: string) => `0x49290c1c${pad(depositor)}${ORDER_ID}`;
const depositErc20 = (depositor: string, token: string, amount: bigint) => `0xe8017952${pad(depositor)}${pad(token)}${pad(amount.toString(16))}${ORDER_ID}`;
const approve = (spender: string, amount: bigint) => `0x095ea7b3${pad(spender)}${pad(amount.toString(16))}`;

interface SentRequest { method: string; params?: Array<Record<string, string>> }

async function installWallet(page: Page, chainId: string) {
  await page.addInitScript(
    ({ address, startChain }) => {
      const w = window as unknown as { __sent: SentRequest[]; __allowance: string };
      w.__sent = [];
      w.__allowance = "0x0";
      let chain = startChain;
      let counter = 0;
      let connected = false;
      const provider = {
        isMetaMask: true,
        on() {},
        removeListener() {},
        async request(args: SentRequest) {
          switch (args.method) {
            case "eth_chainId": return chain;
            // Not connected until the page asks: the connection then goes through the wallet picker (raw EIP-6963 provider).
            case "eth_accounts": return connected ? [address] : [];
            case "eth_requestAccounts": connected = true; return [address];
            case "personal_sign": return "0x" + "a".repeat(130);
            case "wallet_switchEthereumChain": chain = (args.params![0] as Record<string, string>).chainId!; return null;
            case "eth_call": return "0x" + BigInt(w.__allowance).toString(16).padStart(64, "0");
            case "eth_estimateGas": return "0x5208";
            case "eth_sendTransaction": {
              w.__sent.push(args);
              const tx = (args.params![0] as Record<string, string>);
              // a recorded approve moves the allowance the way a token would
              if (tx.data?.startsWith("0x095ea7b3")) w.__allowance = "0x" + tx.data.slice(-64);
              counter += 1;
              return "0x" + counter.toString(16).padStart(64, "0");
            }
            case "eth_getTransactionReceipt": return { status: "0x1", logs: [] };
            default: return null;
          }
        },
      };
      Object.defineProperty(window, "ethereum", { value: provider, configurable: true });
      const announce = () =>
        window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "wcore-e2e-wallet", name: "MetaMask E2E", icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>", rdns: "io.metamask.e2e" }, provider } }));
      window.addEventListener("eip6963:requestProvider", announce);
      queueMicrotask(announce);
    },
    { address: USER, startChain: chainId },
  );
}

const chains = [
  { key: "ARBITRUM", chainId: 42161, name: "Arbitrum", lifi: false, relaySlug: "arbitrum", gaszip: false, officialBridge: null },
  { key: "BASE", chainId: 8453, name: "Base", lifi: false, relaySlug: "base", gaszip: false, officialBridge: null },
];
const tokensOf = (chainId: number) => ({
  tokens: [
    { address: NATIVE, symbol: "ETH", decimals: 18, native: true },
    { address: chainId === 8453 ? USDC_BASE : USDC_ARB, symbol: "USDC", decimals: 6, native: false },
  ],
});

interface Scenario {
  executionEnabled: boolean;
  /** Builds the prepared quote the API answers with. */
  prepared?: (body: { fromToken: string; amountRaw: string }) => Record<string, unknown>;
  prepareCalls: number;
  status: string;
}

async function mockApi(page: Page, scenario: Scenario) {
  await page.route(`${API}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/api/auth/nonce") return route.fulfill({ json: { nonce: "nonce-e2e", message: `WCORE Login\n\nWallet: ${USER}\nNonce: nonce-e2e` } });
    if (path === "/api/auth/login") return route.fulfill({ json: { user: { id: "user-e2e", address: USER } } });
    if (path === "/api/auth/me") return route.fulfill({ json: { id: "user-e2e", address: USER, score: 0, gmStreak: 0, longestStreak: 0, breakdown: { offChain: { days: 0, points: 0, detail: "" }, onChain: { count: 0, points: 0, detail: "" }, perChain: [], quests: [], questPts: 0 } } });
    if (path === "/api/bridge/config") return route.fulfill({ json: { executionEnabled: scenario.executionEnabled } });
    if (path === "/api/bridge/chains") return route.fulfill({ json: { chains, stale: [] } });
    if (path === "/api/bridge/tokens") return route.fulfill({ json: tokensOf(Number(url.searchParams.get("chainId"))) });
    if (path === "/api/bridge/quotes") {
      return route.fulfill({
        json: {
          results: [
            { provider: "lifi", status: "no_route", routes: [] },
            { provider: "relay", status: "ok", routes: [{ provider: "relay", routeId: REQUEST_ID, tool: "relay", toAmountRaw: "9990000", toAmountMinRaw: "9800000", fees: [], gasUsd: 0.01, etaSec: 5 }] },
          ],
        },
      });
    }
    if (path === "/api/bridge/prepare") {
      scenario.prepareCalls += 1;
      const body = route.request().postDataJSON() as { fromToken: string; amountRaw: string; user: string };
      return route.fulfill({ json: { status: "ok", prepared: scenario.prepared!(body) } });
    }
    if (path === "/api/bridge/status") return route.fulfill({ json: { state: scenario.status, destTxHash: scenario.status === "completed" ? "0x" + "cd".repeat(32) : null } });
    return route.fulfill({ json: {} });
  });
}

/** What the API's `/prepare` returns for a Relay route Base -> Arbitrum. */
function relayPrepared(over: Record<string, unknown> = {}, tx: { to?: string; data?: string; value?: string } = {}) {
  return (body: { fromToken: string; amountRaw: string }) => {
    const native = body.fromToken === NATIVE;
    const amount = BigInt(body.amountRaw);
    const step = (id: string, to: string, data: string, value: string) => ({ id, kind: "transaction", items: 1, depositAddress: false, tx: { to, data, value, chainId: 8453 } });
    return {
      provider: "relay",
      requestId: REQUEST_ID,
      tool: "relay",
      fromChainId: 8453,
      toChainId: 42161,
      fromToken: body.fromToken,
      toToken: native ? NATIVE : USDC_ARB,
      amountRaw: body.amountRaw,
      user: USER,
      recipient: USER,
      toAmountRaw: "9990000",
      toAmountMinRaw: "9800000",
      etaSec: 5,
      fees: [],
      wcoreFee: null,
      announcedNativeFeeRaw: "0",
      nativePriceUsd: 3000,
      nativeDecimals: 18,
      includedFeesRaw: "0",
      approvalAddress: null,
      includedSteps: null,
      steps: native
        ? [step("deposit", tx.to ?? DEPOSITORY, tx.data ?? depositNative(USER), tx.value ?? amount.toString())]
        : [step("approve", body.fromToken, approve(DEPOSITORY, amount), "0"), step("deposit", tx.to ?? DEPOSITORY, tx.data ?? depositErc20(USER, body.fromToken, amount), tx.value ?? "0")],
      preparedAt: Date.now(),
      ...over,
    };
  };
}

async function openRoute(page: Page, token: "ETH" | "USDC", amount: string) {
  await page.goto(`${WEB}/bridge`);
  await expect(page.getByLabel("From chain", { exact: true })).toBeVisible();
  await page.getByLabel("From chain", { exact: true }).selectOption("8453");
  await page.getByLabel("To chain", { exact: true }).selectOption("42161");
  await page.getByLabel("From token", { exact: true }).selectOption({ label: token === "ETH" ? "ETH (native)" : token });
  await page.getByLabel("To token", { exact: true }).selectOption({ label: token === "ETH" ? "ETH (native)" : token });
  await page.getByLabel("Amount", { exact: true }).fill(amount);
  await page.getByRole("button", { name: "Get quotes" }).click();
  await expect(page.getByText("You receive about")).toBeVisible();
}

async function connect(page: Page) {
  // The page may already have picked the injected wallet up again; otherwise connect through the picker.
  const connectButton = page.getByRole("button", { name: "Connect wallet to bridge here" });
  if (await connectButton.isVisible({ timeout: 3000 }).catch(() => false)) {
    await connectButton.click();
    const option = page.getByRole("button", { name: /MetaMask E2E/ });
    if (await option.isVisible({ timeout: 2000 }).catch(() => false)) await option.click();
  }
  await expect(page.getByRole("button", { name: "Bridge with WCORE" })).toBeVisible();
}

const sentTxs = (page: Page) => page.evaluate(() => (window as unknown as { __sent: SentRequest[] }).__sent.map((r) => r.params![0]));

test.describe("bridge execution (mocked wallet and API)", () => {
  test("switched off: nothing about execution is shown", async ({ page }) => {
    await installWallet(page, "0x2105");
    await mockApi(page, { executionEnabled: false, prepareCalls: 0, status: "pending" });
    await openRoute(page, "ETH", "0.01");
    await expect(page.getByText("Quotes only: nothing is signed here.")).toBeVisible();
    await expect(page.getByRole("button", { name: /Bridge with WCORE|Connect wallet to bridge here/ })).toHaveCount(0);
    await expect(page.getByText("Your bridges")).toHaveCount(0);
  });

  test("a native route: summary, one signature, tracking until the provider confirms", async ({ page }) => {
    const scenario: Scenario = { executionEnabled: true, prepareCalls: 0, status: "pending", prepared: relayPrepared() };
    await installWallet(page, "0x1"); // the wallet starts on another chain: it must be switched
    await mockApi(page, scenario);
    await openRoute(page, "ETH", "0.01");
    await connect(page);
    await page.getByRole("button", { name: "Bridge with WCORE" }).click();
    const summary = page.getByLabel("Bridge summary");
    await expect(summary.getByText("Minimum received", { exact: true })).toBeVisible();
    await expect(summary.getByText(/0x1234…7890 \(your wallet\)/)).toBeVisible();
    await expect(summary.getByText(/cannot prove the destination address/)).toBeVisible();
    // nothing is signed before the confirmation
    expect(await sentTxs(page)).toHaveLength(0);
    await summary.getByRole("button", { name: "Confirm and sign in wallet" }).click();
    await expect(page.getByText("Sent. Tracking it below.")).toBeVisible();
    const txs = await sentTxs(page);
    expect(txs).toHaveLength(1);
    expect(txs[0]).toEqual({ from: USER, to: DEPOSITORY, value: "0x" + (10n ** 16n).toString(16), data: depositNative(USER) });
    expect(Object.keys(txs[0]!).sort()).toEqual(["data", "from", "to", "value"]);
    await expect(page.getByText("In progress")).toBeVisible();
    // the provider confirms: only then "Completed"
    scenario.status = "completed";
    await page.reload();
    await expect(page.getByText("Your bridges")).toBeVisible();
    await expect(page.getByText("Completed")).toBeVisible({ timeout: 30_000 });
  });

  test("a token route: WCORE's own exact authorization, then the deposit", async ({ page }) => {
    await installWallet(page, "0x2105");
    await mockApi(page, { executionEnabled: true, prepareCalls: 0, status: "pending", prepared: relayPrepared() });
    await openRoute(page, "USDC", "10");
    await connect(page);
    await page.getByRole("button", { name: "Bridge with WCORE" }).click();
    await page.getByLabel("Bridge summary").getByRole("button", { name: "Confirm and sign in wallet" }).click();
    await expect(page.getByText("Sent. Tracking it below.")).toBeVisible();
    const txs = await sentTxs(page);
    expect(txs.map((t) => [t?.to, t?.data])).toEqual([
      [USDC_BASE, approve(DEPOSITORY, 10_000_000n)],
      [DEPOSITORY, depositErc20(USER, USDC_BASE, 10_000_000n)],
    ]);
  });

  const hostile: Array<[string, NonNullable<Scenario["prepared"]>]> = [
    ["another contract", relayPrepared({}, { to: EVIL })],
    ["another depositor", relayPrepared({}, { data: depositNative(EVIL) })],
    ["more native value than the amount", relayPrepared({}, { value: (2n * 10n ** 16n).toString() })],
    ["another recipient", relayPrepared({ recipient: EVIL })],
    ["one step too many", (body) => { const p = relayPrepared()(body) as { steps: unknown[] }; return { ...p, steps: [...p.steps, ...p.steps] }; }],
  ];
  for (const [name, prepared] of hostile) {
    test(`hostile prepared quote (${name}): no signature, the links stay`, async ({ page }) => {
      await installWallet(page, "0x2105");
      await mockApi(page, { executionEnabled: true, prepareCalls: 0, status: "pending", prepared });
      await openRoute(page, "ETH", "0.01");
      await connect(page);
      await page.getByRole("button", { name: "Bridge with WCORE" }).click();
      await page.getByLabel("Bridge summary").getByRole("button", { name: "Confirm and sign in wallet" }).click();
      await expect(page.getByText("Not sent from WCORE")).toBeVisible();
      await expect(page.getByText("Open on Relay").first()).toBeVisible();
      expect(await sentTxs(page)).toHaveLength(0);
    });
  }

  test("the API answering that execution is off blocks the attempt", async ({ page }) => {
    await installWallet(page, "0x2105");
    await mockApi(page, { executionEnabled: true, prepareCalls: 0, status: "pending", prepared: relayPrepared() });
    await page.route(`${API}/api/bridge/prepare`, (route) => route.fulfill({ status: 404, json: { error: "execution_disabled" } }));
    await openRoute(page, "ETH", "0.01");
    await connect(page);
    await page.getByRole("button", { name: "Bridge with WCORE" }).click();
    await expect(page.getByText("Bridging from WCORE is not available right now")).toBeVisible();
    expect(await sentTxs(page)).toHaveLength(0);
  });
});
