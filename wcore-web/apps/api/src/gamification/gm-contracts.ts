import { createTtlCache } from "./ttl-cache.js";
import { readBoundedJson } from "@wcore/core";
import { firstAccepted, signalWithTimeout } from "../lib/first-accepted.js";
import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@wcore/db";
import { canonicalChainKey, getFactory, GM_HISTORICAL_FACTORIES } from "@wcore/shared";
import type { GmHelpersDeps } from "./gm-helpers.js";
import { createGmHelpers } from "./gm-helpers.js";
import { GM_DEPLOY_FEE_USD, isBelowAnnounced } from "./gm-tip.js";

/** A contract registered from then on is offered to others once its deployment is verified; those before stay as they are. */
const DEPLOY_VERIFIED_SINCE = new Date("2026-12-23T16:00:00Z");

const DISABLED_GM_CONTRACTS = new Set([
  "base:0x4622e578ca79864dd475cc241e623e2ba556fb1b",
]);

type GmContractResponse = {
  id: string;
  chainKey: string;
  contractAddress: string;
  creatorBalance: string;
  platformBalance: string;
  role?: string;
  [key: string]: unknown;
};

type GmRandomContract = {
  id: string;
  chainKey: string;
  contractAddress: string;
  creatorAddress?: string | null;
};

type GmContractAddress = {
  chainKey: string;
  contractAddress: string;
};

type DeployReceipt = {
  to?: string | null;
  status?: string | null;
  logs?: Array<{ address?: string | null; topics?: string[] }>;
};

function addressFromTopic(topic: string | undefined): string | null {
  if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  const address = `0x${topic.slice(26)}`.toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(address) ? address : null;
}

export function findVerifiedDeployedContract(receipt: DeployReceipt, factoryAddress: string, eventSig: string, expectedCreator: string): string | null {
  const factory = factoryAddress.toLowerCase();
  const creator = expectedCreator.toLowerCase();
  if (receipt.status !== "0x1") return null;
  if (receipt.to?.toLowerCase() !== factory) return null;

  for (const log of receipt.logs ?? []) {
    const topics = log.topics ?? [];
    if (log.address && log.address.toLowerCase() !== factory) continue;
    if (topics[0]?.toLowerCase() !== eventSig.toLowerCase()) continue;
    if (addressFromTopic(topics[2]) !== creator) continue;
    return addressFromTopic(topics[1]);
  }
  return null;
}

function maxBalance(a: string, b: string): string {
  try {
    return BigInt(a || "0") >= BigInt(b || "0") ? a : b;
  } catch {
    return a || b || "0";
  }
}

function hasWithdrawableBalance(value: string): boolean {
  try {
    return BigInt(value || "0") > 0n;
  } catch {
    return false;
  }
}

export function prepareMyContractsResponse(contracts: GmContractResponse[], isPlatformOwner: boolean): GmContractResponse[] {
  const byContract = new Map<string, GmContractResponse>();

  for (const contract of contracts) {
    const chainKey = contract.chainKey.toLowerCase();
    const contractAddress = contract.contractAddress.toLowerCase();
    const key = `${chainKey}:${contractAddress}`;
    const normalized = { ...contract, chainKey, contractAddress };
    const existing = byContract.get(key);

    if (!existing) {
      byContract.set(key, normalized);
      continue;
    }

    const creatorEntry = existing.role !== "platform" ? existing : normalized.role !== "platform" ? normalized : existing;
    byContract.set(key, {
      ...existing,
      ...creatorEntry,
      chainKey,
      contractAddress,
      role: creatorEntry.role,
      creatorBalance: maxBalance(existing.creatorBalance, normalized.creatorBalance),
      platformBalance: maxBalance(existing.platformBalance, normalized.platformBalance),
    });
  }

  return Array.from(byContract.values()).filter((contract) => {
    if (!isPlatformOwner || contract.role !== "platform") return true;
    return hasWithdrawableBalance(contract.platformBalance);
  });
}

export function filterUnusedGmContracts<T extends GmRandomContract>(contracts: T[], usedContractIds: Set<string>): T[] {
  return contracts.filter((contract) => !usedContractIds.has(contract.id));
}

