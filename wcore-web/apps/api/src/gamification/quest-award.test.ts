// Run: node --import tsx --test apps/api/src/gamification/quest-award.test.ts
// Base en memoire : la contrainte unique (userId, questId) est simulee par un Set, comme skipDuplicates en Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { awardQuestOnce, awardScanQuests, EXPLORER_QUEST_KEY, FIRST_SCAN_QUEST_KEY, isScannedChain, MULTI_WALLET_QUEST_KEY, RETIRED_QUEST_KEYS, scanQuestKeys } from "./quest-award.js";

test("isScannedChain: an empty wallet scanned cleanly counts, a chain with only errors does not", () => {
  assert.equal(isScannedChain({ errors: [], tokens: [] }), true, "empty wallet, no error");
  assert.equal(isScannedChain({ errors: ["timeout"], tokens: [{}] }), true, "partial error with tokens");
  assert.equal(isScannedChain({ errors: ["timeout"], tokens: [] }), false, "nothing scanned");
});

function memoryStore(quests: Record<string, { id: string; scoreReward: number }>) {
  const completions = new Set<string>();
  const scores = new Map<string, number>();
  const store = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn({
      quest: { findUnique: async (args: { where: { key: string } }) => quests[args.where.key] ?? null },
      userQuest: {
        createMany: async (args: { data: Array<{ userId: string; questId: string }>; skipDuplicates: boolean }) => {
          assert.equal(args.skipDuplicates, true, "the unique constraint must absorb duplicates");
          let count = 0;
          for (const row of args.data) {
            const key = `${row.userId}:${row.questId}`;
            if (completions.has(key)) continue;
            completions.add(key);
            count++;
          }
          return { count };
        },
      },
      user: {
        update: async (args: { where: { id: string }; data: { score: { increment: number } } }) => {
          scores.set(args.where.id, (scores.get(args.where.id) ?? 0) + args.data.score.increment);
          return {};
        },
      },
    }),
  };
  return { store: store as never, completions, scores };
}

const FIRST_SCAN = { [FIRST_SCAN_QUEST_KEY]: { id: "q-first-scan", scoreReward: 25 } };

test("awardQuestOnce credits the quest reward exactly once", async () => {
  const { store, scores } = memoryStore(FIRST_SCAN);
  assert.deepEqual(await awardQuestOnce(store, "u1", FIRST_SCAN_QUEST_KEY), { awarded: true, scoreReward: 25 });
  assert.deepEqual(await awardQuestOnce(store, "u1", FIRST_SCAN_QUEST_KEY), { awarded: false, scoreReward: 0 });
  assert.equal(scores.get("u1"), 25);
});

test("concurrent scans of the same user credit the quest once", async () => {
  const { store, scores, completions } = memoryStore(FIRST_SCAN);
  const outcomes = await Promise.all([1, 2, 3].map(() => awardQuestOnce(store, "u2", FIRST_SCAN_QUEST_KEY)));
  assert.equal(outcomes.filter((o) => o.awarded).length, 1);
  assert.equal(completions.size, 1);
  assert.equal(scores.get("u2"), 25);
});

test("a quest already claimed elsewhere is not credited again", async () => {
  const { store, scores, completions } = memoryStore(FIRST_SCAN);
  completions.add("u3:q-first-scan");
  assert.equal((await awardQuestOnce(store, "u3", FIRST_SCAN_QUEST_KEY)).awarded, false);
  assert.equal(scores.has("u3"), false);
});

test("an unseeded quest awards nothing", async () => {
  const { store, scores } = memoryStore({});
  assert.deepEqual(await awardQuestOnce(store, "u4", FIRST_SCAN_QUEST_KEY), { awarded: false, scoreReward: 0 });
  assert.equal(scores.size, 0);
});

test("awardScanQuests never throws into the scan path", async () => {
  const failing = { $transaction: async () => { throw new Error("db down"); } } as never;
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    await assert.doesNotReject(awardScanQuests(failing, "u5", [{ address: "0xabc", scannedChainKeys: chainsN(12) }]));
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 2, "each earned quest is still tried when another fails");
});

