import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PrismaClient } from "@wcore/db";
import { deleteOldScans } from "./server-helpers.js";

const prisma = new PrismaClient();
const address = "0x" + "9fd".padStart(40, "0");
const clean = () => prisma.user.deleteMany({ where: { address } });

after(async () => { await clean(); await prisma.$disconnect(); });

test("a scan is kept for a year, and longer while its share link works", async () => {
  await clean();
  const now = new Date("2027-05-21T12:00:00Z");
  const { id: userId } = await prisma.user.create({ data: { address } });
  const scan = (name: string, createdAt: string, share: object = {}) => prisma.walletScan.create({
    data: { userId, address, chains: [name], totalEur: 0, tokenCount: 0, result: {}, createdAt: new Date(createdAt), ...share },
  });
  await scan("a year and a second", "2026-05-21T11:59:59Z");
  await scan("a year", "2026-05-21T12:00:00Z");
  await scan("recent", "2027-05-20T00:00:00Z");
  await scan("shared", "2025-01-01T00:00:00Z", { shareToken: "history-test-1" });
  await scan("shared until tomorrow", "2025-01-01T00:00:00Z", { shareToken: "history-test-2", expiresAt: new Date("2027-05-22T00:00:00Z") });
  await scan("share ended", "2025-01-01T00:00:00Z", { shareToken: "history-test-3", expiresAt: new Date("2027-05-20T00:00:00Z") });

  await deleteOldScans(prisma, now);

  const left = await prisma.walletScan.findMany({ where: { userId }, select: { chains: true } });
  assert.deepEqual(left.map((s) => s.chains[0]).sort(), ["a year", "recent", "shared", "shared until tomorrow"]);
});
