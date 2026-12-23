import { expect, test, type Page } from "@playwright/test";

import { relayOrderId } from "../../../packages/shared/src/bridge-relay-order";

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
const REQUEST_ID = "0x" + "12".repeat(32);

const pad = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const depositNative = (depositor: string, id: string) => `0x49290c1c${pad(depositor)}${pad(id)}`;
const depositErc20 = (depositor: string, token: string, amount: bigint, id: string) => `0xe8017952${pad(depositor)}${pad(token)}${pad(amount.toString(16))}${pad(id)}`;

const FILL = "0x000000000000000000000000b92fe925dc43a0ecde6c8b1a2709c170ec4fff4f";
// The guard wants an order open for at least two minutes and at most a day: one hour from the start of the run, fixed so that
// the ids computed for the expectations are the ones of the quotes.
const ORDER_DEADLINE = Math.floor(Date.now() / 1000) + 3600;

/** The order Relay would commit to for this route (its hash is pinned against Relay's SDK in packages/shared). */
function orderFor(fromToken: string, toToken: string, amount: string) {
  const dl = ORDER_DEADLINE;
  const orderData = {
    version: "v1",
    solverChainId: "base",
    solver: "0xf70da97812cb96acdf810712aa562db8dfa3dbef",
    salt: "0x" + "11".repeat(32),
    inputs: [{ payment: { chainId: "base", currency: fromToken, amount, weight: "1" }, refunds: [{ chainId: "base", recipient: USER, currency: fromToken, minimumAmount: "0", deadline: dl, extraData: FILL }, { chainId: "arbitrum", recipient: USER, currency: toToken, minimumAmount: "0", deadline: dl, extraData: FILL }] }],
    output: { chainId: "arbitrum", payments: [{ recipient: USER, currency: toToken, minimumAmount: fromToken === NATIVE ? "9873720000000000" : "9800000", expectedAmount: fromToken === NATIVE ? "9972750000000000" : "9990000" }], calls: [], deadline: dl, extraData: FILL },
    fees: [],
  };
  return { orderId: relayOrderId(orderData)!, orderData };
}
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
    { address: NATIVE, symbol: "ETH", decimals: 18, native: true, verified: true },
    { address: chainId === 8453 ? USDC_BASE : USDC_ARB, symbol: "USDC", decimals: 6, native: false, verified: true },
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
    const order = orderFor(body.fromToken, native ? NATIVE : USDC_ARB, body.amountRaw);
    const step = (id: string, to: string, data: string, value: string) => ({ id, kind: "transaction", items: 1, depositAddress: false, tx: { to, data, value, chainId: 8453 } });
    return {
      provider: "relay",
      requestId: order.orderId,
      relayOrder: order,
      tool: "relay",
      fromChainId: 8453,
      toChainId: 42161,
      fromToken: body.fromToken,
      toToken: native ? NATIVE : USDC_ARB,
      amountRaw: body.amountRaw,
      user: USER,
      recipient: USER,
      toAmountRaw: native ? "9972750000000000" : "9990000",
      toAmountMinRaw: native ? "9873720000000000" : "9800000",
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
        ? [step("deposit", tx.to ?? DEPOSITORY, tx.data ?? depositNative(USER, order.orderId), tx.value ?? amount.toString())]
        : [step("approve", body.fromToken, approve(DEPOSITORY, amount), "0"), step("deposit", tx.to ?? DEPOSITORY, tx.data ?? depositErc20(USER, body.fromToken, amount, order.orderId), tx.value ?? "0")],
      preparedAt: Date.now(),
      ...over,
    };
  };
}

type TamperableOrder = { output: { payments: Array<{ recipient: string; minimumAmount: string }> } };
function withTamperedOrder(body: { fromToken: string; amountRaw: string }, change: (o: TamperableOrder) => void) {
  const p = relayPrepared()(body) as { relayOrder: { orderId: string; orderData: TamperableOrder }; steps: Array<{ id: string; tx: { data: string } }> };
  const order = structuredClone(p.relayOrder);
  change(order.orderData);
  order.orderId = relayOrderId(order.orderData as never)!;
  const steps = p.steps.map((st) => (st.id === "deposit" ? { ...st, tx: { ...st.tx, data: st.tx.data.slice(0, -64) + pad(order.orderId) } } : st));
  return { ...p, relayOrder: order, steps };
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
    expect(txs[0]).toEqual({ from: USER, to: DEPOSITORY, chainId: "0x2105", value: "0x" + (10n ** 16n).toString(16), data: depositNative(USER, orderFor(NATIVE, NATIVE, (10n ** 16n).toString()).orderId) });
    expect(Object.keys(txs[0]!).sort()).toEqual(["chainId", "data", "from", "to", "value"]);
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
    const summary = page.getByLabel("Bridge summary");
    // a minimum WCORE cannot bound itself: nothing can be signed before the user ticks it, shown in clear
    const confirmButton = summary.getByRole("button", { name: "Confirm and sign in wallet" });
    await expect(summary.getByTestId("min-unverified")).toBeVisible();
    await expect(confirmButton).toBeDisabled();
    expect(await sentTxs(page)).toHaveLength(0);
    await summary.getByRole("checkbox").check();
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();
    await expect(page.getByText("Sent. Tracking it below.")).toBeVisible();
    const txs = await sentTxs(page);
    expect(txs.map((t) => [t?.to, t?.data])).toEqual([
      [USDC_BASE, approve(DEPOSITORY, 10_000_000n)],
      [DEPOSITORY, depositErc20(USER, USDC_BASE, 10_000_000n, orderFor(USDC_BASE, USDC_ARB, "10000000").orderId)],
    ]);
  });

  const hostile: Array<[string, NonNullable<Scenario["prepared"]>]> = [
    ["another contract", relayPrepared({}, { to: EVIL })],
    ["another depositor", relayPrepared({}, { data: depositNative(EVIL, orderFor(NATIVE, NATIVE, (10n ** 16n).toString()).orderId) })],
    ["more native value than the amount", relayPrepared({}, { value: (2n * 10n ** 16n).toString() })],
    ["another recipient", relayPrepared({ recipient: EVIL })],
    // the server tampers with the order AND puts its new hash in the deposit: only the check of the order itself catches it
    ["an order that pays someone else", (body) => withTamperedOrder(body, (o) => { o.output.payments[0]!.recipient = EVIL; })],
    ["an order with a lower guaranteed minimum than shown", (body) => withTamperedOrder(body, (o) => { o.output.payments[0]!.minimumAmount = "1"; })],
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