export function filterDisabledGmContracts<T extends GmContractAddress>(contracts: T[]): T[] {
  return contracts.filter((contract) => !DISABLED_GM_CONTRACTS.has(`${contract.chainKey.toLowerCase()}:${contract.contractAddress.toLowerCase()}`));
}

// A chain can be halted (removed from the app, factory retired) while its rows
// stay in `gm_contracts` forever — nothing cascades a delete. `/api/gm/random`
// then hands the frontend a chainKey the GM stack cannot act on, and
// getGmChainId() throws "GM not supported on <chain>. Factory not deployed yet."
// in the user's face (header GM → On-chain, no chain filter). The DB is the
// only place that still remembers those chains, so the guard belongs here:
// GM_FACTORIES is the single source of truth for "GM is possible on this chain".
export function filterUnsupportedGmChains<T extends GmContractAddress>(contracts: T[]): T[] {
  return contracts.filter((contract) => Boolean(getFactory(contract.chainKey)));
}

export function pickCreatorContractsFirst<T extends GmRandomContract>(contracts: T[], userAddress: string): T[] {
  const normalized = userAddress.trim().toLowerCase();
  if (!normalized) return contracts;
  const mine = contracts.filter((contract) => contract.creatorAddress?.toLowerCase() === normalized);
  return mine.length > 0 ? mine : contracts;
}

/** Each creator has one chance per chain, however many contracts they deployed there. */
function pickFairly<T extends GmRandomContract>(contracts: T[]): T {
  const oneOf = <V>(values: V[]): V => values[Math.floor(Math.random() * values.length)]!;
  const groups = new Map<string, T[]>();
  for (const contract of contracts) {
    const key = `${contract.chainKey}:${contract.creatorAddress ?? ""}`.toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), contract]);
  }
  return oneOf(oneOf([...groups.values()]));
}

// True when a chainKey belongs to a retired chain (preserved for read-only history).
export function isHistoricalChainKey(chainKey: string): boolean {
  return Object.prototype.hasOwnProperty.call(GM_HISTORICAL_FACTORIES, chainKey.trim().toLowerCase());
}

// Keep only the contracts that sit on retired chains. Case-insensitive because
// gm_contracts rows may hold either case (lisk/LISK precedent). Pure helper so the
// read-only history path can be tested without a DB.
export function filterHistoricalContracts<T extends GmContractAddress>(contracts: T[]): T[] {
  return contracts.filter((contract) => isHistoricalChainKey(contract.chainKey));
}

