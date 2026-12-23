import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@wcore/db";
import {
  CLAIM_SCAN_JOB_SQL,
  HEARTBEAT_SCAN_JOB_SQL,
  PUBLISH_SCAN_JOB_PROGRESS_SQL,
  RELEASE_SCAN_JOB_SQL,
  EVICT_SCAN_JOBS_SQL,
  MAX_RUNNING_PER_OWNER,
  MAX_SCAN_JOB_ATTEMPTS,
  PostgresScanJobQueue,
  fencedLeaseWhere,
  type JobAdmission,
  type ScanJobProgress,
  type ScanJobRequest,
} from "./scan-job.js";

const databaseUrl = process.env.DATABASE_URL;

const request: ScanJobRequest = {
  activeChains: ["ETHEREUM"],
  forceRefresh: false,
  strictTokens: false,
  logBlockRange: 5_000,
  customTokens: [],
  fxRate: 0.9,
};

const progress: ScanJobProgress = {
  chains: [{ chainKey: "ETHEREUM", chainName: "Ethereum", status: "pending" }],
  totalEur: 0,
  tokenCount: 0,
  errors: [],
};

async function waitForDone(queue: PostgresScanJobQueue, jobId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await queue.getOwned(jobId, undefined, "127.0.0.1", true);
    if (result?.status === "done") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`job ${jobId} did not finish before the test deadline`);
}

