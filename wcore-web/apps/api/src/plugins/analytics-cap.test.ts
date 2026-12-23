// Run: node --import tsx --test apps/api/src/plugins/analytics-cap.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrismaAnalyticsStore, MAX_AGGREGATES_PER_DAY } from "./analytics.js";

test("a full day still counts its known rows but creates no other", async () => {
  let created = 0;
  let counted = 0;
  let rows = MAX_AGGREGATES_PER_DAY;
  const store = createPrismaAnalyticsStore({ funnelEventAggregate: {
    upsert: async () => { created += 1; return {}; },
    updateMany: async (args: unknown) => { const known = (args as { where: { event: string } }).where.event === "known"; if (known) counted += 1; return { count: known ? 1 : 0 }; },
    count: async () => rows,
    groupBy: async () => [],
  } } as never);
  const event = (name: string) => store.increment({ bucketDate: new Date(0), event: name, campaign: "c", surface: "s", variant: "v", dimensionKey: "none" });
  await event("known");
  await event("new");
  assert.deepEqual([counted, created], [1, 0]);
  rows -= 1;
  await event("new");
  assert.equal(created, 1);
});
