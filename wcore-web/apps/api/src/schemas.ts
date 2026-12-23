import { z } from "zod";
import { CEX_PROVIDERS, isRetiredChain } from "@wcore/shared";

// ─── Primitives ─────────────────────────────────────────────────────────────

export const EvmAddress = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/i, "Invalid EVM address");

export const AnyWalletAddress = z.string().min(1).max(150);

export const TxHash = z
  .string()
  .regex(/^0x[0-9a-fA-F]+$/, "Invalid tx hash")
  .min(4)
  .max(132);

export const ChainKey = z
  .string()
  .min(1)
  .max(50)
  .regex(/^[a-z0-9_-]+$/i, "Invalid chain key")
  .transform((s) => s.toLowerCase())
  .refine((s) => !isRetiredChain(s), { message: "chain_removed" });

export const UuidOrCuid = z.string().min(1).max(128);

// ─── Auth ────────────────────────────────────────────────────────────────────

/** GET /api/auth/nonce */
export const NonceQuerySchema = z.object({
  address: z.string().min(1).max(150),
  chainId: z.coerce.number().int().positive(),
});

/** POST /api/auth/login */
export const LoginBodySchema = z.object({
  message: z.string().min(1).max(4000),
  signature: z.string().min(1).max(500),
  address: z.string().min(1).max(150),
  chainId: z.number().int().positive().optional(),
  ref: z.string().min(4).max(20).regex(/^[a-z0-9]+$/i).optional(),
});

/** GET /api/profile/:address */
export const ProfileParamsSchema = z.object({
  address: AnyWalletAddress,
});

/** GET /api/wallets/nonce */
export const WalletNonceQuerySchema = z.object({
  address: z.string().min(1).max(150),
});

/** POST /api/wallets */
export const LinkedWalletAddBodySchema = z.object({
  address: z.string().min(1).max(150),
  label: z.string().min(1).max(500).optional(),
  signature: z.string().min(1).max(500).optional(),
  message: z.string().min(1).max(4000).optional(),
  publicKey: z.string().min(1).max(500).optional(),
  mode: z.enum(["view_only"]).optional(),
});

/** DELETE /api/wallets/:id  PATCH /api/wallets/:id */
export const WalletIdParamsSchema = z.object({
  id: UuidOrCuid,
});

/** PATCH /api/wallets/:id */
export const LinkedWalletPatchBodySchema = z.object({
  label: z.string().min(1).max(500).nullish(),
});

// ─── Gamification ─────────────────────────────────────────────────────────────

/** POST /api/gm/onchain */
export const GmOnchainBodySchema = z.object({
  txHash: TxHash,
  chainKey: ChainKey.optional().default("base"),
  contractAddress: EvmAddress.optional(),
});

/** GET /api/leaderboard/stats */
export const LeaderboardStatsQuerySchema = z.object({
  period: z.enum(["7d", "30d", "all"]).optional(),
});

/** POST /api/gm/contracts/deploy */
export const GmDeployBodySchema = z.object({
  chainKey: ChainKey,
  contractAddress: EvmAddress,
  txHash: TxHash,
});

/** GET /api/gm/random  GET /api/gm/has-deployed */
export const ChainQuerySchema = z.object({
  chain: ChainKey.optional(),
});

/** GET /api/gm/random with address */
export const GmRandomQuerySchema = z.object({
  chain: ChainKey.optional(),
  address: z.string().min(1).max(150).optional(),
});

/** GET /api/gm/status-onchain */
export const GmStatusOnchainQuerySchema = z.object({
  chain: ChainKey,
  address: EvmAddress,
});

/** GET /api/gm/contracts/:id/balance */
export const GmContractIdParamsSchema = z.object({
  id: UuidOrCuid,
});

/** GET /api/notifications/stream */
export const NotificationStreamQuerySchema = z.object({
  token: z.string().min(1).max(256).optional(),
  once: z.string().optional(),
});

/** POST /api/notifications/:id/read */
export const NotificationIdParamsSchema = z.object({
  id: UuidOrCuid,
});

// ─── Server ──────────────────────────────────────────────────────────────────

/** GET /api/admin/metrics/history */
export const MetricsHistoryQuerySchema = z.object({
  range: z.enum(["24h", "48h", "7d"]).default("24h"),
});