test("PostgreSQL queue executes claim, progress, fencing, and release SQL", { skip: !databaseUrl }, async () => {
  const prisma = new PrismaClient();
  const locker = new PrismaClient();
  const queue = new PostgresScanJobQueue(prisma);
  const prefix = `queue-it-${randomUUID()}`;
  let unlockHeldLock: (() => void) | undefined;
  let heldLock: Promise<unknown> | undefined;

  try {
    const jobId = `${prefix}-worker`;
    const admission = await queue.enqueue({
      jobId,
      principal: `ip:${prefix}`,
      ip: "127.0.0.1",
      address: "0x1111111111111111111111111111111111111111",
      request,
      progress,
    });
    assert.deepEqual(admission, { ok: true, jobId });

    queue.start(async ({ job, publish }) => {
      const completed = structuredClone(job.progress);
      completed.chains[0]!.status = "done";
      assert.equal(await publish(completed), true);
      return { status: "done", progress: completed };
    });
    await waitForDone(queue, jobId);
    await queue.stop();

    const leaseJobId = `${prefix}-lease`;
    await prisma.scanJob.create({ data: {
      id: leaseJobId,
      ownerPrincipal: `ip:${prefix}`,
      ip: "127.0.0.1",
      address: "0x2222222222222222222222222222222222222222",
      request: request as never,
      progress: progress as never,
      expiresAt: new Date(Date.now() + 60_000),
    } });
    const leaseToken = `${prefix}:lease`;
    const claimed = await prisma.$queryRawUnsafe<Array<{ id: string }>>(CLAIM_SCAN_JOB_SQL, leaseToken, 45_000);
    assert.equal(claimed[0]?.id, leaseJobId);
    const heartbeat = await prisma.$queryRawUnsafe<Array<{ id: string }>>(HEARTBEAT_SCAN_JOB_SQL, leaseJobId, leaseToken, 45_000);
    assert.equal(heartbeat[0]?.id, leaseJobId);
    const released = await prisma.$queryRawUnsafe<Array<{ id: string }>>(RELEASE_SCAN_JOB_SQL, leaseJobId, leaseToken);
    assert.equal(released[0]?.id, leaseJobId);
    assert.equal((await prisma.scanJob.findUniqueOrThrow({ where: { id: leaseJobId } })).status, "queued");

    const staleToken = `${prefix}:stale`;
    const currentToken = `${prefix}:current`;
    assert.equal((await prisma.$queryRawUnsafe<Array<{ id: string }>>(CLAIM_SCAN_JOB_SQL, staleToken, 45_000))[0]?.id, leaseJobId);
    await prisma.scanJob.update({ where: { id: leaseJobId }, data: { leaseExpiresAt: new Date(Date.now() - 1_000) } });
    assert.equal((await prisma.$queryRawUnsafe<Array<{ id: string }>>(CLAIM_SCAN_JOB_SQL, currentToken, 45_000))[0]?.id, leaseJobId);
    assert.deepEqual(await prisma.$queryRawUnsafe(HEARTBEAT_SCAN_JOB_SQL, leaseJobId, staleToken, 45_000), []);
    assert.deepEqual(await prisma.$queryRawUnsafe(PUBLISH_SCAN_JOB_PROGRESS_SQL, leaseJobId, staleToken, JSON.stringify(progress)), []);
    assert.deepEqual(await prisma.$queryRawUnsafe(RELEASE_SCAN_JOB_SQL, leaseJobId, staleToken), []);
    assert.equal((await prisma.scanJob.updateMany({ where: fencedLeaseWhere(leaseJobId, staleToken), data: { status: "done" } })).count, 0);
    const fencedRow = await prisma.scanJob.findUniqueOrThrow({ where: { id: leaseJobId } });
    assert.equal(fencedRow.status, "running");
    assert.equal(fencedRow.leaseOwner, currentToken);
    await prisma.$queryRawUnsafe(RELEASE_SCAN_JOB_SQL, leaseJobId, currentToken);
    await prisma.scanJob.delete({ where: { id: leaseJobId } });

    const firstId = `${prefix}-locked-first`;
    const secondId = `${prefix}-claim-second`;
    const availableAt = new Date(Date.now() - 5_000);
    await prisma.scanJob.createMany({ data: [
      { id: firstId, ownerPrincipal: `ip:${prefix}`, ip: "127.0.0.1", address: "0x3333333333333333333333333333333333333333", request: request as never, progress: progress as never, availableAt, createdAt: new Date(0), expiresAt: new Date(Date.now() + 60_000) },
      { id: secondId, ownerPrincipal: `ip:${prefix}`, ip: "127.0.0.1", address: "0x4444444444444444444444444444444444444444", request: request as never, progress: progress as never, availableAt, createdAt: new Date(1), expiresAt: new Date(Date.now() + 60_000) },
    ] });
    let lockedResolve!: () => void;
    const locked = new Promise<void>((resolve) => { lockedResolve = resolve; });
    const unlock = new Promise<void>((resolve) => { unlockHeldLock = resolve; });
    heldLock = locker.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT "id" FROM "scan_jobs" WHERE "id" = $1 FOR UPDATE', firstId);
      lockedResolve();
      await unlock;
    });
    await locked;
    const skipLockedToken = `${prefix}:skip-locked`;
    const skipLockedClaim = await prisma.$queryRawUnsafe<Array<{ id: string }>>(CLAIM_SCAN_JOB_SQL, skipLockedToken, 45_000);
    assert.equal(skipLockedClaim[0]?.id, secondId);
    unlockHeldLock?.();
    await heldLock;
    await prisma.$queryRawUnsafe(RELEASE_SCAN_JOB_SQL, secondId, skipLockedToken);
  } finally {
    unlockHeldLock?.();
    await heldLock?.catch(() => {});
    await queue.stop();
    await prisma.scanJob.deleteMany({ where: { id: { startsWith: prefix } } });
    await locker.$disconnect();
    await prisma.$disconnect();
  }
});