const chainsN = (n: number) => Array.from({ length: n }, (_, i) => `CHAIN_${i}`);
const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const C = "0x" + "c".repeat(40);

test("scanQuestKeys: first_scan needs one scanned chain, nothing for an all-failed scan", () => {
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(0) }]), []);
  assert.deepEqual(scanQuestKeys([]), []);
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(1) }]), [FIRST_SCAN_QUEST_KEY]);
});

test("scanQuestKeys: Explorer needs 10 scanned chains on one wallet, not summed across wallets", () => {
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(9) }]), [FIRST_SCAN_QUEST_KEY]);
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(10) }]), [FIRST_SCAN_QUEST_KEY, EXPLORER_QUEST_KEY]);
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(5) }, { address: B, scannedChainKeys: chainsN(5) }]), [FIRST_SCAN_QUEST_KEY]);
});

test("scanQuestKeys: Multi-Wallet needs 3 distinct wallets with a scanned chain (EVM case ignored)", () => {
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(1) }, { address: B, scannedChainKeys: chainsN(1) }, { address: C, scannedChainKeys: chainsN(0) }]), [FIRST_SCAN_QUEST_KEY]);
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(1) }, { address: A.toUpperCase().replace("0X", "0x"), scannedChainKeys: chainsN(1) }, { address: A, scannedChainKeys: chainsN(1) }]), [FIRST_SCAN_QUEST_KEY]);
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(1) }, { address: B, scannedChainKeys: chainsN(1) }, { address: C, scannedChainKeys: chainsN(2) }]), [FIRST_SCAN_QUEST_KEY, MULTI_WALLET_QUEST_KEY]);
  // Base58 reste sensible a la casse : deux adresses Solana qui ne different que par la casse sont distinctes.
  assert.deepEqual(scanQuestKeys([{ address: "So1abc", scannedChainKeys: chainsN(1) }, { address: "so1ABC", scannedChainKeys: chainsN(1) }, { address: A, scannedChainKeys: chainsN(1) }]), [FIRST_SCAN_QUEST_KEY, MULTI_WALLET_QUEST_KEY]);
});

test("awardScanQuests credits each earned quest once, even when replayed", async () => {
  const quests = { ...FIRST_SCAN, [EXPLORER_QUEST_KEY]: { id: "q-explorer", scoreReward: 50 }, [MULTI_WALLET_QUEST_KEY]: { id: "q-multi", scoreReward: 30 } };
  const { store, scores } = memoryStore(quests);
  const wallets = [{ address: A, scannedChainKeys: chainsN(10) }, { address: B, scannedChainKeys: chainsN(1) }, { address: C, scannedChainKeys: chainsN(1) }];
  await awardScanQuests(store, "u6", wallets);
  await awardScanQuests(store, "u6", wallets);
  assert.equal(scores.get("u6"), 25 + 50 + 30);
});

test("scanQuestKeys: a chain repeated in the request counts once for Explorer (case ignored)", () => {
  const repeated = Array.from({ length: 10 }, (_, i) => (i % 2 ? "base" : "BASE"));
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: repeated }]), [FIRST_SCAN_QUEST_KEY]);
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: [...chainsN(9), "CHAIN_0"] }]), [FIRST_SCAN_QUEST_KEY]);
  // Le meme portefeuille repete dans un lot ne cumule pas non plus ses chaines au-dela des distinctes.
  assert.deepEqual(scanQuestKeys([{ address: A, scannedChainKeys: chainsN(5) }, { address: A, scannedChainKeys: chainsN(5) }]), [FIRST_SCAN_QUEST_KEY]);
});

test("retired quests are daily_gm and whale_watch only", () => {
  assert.deepEqual([...RETIRED_QUEST_KEYS].sort(), ["daily_gm", "whale_watch"]);
});