/** GET /api/scan/async/:jobId */
export const ScanJobParamsSchema = z.object({
  jobId: z.string().min(1).max(128),
});

/** POST /api/admin/scam-override */
export const ScamOverrideBodySchema = z.object({
  symbol: z.string().min(1).max(20),
  action: z.enum(["approve", "block"]),
  contract: z.string().min(1).max(150).optional(),
});

/** GET /api/admin/events */
export const AdminEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  type: z.string().min(1).max(100).optional(),
});

const FunnelDimensionsSchema = z.object({
  walletCount: z.enum(["1", "2_3", "4_plus"]).optional(),
  chainCount: z.enum(["1_5", "6_20", "21_50", "51_plus"]).optional(),
  duration: z.enum(["lt_5s", "5_15s", "15_60s", "60s_plus"]).optional(),
  authState: z.enum(["anonymous", "ready", "authenticated"]).optional(),
  scanMode: z.enum(["standard", "deep"]).optional(),
  result: z.enum(["success", "partial", "failed"]).optional(),
  action: z.enum(["add", "refresh", "export", "share", "tab_overview", "tab_wallets", "tab_tokens"]).optional(),
}).strict();

export const FunnelEventSchema = z.object({
  // page_landing_viewed: a campaign link opened on another page than home (gm, sentinel; CM signals
  // of 17/12). A separate event, so the landing -> scan funnel of the home page keeps its meaning.
  event: z.enum(["campaign_landing_viewed", "page_landing_viewed", "scan_started", "scan_completed", "scan_failed", "portfolio_action"]),
  campaign: z.enum(["one_portfolio", "clean_total", "x_pinned", "x_post", "unknown"]),
  surface: z.enum(["home", "wallet", "gm", "sentinel"]),
  variant: z.literal("control"),
  dimensions: FunnelDimensionsSchema,
}).strict();

/** Batch cap; also enforced before safeParse (Zod 3 walks every element past max). */
export const FUNNEL_EVENTS_MAX = 5;

export const FunnelEventsBodySchema = z.object({
  events: z.array(FunnelEventSchema).min(1).max(FUNNEL_EVENTS_MAX),
}).strict();

export const AdminFunnelQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  campaign: z.enum(["one_portfolio", "clean_total", "x_pinned", "x_post", "unknown"]).optional(),
}).strict();

/** GET /api/price/native */
export const NativePriceQuerySchema = z.object({
  chain: z.string().min(1).max(50).refine((s) => !isRetiredChain(s), { message: "chain_removed" }).optional(),
});

/** POST /api/custom-tokens */
export const CustomTokenAddBodySchema = z.object({
  contract: z.string().min(1).max(150),
  label: z.string().min(1).max(500).optional(),
  chainType: z.enum(["EVM", "SVM", "COSMOS"]).optional().default("EVM"),
});

export const CexProviderSchema = z.enum(CEX_PROVIDERS);

export const CexAccountBodySchema = z.object({
  provider: CexProviderSchema,
  label: z.string().min(1).max(80).optional(),
  // HMAC/JWT providers: each user supplies their own read-only API credentials. The
  // secret never reaches the browser-rendered response; it is sent to the
  // server-side CEX relay when needed and stored encrypted.
  apiKey: z.string().min(10).max(500).optional(),
  apiSecret: z.string().min(10).max(5000).optional(),
  apiPassphrase: z.string().min(1).max(500).optional(),
}).strict();

export const CexAccountParamsSchema = z.object({
  id: UuidOrCuid,
});

/** DELETE /api/custom-tokens/:id  GET /api/scans/:id */
export const ResourceIdParamsSchema = z.object({
  id: UuidOrCuid,
});

/** GET /api/scans */
export const ScansQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
});

/** POST /api/scans/:id/share  DELETE /api/scans/:id/share */
export const ScanShareParamsSchema = z.object({
  id: UuidOrCuid,
});

/** GET /api/public/scans/:shareToken */
export const ShareTokenParamsSchema = z.object({
  shareToken: z.string().min(1).max(256),
});

/** POST /api/scan — top-level shape; address/chains still validated piecewise
 *  by the handler (AnyAddress + validateChains). This schema bounds the body
 *  size (notably customTokens) and rejects malformed JSON shapes early. */