test("the queue bounds one address across accounts, stores text PostgreSQL refuses, and gives up on a job that always fails", { skip: !databaseUrl }, async () => {
  const prisma = new PrismaClient();
  const queue = new PostgresScanJobQueue(prisma);
  const prefix = `queue-limits-${randomUUID()}`;
  const ip = `test-${randomUUID()}`;
  const enqueue = (id: string, principal: string, from = ip) => queue.enqueue({ jobId: `${prefix}-${id}`, principal, ip: from, address: "0x3333333333333333333333333333333333333333", request, progress });
  try {
    const answers: JobAdmission[] = [];
    for (let i = 0; i < 100; i++) answers.push(await enqueue(`a${i}`, `user:${prefix}-${i}`));
    const refused = answers.filter((answer) => !answer.ok);
    assert.equal(refused.length, 4, "accounts behind one address share a limit: three times one account's");
    assert.ok(refused.every((answer) => !answer.ok && answer.reason === "principal"));
    assert.equal((await enqueue("other", `user:${prefix}-other`, `${ip}-2`)).ok, true);
    await prisma.scanJob.deleteMany({ where: { id: { startsWith: prefix } } });

    assert.equal((await enqueue("nul", `user:${prefix}-nul`)).ok, true);
    await prisma.scanJob.create({ data: { id: `${prefix}-tired`, ownerPrincipal: prefix, ip, address: "0x3", request: request as never, progress: progress as never, attempts: MAX_SCAN_JOB_ATTEMPTS, expiresAt: new Date(Date.now() + 60_000) } });
    let tiredRuns = 0;
    queue.start(async ({ job, publish }) => {
      if (job.id.endsWith("tired")) { tiredRuns += 1; throw new Error("always"); }
      const done = structuredClone(job.progress);
      done.errors = ["a\u0000b"];
      assert.equal(await publish(done), true);
      return { status: "done", progress: done };
    });
    const deadline = Date.now() + 5_000;
    let rows: Array<{ id: string; status: string; result: unknown }> = [];
    while (Date.now() < deadline) {
      rows = await prisma.scanJob.findMany({ where: { id: { startsWith: prefix } }, select: { id: true, status: true, result: true }, orderBy: { id: "asc" } });
      if (rows.every((row) => row.status === "done" || row.status === "error")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(rows.map((row) => row.status), ["done", "error"]);
    assert.match(JSON.stringify(rows[0]!.result), /"ab"/);
    assert.equal(tiredRuns, 0);
  } finally {
    await queue.stop();
    await prisma.scanJob.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.$disconnect();
  }
});

test("one owner cannot hold every worker, nor push out the results of the others", { skip: !databaseUrl }, async () => {
  const prisma = new PrismaClient();
  const prefix = `queue-fair-${randomUUID()}`;
  const row = (id: string, owner: string, extra: object = {}) => ({
    id: `${prefix}-${id}`, ownerPrincipal: `${prefix}-${owner}`, address: "0x1", request: request as never, progress: progress as never,
    expiresAt: new Date(Date.now() + 600_000), availableAt: new Date(0), ...extra,
  });
  try {
    await prisma.scanJob.createMany({ data: [
      ...Array.from({ length: MAX_RUNNING_PER_OWNER + 2 }, (_, i) => row(`a${i}`, "a", { createdAt: new Date(i) })),
      row("b", "b", { createdAt: new Date(1000) }),
    ] });
    const claimed: string[] = [];
    for (let i = 0; i < MAX_RUNNING_PER_OWNER + 3; i++) {
      const [job] = await prisma.$queryRawUnsafe<Array<{ id: string }>>(CLAIM_SCAN_JOB_SQL, `${prefix}-lease-${i}`, 60_000);
      if (job?.id.startsWith(prefix)) claimed.push(job.id.slice(prefix.length + 1));
    }
    assert.deepEqual(claimed.slice(0, 2), ["a0", "b"], "an owner with nothing running goes first");
    assert.equal(claimed.filter((id) => id.startsWith("a")).length, MAX_RUNNING_PER_OWNER);

    await prisma.scanJob.deleteMany({ where: { id: { startsWith: prefix } } });
    const finished = (id: string, owner: string, at: number) => row(id, owner, { status: "done", createdAt: new Date(at), finishedAt: new Date(at) });
    await prisma.scanJob.createMany({ data: [finished("other", "other", 1000), finished("mine1", "me", 2000), finished("mine2", "me", 3000)] });
    await prisma.$executeRawUnsafe(EVICT_SCAN_JOBS_SQL, 1, `${prefix}-me`);
    const left = await prisma.scanJob.findMany({ where: { id: { startsWith: prefix } }, select: { id: true }, orderBy: { id: "asc" } });
    assert.deepEqual(left.map(({ id }) => id.slice(prefix.length + 1)), ["mine2", "other"]);
  } finally {
    await prisma.scanJob.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.$disconnect();
  }
});
