import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@wcore/db";
import { createScamEnrichmentLoader } from "./scam-enrichment.js";

test("PostgreSQL: a verdict is stored over the row its reading started from, never over a later one", { skip: !process.env.DATABASE_URL }, async () => {
  const prisma = new PrismaClient();
  const chainId = 8453;
  const old = new Date(Date.now() - 40 * 24 * 3600_000);
  const goPlus = { available: true, isHoneypot: false, ownerPercent: 0.1 + 0.2 };
  const tokens = Array.from({ length: 7 }, () => `0x${randomBytes(20).toString("hex")}`);
  const [due, neverAnswered, fresh, rereadGoPlus, rereadGt, byHand, freshElsewhere] = tokens as [string, string, string, string, string, string, string];
  const stored = (address: string, payload?: object) => ({ chainId, address, verdict: "clean", source: "goplus", updatedAt: old, ...(payload ? { payload } : {}) });
  const later = { verdict: "scam", updatedAt: new Date() };

  const flag = process.env.SCAN_ENRICHMENT;
  const original = globalThis.fetch;
  let written: Promise<unknown> | undefined;
  // While the reading asks the providers, the last four rows are written by someone else.
  const elsewhere = async () => {
    const where = (address: string) => ({ chainId_address: { chainId, address } });
    await prisma.scamVerdict.update({ where: where(rereadGoPlus), data: later });
    await prisma.scamVerdict.update({ where: where(rereadGt), data: { ...later, updatedAt: old, payload: { goPlus, gtAt: Date.now() } } });
    await prisma.scamVerdict.update({ where: where(byHand), data: { ...later, updatedAt: old, source: "admin" } });
    await prisma.scamVerdict.create({ data: { ...stored(freshElsewhere), ...later } });
  };
  globalThis.fetch = (async (input: string | URL) => {
    await (written ??= elsewhere());
    const address = String(input).match(/0x[0-9a-f]{40}/)![0];
    if (String(input).includes("geckoterminal")) return new Response("", { status: 404 });
    return Response.json({ code: 1, message: "OK", result: { [address]: { is_honeypot: "1" } } });
  }) as typeof fetch;
  process.env.SCAN_ENRICHMENT = "1";
  try {
    await prisma.scamVerdict.createMany({ data: [stored(due, { goPlus, gtAt: old.getTime() }), stored(neverAnswered), ...[rereadGoPlus, rereadGt, byHand].map((address) => stored(address, { goPlus }))] });
    const warnings: string[] = [];
    await createScamEnrichmentLoader({ prisma, warn: (message) => warnings.push(message) })(chainId, tokens);
    const rows = await prisma.scamVerdict.findMany({ where: { chainId, address: { in: tokens } } });
    const verdictOf = (address: string) => rows.find((row) => row.address === address)?.verdict;
    assert.deepEqual([due, neverAnswered, fresh].map(verdictOf), Array(3).fill("suspicious"));
    assert.deepEqual([rereadGoPlus, rereadGt, byHand, freshElsewhere].map(verdictOf), Array(4).fill("scam"));
    assert.deepEqual(warnings, []);
  } finally {
    globalThis.fetch = original;
    if (flag === undefined) delete process.env.SCAN_ENRICHMENT; else process.env.SCAN_ENRICHMENT = flag;
    await prisma.scamVerdict.deleteMany({ where: { chainId, address: { in: tokens } } });
    await prisma.$disconnect();
  }
});
