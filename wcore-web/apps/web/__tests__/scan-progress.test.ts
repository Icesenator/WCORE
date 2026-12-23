import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { getScanProgressDisplay } from "../components/scan-progress";

describe("scan progress display", () => {
  test("uses chain progress during deep scans before wallet completion", () => {
    const display = getScanProgressDisplay({
      walletDone: 0,
      walletTotal: 9,
      currentChainDone: 41,
      currentChainTotal: 110,
      overallChainDone: 41,
      overallChainTotal: 990,
      deepScan: true,
    });

    assert.equal(display.percent, 4);
    assert.deepEqual(display.primary, { key: "scanChainChecks", n: 41, total: 990 });
    assert.deepEqual(display.secondary, { key: "scanWalletsDone", n: 0, total: 9 });
  });

  test("weights mixed wallet VMs by compatible chain counts", () => {
    const display = getScanProgressDisplay({
      walletDone: 0,
      walletTotal: 3,
      currentChainDone: 6,
      currentChainTotal: 110,
      overallChainDone: 6,
      overallChainTotal: 115,
      deepScan: true,
    });

    assert.equal(display.percent, 5);
    assert.deepEqual(display.primary, { key: "scanChainChecks", n: 6, total: 115 });
    assert.deepEqual(display.secondary, { key: "scanWalletsDone", n: 0, total: 3 });
  });

  test("does not treat current wallet chain progress as global progress", () => {
    const display = getScanProgressDisplay({
      walletDone: 0,
      walletTotal: 9,
      currentChainDone: 6,
      currentChainTotal: 110,
      overallChainDone: 6,
      overallChainTotal: 990,
      deepScan: true,
    });

    assert.equal(display.percent, 1);
    assert.deepEqual(display.primary, { key: "scanChainChecks", n: 6, total: 990 });
    assert.deepEqual(display.secondary, { key: "scanWalletsDone", n: 0, total: 9 });
  });

  test("does not stay at zero percent once deep scan chains are progressing", () => {
    const display = getScanProgressDisplay({
      walletDone: 0,
      walletTotal: 9,
      currentChainDone: 6,
      currentChainTotal: 110,
      overallChainDone: 6,
      overallChainTotal: 990,
      deepScan: true,
    });

    assert.equal(display.percent, 1);
    assert.deepEqual(display.primary, { key: "scanChainChecks", n: 6, total: 990 });
    assert.deepEqual(display.secondary, { key: "scanWalletsDone", n: 0, total: 9 });
  });

  test("shows non-zero percent once at least one chain check completed", () => {
    const display = getScanProgressDisplay({
      walletDone: 0,
      walletTotal: 9,
      currentChainDone: 1,
      currentChainTotal: 110,
      overallChainDone: 1,
      overallChainTotal: 348,
      deepScan: true,
    });

    assert.equal(display.percent, 1);
    assert.deepEqual(display.primary, { key: "scanChainChecks", n: 1, total: 348 });
  });

  test("keeps wallet progress for standard scans", () => {
    const display = getScanProgressDisplay({
      walletDone: 2,
      walletTotal: 4,
      currentChainDone: 41,
      currentChainTotal: 110,
      deepScan: false,
    });

    assert.equal(display.percent, 50);
    assert.deepEqual(display.primary, { key: "scanWalletsDone", n: 2, total: 4 });
    assert.equal(display.secondary, null);
  });
});