export const ScanRequestBodySchema = z.object({
  address: z.unknown().optional(),
  chains: z.unknown().optional(),
  deepScan: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
  strictTokens: z.boolean().optional(),
  // customTokens passes through resolveCustomTokens, which already validates
  // each entry. Cap the array to prevent unbounded payloads from blocking the
  // worker on resolution.
  customTokens: z.array(z.unknown()).max(100).optional(),
}).strict();

/** POST /api/scan/batch — multi-wallet scan */
export const BatchScanRequestBodySchema = z.object({
  addresses: z.array(z.unknown()).min(1).max(20),
  chains: z.unknown().optional(),
  deepScan: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
  strictTokens: z.boolean().optional(),
  customTokens: z.array(z.unknown()).max(100).optional(),
}).strict();

// The accepted `expiresAt` format is the one Zod 3 `datetime({ offset: true })`
// enforced: optional seconds and fraction, then `Z` or an offset with or
// without a colon. Zod 4 rejects `+0200`, so the regex keeps the public contract.
const ISO_DATETIME_WITH_OFFSET = new RegExp(
  "^((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29"
  + "|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))"
  + "T([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d(\\.\\d+)?)?(Z|([+-]\\d{2}:?\\d{2}))$",
);

/** POST /api/scans/:id/share */
export const ScanShareBodySchema = z.object({
  expiresAt: z
    .string()
    .regex(ISO_DATETIME_WITH_OFFSET, "Invalid datetime")
    .optional(),
});

// ─── Support ─────────────────────────────────────────────────────────────────

/** POST /api/tickets */
export const SupportTicketCreateBodySchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(2000),
  type: z.enum(["bug", "feature"]).optional().default("bug"),
});

/** GET /api/tickets */
export const TicketsQuerySchema = z.object({
  status: z.string().min(1).max(50).optional(),
});

/** GET /api/tickets/:id  PATCH /api/tickets/:id */
export const TicketIdParamsSchema = z.object({
  id: UuidOrCuid,
});

/** PATCH /api/tickets/:id */
export const SupportTicketUpdateBodySchema = z.object({
  status: z.string().min(1).max(50).optional(),
  response: z.string().min(1).max(2000).optional(),
});

// ─── Bridge ───────────────────────────────────────────────────────────────────

const EvmChainId = z.number().int().positive();

/** POST /api/bridge/quotes */
export const BridgeQuoteSchema = z
  .object({
    fromChainId: EvmChainId,
    toChainId: EvmChainId,
    fromToken: EvmAddress,
    toToken: EvmAddress,
    amountRaw: z.string().regex(/^[1-9]\d{0,77}$/, "Invalid amount"),
  })
  .refine((q) => q.fromChainId !== q.toChainId, { message: "same_chain" });

/** GET /api/bridge/tokens */
export const BridgeTokensQuerySchema = z.object({ chainId: z.coerce.number().int().positive() });

/** POST /api/bridge/prepare (lot 2: the only call that carries the wallet address to a provider) */
export const BridgePrepareSchema = z
  .object({
    provider: z.enum(["lifi", "relay"]),
    fromChainId: EvmChainId,
    toChainId: EvmChainId,
    fromToken: EvmAddress,
    toToken: EvmAddress,
    amountRaw: z.string().regex(/^[1-9]\d{0,77}$/, "Invalid amount"),
    user: EvmAddress,
    tool: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
  })
  .refine((q) => q.fromChainId !== q.toChainId, { message: "same_chain" });

/** GET /api/bridge/status */
export const BridgeStatusQuerySchema = z
  .object({
    provider: z.enum(["lifi", "relay"]),
    fromChainId: z.coerce.number().int().positive(),
    toChainId: z.coerce.number().int().positive(),
    txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
    requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  })
  .refine((q) => (q.provider === "lifi" ? q.txHash !== undefined : q.requestId !== undefined), { message: "missing_reference" });

/** Rows one account may keep: far above any honest use, low enough for the routes that read them all. */
export const MAX_LINKED_WALLETS = 200;
export const MAX_CUSTOM_TOKENS = 100;
export const MAX_TICKETS_PER_DAY = 20;
export const MAX_TICKETS_LISTED = 500;