export async function registerGmContractsRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  deps: GmHelpersDeps & {
    getChainRpcs: (chainKey: string) => string[] | undefined;
    /** Null when the price is unknown. */
    nativePriceUsd: (chainKey: string) => Promise<number | null>;
    readGmContractBalances: (chainKey: string, contractAddress: string) => Promise<{ creatorBalance: string; platformBalance: string }>;
    readGmContractBalancesBatch: (chainKey: string, contracts: Array<{ contractAddress: string }>) => Promise<Map<string, { creatorBalance: string; platformBalance: string }>>;
    CONTRACT_DEPLOYED_EVENT: string;
    PLATFORM_OWNER: { EVM: string; SVM: string };
  },
) {
  const { getChainRpcs, readGmContractBalances, readGmContractBalancesBatch, CONTRACT_DEPLOYED_EVENT, PLATFORM_OWNER } = deps;
  const { syncCooldown, syncOnChainContracts, fetchOnChainContracts } = createGmHelpers(deps);
  // One search of a chain per user and per minute, shared by the requests that arrive meanwhile.
  const searches = createTtlCache<Promise<string[]>>(60_000);
  // Chains a wallet can pay a GM on: up to 86 balances to read, once in five minutes.
  const payable = createTtlCache<Promise<Set<string>>>(300_000);

  async function fetchDeployReceipt(chainKey: string, txHash: string): Promise<DeployReceipt | null> {
    const rpcs = getChainRpcs(chainKey);
    if (!rpcs?.length) return null;
    const { safeFetch } = await import("../lib/safe-http.js");

    const fetchReceipt = (rpc: string) => async (outer: AbortSignal): Promise<DeployReceipt | null> => {
      const { signal, clear } = signalWithTimeout(outer, 10_000);
      try {
        const response = await safeFetch(rpc, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [txHash] }),
          signal,
        });
        const data = await readBoundedJson(response, 2 * 1024 * 1024) as { result?: DeployReceipt | null };
        return data.result ?? null;
      } catch {
        return null;
      } finally {
        clear();
      }
    };

    // Receipt indexing on public RPCs can lag a few seconds behind the user's
    // wallet RPC (which already confirmed the tx before this POST). Retry with
    // backoff — same spirit as /api/gm/onchain verification — instead of
    // failing the registration on the first miss. Uniform for every chain.
    // The first receipt in RPC priority order settles the attempt at once (no wait for the slowest RPC);
    // the first retry comes after 1.5 s instead of 3 s (1.5, 3, 4.5, 6 s ≈ 15 s in total).
    for (let attempt = 0; attempt < 5; attempt++) {
      const { accepted } = await firstAccepted(rpcs.map(fetchReceipt), () => true);
      if (accepted) return accepted;
      if (attempt < 4) await new Promise((r) => setTimeout(r, 1500 + attempt * 1500));
    }
    return null;
  }

  // List all GM contracts (public — contract addresses are on-chain public data)
  app.get("/api/gm/contracts", async () => {
    const contracts = filterUnsupportedGmChains(filterDisabledGmContracts(await prisma.gmContract.findMany({
      select: { chainKey: true, contractAddress: true },
      orderBy: { chainKey: "asc" },
    })));
    return { contracts };
  });

  // Deploy contract
  app.post("/api/gm/contracts/deploy", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
    const { GmDeployBodySchema } = await import("../schemas.js");
    const deployParsed = GmDeployBodySchema.safeParse(req.body);
    if (!deployParsed.success) {
      const issues = deployParsed.error.issues;
      const missing = issues.find(i => i.path[0] === "chainKey") ? "missing_chain_key"
        : issues.find(i => i.path[0] === "contractAddress") ? "missing_contract_address"
        : "missing_tx_hash";
      return reply.code(400).send({ error: missing });
    }
    const { contractAddress, txHash } = deployParsed.data;
    const chainKey = canonicalChainKey(deployParsed.data.chainKey);

    const factory = getFactory(chainKey);
    if (!factory) return reply.code(400).send({ error: "unsupported_chain" });

    const existing = await prisma.gmContract.findFirst({
      where: { chainKey: { equals: chainKey, mode: "insensitive" }, contractAddress: contractAddress.toLowerCase() },
    });
    // A contract found on the chain by the search has no transaction yet: its owner completes it here.
    if (existing && (existing.deployTxHash || existing.ownerId !== req.user.id)) return reply.code(409).send({ error: "contract_already_registered", id: existing.id });

    const receipt = await fetchDeployReceipt(chainKey, txHash);
    const verifiedContract = receipt ? findVerifiedDeployedContract(receipt, factory.address, CONTRACT_DEPLOYED_EVENT, req.user.address ?? "") : null;
    if (verifiedContract !== contractAddress.toLowerCase()) {
      return reply.code(400).send({ error: "deploy_verification_failed" });
    }
    const { result: tx } = await deps.rpcFetch(getChainRpcs(chainKey) ?? [], { jsonrpc: "2.0", id: 1, method: "eth_getTransactionByHash", params: [txHash] }) as { result?: { value?: unknown } | null };
    if (typeof tx?.value !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(tx.value)) return reply.code(503).send({ error: "deploy_fee_unreadable" });
    if (isBelowAnnounced(BigInt(tx.value), GM_DEPLOY_FEE_USD, await deps.nativePriceUsd(chainKey))) {
      req.log.warn({ chain: chainKey }, "gm contract refused: fee too low");
      return reply.code(400).send({ error: "deploy_fee_too_low" });
    }

    const row = { creatorAddress: req.user.address?.toLowerCase(), ownerId: req.user.id, deployTxHash: txHash };
    const key = { chainKey, contractAddress: contractAddress.toLowerCase() };
    const contract = await prisma.gmContract.upsert({
      where: existing ? { id: existing.id } : { chainKey_contractAddress: key },
      update: row,
      create: { ...key, ...row },
    });

    return { contract };
  });

  // Random contract
  app.get("/api/gm/random", async (req, reply) => {
    const { GmRandomQuerySchema } = await import("../schemas.js");
    const gmRandom = GmRandomQuerySchema.parse(req.query);
    const chain = gmRandom.chain ?? "";
    const userAddress = (gmRandom.address || "").trim().toLowerCase();

    const where = {
      ...(chain ? { chainKey: { equals: canonicalChainKey(chain), mode: "insensitive" as const } } : {}),
      OR: [{ deployTxHash: { not: null } }, { createdAt: { lt: DEPLOY_VERIFIED_SINCE } }, ...(userAddress ? [{ creatorAddress: userAddress }] : [])],
    };
    const contracts: GmRandomContract[] = filterUnsupportedGmChains(filterDisabledGmContracts(await prisma.gmContract.findMany({ where, select: { chainKey: true, contractAddress: true, id: true, creatorAddress: true } })));
    if (contracts.length === 0) return reply.code(404).send({ error: "no_contracts_available" });

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    let eligible: typeof contracts = contracts;
    if (userAddress && req.user) {
      const usedToday = await prisma.onchainGm.findMany({
        where: {
          userId: req.user.id,
          contractId: { in: contracts.map((contract) => contract.id) },
          createdAt: { gte: today },
        },
        select: { contractId: true },
      });
      eligible = filterUnusedGmContracts(contracts, new Set(usedToday.map((gm) => gm.contractId)));
    }
    eligible = pickCreatorContractsFirst(eligible, userAddress);
    if (eligible.length === 0) return reply.code(404).send({ error: "no_contracts_available" });

    // Header GM (no chain filter): filter to chains where user has enough native balance for $0.05 tip
    const payer = req.user?.address?.toLowerCase();
    if (!chain && userAddress && payer) {
      // Every GM chain, not only those left today: the answer is kept for the next requests.
      const uniqueChains = [...new Set(contracts.map(c => c.chainKey))];

      // Check native balance on each GM chain in parallel, for the signed-in wallet only.
      const readPayable = async (): Promise<Set<string>> => {
        const chainsWithBalance = new Set<string>();
        await Promise.all(uniqueChains.map(async (chainKey) => {
          const rpcs = deps.getChainRpcs(chainKey);
          if (!rpcs || rpcs.length === 0) return;
          const rpc = rpcs[0]!;
          try {
            // This call had no SSRF guard at all before: the endpoint comes from the
            // chain registry, so it must clear the same checks as every other RPC.
            const { safeFetch } = await import("../lib/safe-http.js");
            const res = await safeFetch(rpc, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [payer, "latest"] }),
              signal: AbortSignal.timeout(3000),
            });
            const data = await readBoundedJson(res, 64 * 1024) as { result?: string };
            const balanceWei = BigInt(data.result ?? "0x0");
            if (balanceWei === 0n) return;

            const priceUsd = await deps.nativePriceUsd(chainKey);
            if (priceUsd === null) return;

            const balanceUsd = Number(balanceWei) / 1e18 * priceUsd;
            if (balanceUsd >= 0.10) chainsWithBalance.add(chainKey);
          } catch { /* chain unreachable — skip */ }
        }));
        return chainsWithBalance;
      };
      let known = payable.get(payer);
      if (!known) payable.set(payer, known = readPayable());
      const chainsWithBalance = await known;

      // Filter eligible contracts to chains with sufficient balance
      const balanceEligible = eligible.filter(c => chainsWithBalance.has(c.chainKey));
      if (balanceEligible.length > 0) {
        const pick = pickFairly(balanceEligible);
        return { chainKey: pick.chainKey, contractAddress: pick.contractAddress };
      }
      // Fallback: no chains with sufficient balance — return any eligible contract
      // (tx will fail but at least we return something)
    }

    const pick = pickFairly(eligible);
    return { chainKey: pick.chainKey, contractAddress: pick.contractAddress };
  });

    // Has deployed
  app.get("/api/gm/has-deployed", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
    const { ChainQuerySchema } = await import("../schemas.js");
    const chain = canonicalChainKey(ChainQuerySchema.parse(req.query).chain ?? "");
    const where: Record<string, unknown> = { ownerId: req.user.id };
    if (chain) where.chainKey = { equals: chain, mode: "insensitive" };

    let count = await prisma.gmContract.count({ where });

    // If DB has no contracts for this (user, chain) but the chain is specified
    // and user has an address, scan on-chain. This recovers contracts deployed
    // via the old fire-and-forget flow where registration may have failed silently.
    if (count === 0 && chain && req.user.address) {
      try {
        const key = `${req.user.id}:${chain}`;
        let search = searches.get(key);
        if (!search) searches.set(key, search = fetchOnChainContracts(chain, req.user.address.toLowerCase()));
        const onChain = await search;
        for (const addr of onChain) {
          try {
            const existing = await prisma.gmContract.findFirst({
              where: { chainKey: { equals: chain, mode: "insensitive" }, contractAddress: addr.toLowerCase() },
              select: { ownerId: true },
            });
            if (existing?.ownerId && existing.ownerId !== req.user.id) continue;
            await prisma.gmContract.upsert({
              where: { chainKey_contractAddress: { chainKey: chain, contractAddress: addr.toLowerCase() } },
              update: { ownerId: req.user.id, creatorAddress: req.user.address.toLowerCase() },
              create: { chainKey: chain, contractAddress: addr.toLowerCase(), creatorAddress: req.user.address.toLowerCase(), ownerId: req.user.id },
            });
          } catch { /* duplicate */ }
        }
        count = await prisma.gmContract.count({ where });
      } catch { /* on-chain scan failed, return DB-only count */ }
    }

    return { hasDeployed: count > 0, contractCount: count };
  });

  // My contracts
  app.get("/api/gm/my-contracts", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
    const dbUser = await prisma.user.findUnique({ where: { id: req.user.id }, select: { address: true } });
    const userAddress = dbUser?.address?.toLowerCase() ?? "";
    const isPlatformOwner = userAddress === PLATFORM_OWNER.EVM.toLowerCase();

    // 1. Get contracts owned by this wallet address
    const owned = await prisma.gmContract.findMany({
      where: {
        OR: userAddress ? [
          { creatorAddress: userAddress },
          { owner: { address: userAddress } },
        ] : [
          { ownerId: req.user.id },
        ],
      },
      select: { id: true, chainKey: true, contractAddress: true, createdAt: true, creatorAddress: true },
      orderBy: { createdAt: "desc" },
    });
    const contracts: Array<typeof owned[0] & { role: "creator" | "platform" }> = owned.map((c: typeof owned[0]) => ({ ...c, role: "creator" as const }));

    // 2. For platform owner, include ALL contracts immediately
    if (isPlatformOwner) {
      const all = await prisma.gmContract.findMany({
        select: { id: true, chainKey: true, contractAddress: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      });
      for (const c of all) {
        if (!contracts.some((oc: typeof contracts[0]) => oc.id === c.id)) {
          contracts.push({ ...c, role: "platform" as const, creatorAddress: null });
        }
      }
    }

    // 3. On-chain sync in background (non-blocking, 5 min cooldown per user)
    if (req.user.address) {
      const lastSync = syncCooldown.get(req.user.id);
      if (!lastSync || Date.now() - lastSync >= 300_000) {
        syncCooldown.set(req.user.id, Date.now());
        syncOnChainContracts(req.user.address.toLowerCase(), req.user.id).catch(() => {});
      }
    }

    // Batch balance reads via Multicall3, grouped by chain
    const byChain = new Map<string, typeof contracts>();
    for (const c of contracts) {
      const list = byChain.get(c.chainKey) ?? [];
      list.push(c);
      byChain.set(c.chainKey, list);
    }
    const balanceMaps = new Map<string, Map<string, { creatorBalance: string; platformBalance: string }>>();
    await Promise.all(Array.from(byChain.entries()).map(async ([chainKey, list]) => {
      const map = await readGmContractBalancesBatch(chainKey, list);
      balanceMaps.set(chainKey, map);
    }));
    const withBalances = contracts.map((contract) => {
      const balances = balanceMaps.get(contract.chainKey)?.get(contract.contractAddress)
        ?? { creatorBalance: "0", platformBalance: "0" };
      return {
        ...contract,
        creatorBalance: contract.role === "creator" ? balances.creatorBalance : "0",
        platformBalance: isPlatformOwner ? balances.platformBalance : "0",
      };
    });

    return { contracts: prepareMyContractsResponse(withBalances, isPlatformOwner) };
  });

  // Contract balance
  app.get("/api/gm/contracts/:id/balance", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
    const { GmContractIdParamsSchema } = await import("../schemas.js");
    const { id } = GmContractIdParamsSchema.parse(req.params);
    const contract = await prisma.gmContract.findUnique({
      where: { id },
      select: { id: true, chainKey: true, contractAddress: true, ownerId: true, creatorAddress: true },
    });
    if (!contract) return reply.code(404).send({ error: "not_found" });

    const dbUser = await prisma.user.findUnique({ where: { id: req.user.id }, select: { address: true } });
    const userAddress = (dbUser?.address ?? req.user.address).toLowerCase();
    const isContractOwner = contract.creatorAddress?.toLowerCase() === userAddress || contract.ownerId === req.user.id;
    const isPlatformOwner = userAddress === PLATFORM_OWNER.EVM.toLowerCase();

    if (!isContractOwner && !isPlatformOwner) {
      return reply.code(403).send({ error: "forbidden" });
    }

    try {
      const balances = await readGmContractBalances(contract.chainKey, contract.contractAddress);
      return {
        creatorBalance: isContractOwner ? balances.creatorBalance : "0",
        platformBalance: isPlatformOwner ? balances.platformBalance : "0",
        chainKey: contract.chainKey,
        contractAddress: contract.contractAddress,
      };
    } catch (e) {
      console.error("GM contract balance RPC error:", (e as Error).message || String(e));
      return { creatorBalance: "0", platformBalance: "0", chainKey: contract.chainKey, contractAddress: contract.contractAddress };
    }
  });

  // Historical contracts for retired chains — read-only, authenticated user only.
  // Extracted so it can be exercised with a mocked Prisma (no DB, no network).
  registerGmHistoricalContractsRoute(app, prisma);
}

// GET /api/gm/historical-contracts — read-only history of retired-chain contracts.
//
// Identity comes exclusively from the authenticated request (`req.user`, set by the
// auth plugin from the signed httpOnly JWT cookie). No address from the query/body/
// header is ever used to scope the query, so user A cannot read user B's contracts.
// The route performs no write, no RPC call, no on-chain sync and no signature.
export function registerGmHistoricalContractsRoute(app: FastifyInstance, prisma: PrismaClient) {
  app.get("/api/gm/historical-contracts", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });

    const dbUser = await prisma.user.findUnique({ where: { id: req.user.id }, select: { address: true } });
    const userAddress = dbUser?.address?.toLowerCase() ?? "";

    // Same ownership scope as /api/gm/my-contracts: match by the user's verified
    // wallet address, or by ownerId when the account has no address yet.
    const owned = await prisma.gmContract.findMany({
      where: userAddress
        ? {
            OR: [
              { creatorAddress: userAddress },
              { owner: { address: userAddress } },
            ],
          }
        : { ownerId: req.user.id },
      select: { id: true, chainKey: true, contractAddress: true, createdAt: true, creatorAddress: true },
      orderBy: { createdAt: "desc" },
    });

    return filterHistoricalContracts(owned).map((c) => ({
      ...c,
      chainKey: c.chainKey,
      contractAddress: c.contractAddress,
      isHistorical: true as const,
    }));
  });
}
