// Run: node --import tsx --test apps/api/src/auth.test.ts
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { privateKeyToAccount } from "viem/accounts";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ripemd160 } from "@cosmjs/crypto";
import { toBase64, toBech32 } from "@cosmjs/encoding";
import { TEST_JWT_SECRET as JWT_SECRET } from "./test-secret.js";
import { app, prisma } from "./server.js";

let ready = false;
const TEST_PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_ACCOUNT = privateKeyToAccount(TEST_PRIVATE_KEY);

function authHeader(userId: string, address: string): { authorization: string } {
  const token = jwt.sign({ sub: userId, address: address.toLowerCase(), type: "access" }, JWT_SECRET, { expiresIn: "1h" });
  return { authorization: `Bearer ${token}` };
}

describe("auth nonce/login flow", () => {
  before(async () => {
    if (!ready) {
      await app.ready();
      ready = true;
    }
  });

  after(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  test("GET /api/auth/nonce returns a nonce for a valid address", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/nonce?address=0x1234567890123456789012345678901234567890&chainId=1",
    });
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.payload) as { nonce?: string; message?: string; error?: string };
    assert.ok(data.nonce);
    assert.ok(data.message?.includes(data.nonce));
  });

  test("GET /api/auth/nonce uses the matching request origin for SIWE", async () => {
    const oldCorsOrigin = process.env.CORS_ORIGIN;
    process.env.CORS_ORIGIN = "https://wcore.xyz,https://web-production-e72584.up.railway.app";
    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/auth/nonce?address=0x1234567890123456789012345678901234567890&chainId=1",
        headers: { origin: "https://web-production-e72584.up.railway.app" },
      });
      assert.equal(res.statusCode, 200);
      const data = JSON.parse(res.payload) as { message?: string };
      assert.ok(data.message?.startsWith("web-production-e72584.up.railway.app wants you to sign in"));
      assert.ok(data.message?.includes("URI: https://web-production-e72584.up.railway.app"));
    } finally {
      if (oldCorsOrigin == null) delete process.env.CORS_ORIGIN;
      else process.env.CORS_ORIGIN = oldCorsOrigin;
    }
  });

  test("GET /api/auth/nonce rejects missing address", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/nonce",
    });
    const data = JSON.parse(res.payload) as { error?: string };
    assert.ok(data.error);
  });

  test("POST /api/auth/login rejects invalid signature", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { message: "fake", signature: "0xbad", address: "0x1234567890123456789012345678901234567890" },
    });
    const data = JSON.parse(res.payload) as { error?: string };
    assert.ok(data.error);
  });

  test("POST /api/auth/login rejects without nonce", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { message: "WCORE Login\nWallet: 0xabc", signature: "0x" + "a".repeat(130), address: "0x1234567890123456789012345678901234567890" },
    });
    const data = JSON.parse(res.payload) as { error?: string };
    assert.equal(data.error, "invalid_or_expired_nonce");
  });

  test("POST /api/wallets creates a server-synced unsigned wallet without signature", async () => {
    const ownerAddress = "0x1000000000000000000000000000000000000001";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });
    const linkedAddress = "0x2000000000000000000000000000000000000002";

    const res = await app.inject({
      method: "POST",
      url: "/api/wallets",
      headers: authHeader(user.id, ownerAddress),
      payload: { address: linkedAddress, label: "Treasury", mode: "view_only" },
    });

    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.payload) as { wallet?: { address: string; label: string | null; verificationStatus: string }; error?: string };
    assert.equal(data.error, undefined);
    assert.equal(data.wallet?.address, linkedAddress.toLowerCase());
    assert.equal(data.wallet?.label, "Treasury");
    assert.equal(data.wallet?.verificationStatus, "UNSIGNED");
  });

  test("POST /api/wallets upgrades an existing unsigned wallet after valid signature", async () => {
    const ownerAddress = "0x3000000000000000000000000000000000000003";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });
    await prisma.linkedWallet.create({
      data: {
        userId: user.id,
        address: TEST_ACCOUNT.address.toLowerCase(),
        label: "Vault",
        chainType: "EVM",
        verificationStatus: "UNSIGNED",
      },
    });

    const nonceRes = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${TEST_ACCOUNT.address}`, headers: authHeader(user.id, ownerAddress) });
    const nonceData = JSON.parse(nonceRes.payload) as { message: string };
    const signature = await TEST_ACCOUNT.signMessage({ message: nonceData.message });

    const res = await app.inject({
      method: "POST",
      url: "/api/wallets",
      headers: authHeader(user.id, ownerAddress),
      payload: { address: TEST_ACCOUNT.address, label: "Vault", signature, message: nonceData.message },
    });

    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.payload) as { wallet?: { verificationStatus: string }; error?: string };
    assert.equal(data.error, undefined);
    assert.equal(data.wallet?.verificationStatus, "SIGNED");
  });

  test("POST /api/wallets rejects SVM signatures whose public key does not match the claimed address", async () => {
    const ownerAddress = "0x3100000000000000000000000000000000000003";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });
    const signerPrivateKey = new Uint8Array(32).fill(1);
    const signerPublicKey = ed25519.getPublicKey(signerPrivateKey);
    const claimedAddress = bs58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(2)));

    const nonceRes = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${claimedAddress}`, headers: authHeader(user.id, ownerAddress) });
    const nonceData = JSON.parse(nonceRes.payload) as { message: string };
    const signature = bs58.encode(ed25519.sign(new TextEncoder().encode(nonceData.message), signerPrivateKey));

    const res = await app.inject({
      method: "POST",
      url: "/api/wallets",
      headers: authHeader(user.id, ownerAddress),
      payload: { address: claimedAddress, signature, message: nonceData.message, publicKey: bs58.encode(signerPublicKey) },
    });

    assert.equal(res.statusCode, 400);
    const data = JSON.parse(res.payload) as { error?: string };
    assert.equal(data.error, "invalid_signature");
  });

  test("POST /api/wallets rejects Cosmos signatures whose public key does not match the claimed address", async () => {
    const ownerAddress = "0x3200000000000000000000000000000000000003";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });
    const signerPrivateKey = new Uint8Array(32).fill(3);
    const signerPublicKey = secp256k1.getPublicKey(signerPrivateKey, true);
    const otherPublicKey = secp256k1.getPublicKey(new Uint8Array(32).fill(4), true);
    const claimedAddress = toBech32("cosmos", ripemd160(sha256(otherPublicKey)));

    const nonceRes = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${claimedAddress}`, headers: authHeader(user.id, ownerAddress) });
    const nonceData = JSON.parse(nonceRes.payload) as { message: string };
    const msgBytes = new TextEncoder().encode(nonceData.message);
    const signature = toBase64(secp256k1.sign(sha256(sha256(msgBytes)), signerPrivateKey));

    const res = await app.inject({
      method: "POST",
      url: "/api/wallets",
      headers: authHeader(user.id, ownerAddress),
      payload: { address: claimedAddress, signature, message: nonceData.message, publicKey: toBase64(signerPublicKey) },
    });

    assert.equal(res.statusCode, 400);
    const data = JSON.parse(res.payload) as { error?: string };
    assert.equal(data.error, "invalid_signature");
  });

  test("GET /api/wallets/nonce needs a session, and its message names the account (A6)", async () => {
    const ownerAddress = "0x3300000000000000000000000000000000000003";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });
    const anonymous = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${TEST_ACCOUNT.address}` });
    assert.equal(anonymous.statusCode, 401);
    const res = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${TEST_ACCOUNT.address}`, headers: authHeader(user.id, ownerAddress) });
    const data = JSON.parse(res.payload) as { message: string };
    assert.match(data.message, new RegExp(`^Link this wallet to the WCORE account ${ownerAddress}\\.$`, "m"));
    // The form a wallet can compare with the page that asks for the signature (EIP-4361).
    const [first, wallet] = data.message.split("\n");
    const host = new URL(data.message.match(/^URI: (.+)$/m)![1]!).hostname;
    assert.equal(first, `${host} wants you to sign in with your Ethereum account:`);
    assert.equal(wallet, TEST_ACCOUNT.address.toLowerCase());
    assert.match(data.message, /^Chain ID: 1$/m);
    assert.match(data.message, /^Expiration Time: .+Z$/m);

    // The chain id is an Ethereum number: the message of another family does not carry one.
    for (const [address, family] of [["So11111111111111111111111111111111111111112", "Solana"], [`cosmos1${"q".repeat(38)}`, "Cosmos"]]) {
      const other = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${address}`, headers: authHeader(user.id, ownerAddress) });
      const { message } = JSON.parse(other.payload) as { message: string };
      assert.equal(message.split("\n")[0], `${host} wants you to sign in with your ${family} account:`);
      assert.doesNotMatch(message, /Chain ID/);
    }
  });

  test("a link signature issued for one account cannot link the wallet to another account (A6)", async () => {
    const [aAddress, bAddress] = ["0x3400000000000000000000000000000000000003", "0x3500000000000000000000000000000000000003"];
    await prisma.user.deleteMany({ where: { address: { in: [aAddress, bAddress] } } });
    const a = await prisma.user.create({ data: { address: aAddress } });
    const b = await prisma.user.create({ data: { address: bAddress } });
    await prisma.linkedWallet.deleteMany({ where: { address: TEST_ACCOUNT.address.toLowerCase(), verificationStatus: "SIGNED" } });

    const nonceRes = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${TEST_ACCOUNT.address}`, headers: authHeader(a.id, aAddress) });
    const { message } = JSON.parse(nonceRes.payload) as { message: string };
    const signature = await TEST_ACCOUNT.signMessage({ message });
    const payload = { address: TEST_ACCOUNT.address, signature, message };

    const asB = await app.inject({ method: "POST", url: "/api/wallets", headers: authHeader(b.id, bAddress), payload });
    assert.equal(asB.statusCode, 400);
    assert.equal((JSON.parse(asB.payload) as { error?: string }).error, "invalid_or_expired_nonce");

    const asA = await app.inject({ method: "POST", url: "/api/wallets", headers: authHeader(a.id, aAddress), payload });
    assert.equal(asA.statusCode, 200);
    assert.equal((JSON.parse(asA.payload) as { wallet?: { verificationStatus: string } }).wallet?.verificationStatus, "SIGNED");
    await prisma.linkedWallet.deleteMany({ where: { userId: a.id } });
  });

  test("a link message changed after issue is refused, even with its nonce (A6)", async () => {
    const ownerAddress = "0x3600000000000000000000000000000000000003";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });
    const nonceRes = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${TEST_ACCOUNT.address}`, headers: authHeader(user.id, ownerAddress) });
    const { message } = JSON.parse(nonceRes.payload) as { message: string };
    const altered = message.replace(/WCORE account .*$/m, "WCORE account someone-else.");
    assert.notEqual(altered, message);
    const signature = await TEST_ACCOUNT.signMessage({ message: altered });
    const res = await app.inject({ method: "POST", url: "/api/wallets", headers: authHeader(user.id, ownerAddress), payload: { address: TEST_ACCOUNT.address, signature, message: altered } });
    assert.equal(res.statusCode, 400);
    assert.equal((JSON.parse(res.payload) as { error?: string }).error, "invalid_or_expired_nonce");
  });

  test("a second sign-in nonce for an address no longer cancels the first one (A7)", async () => {
    const url = `/api/auth/nonce?address=${TEST_ACCOUNT.address}&chainId=1`;
    const first = JSON.parse((await app.inject({ method: "GET", url })).payload) as { message: string };
    await app.inject({ method: "GET", url }); // anyone may ask for a nonce for this address
    const signature = await TEST_ACCOUNT.signMessage({ message: first.message });
    const login = () => app.inject({ method: "POST", url: "/api/auth/login", payload: { message: first.message, signature, address: TEST_ACCOUNT.address } });
    const ok = await login();
    const body = JSON.parse(ok.payload) as { error?: string; user?: { address?: string } };
    assert.equal(body.error, undefined, `login refused: ${ok.payload.slice(0, 200)}`);
    const replay = JSON.parse((await login()).payload) as { error?: string };
    assert.equal(replay.error, "invalid_or_expired_nonce", "a nonce is single use");
  });

  test("sign-in accepts the message the server issued, character for character", async () => {
    const url = `/api/auth/nonce?address=${TEST_ACCOUNT.address}&chainId=1`;
    for (const alter of [
      (m: string) => m.replace("Sign in to WCORE.", "Sign in to WCORE"),
      (m: string) => m.replace("sign in with your Ethereum account:", "sign this message"),
      (m: string) => `${m}\n`,
    ]) {
      const { message } = JSON.parse((await app.inject({ method: "GET", url })).payload) as { message: string };
      const altered = alter(message);
      assert.notEqual(altered, message);
      const signature = await TEST_ACCOUNT.signMessage({ message: altered });
      const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { message: altered, signature, address: TEST_ACCOUNT.address } });
      assert.equal((JSON.parse(res.payload) as { error?: string }).error, "invalid_or_expired_nonce");
    }
  });

  test("a first sign-in succeeds whatever referral codes the other accounts hold", async () => {
    const account = privateKeyToAccount(`0x${"5a".repeat(32)}`);
    const address = account.address.toLowerCase();
    const other = "0x3700000000000000000000000000000000000003";
    await prisma.user.deleteMany({ where: { OR: [{ address: { in: [address, other] } }, { referralCode: address.slice(2, 10) }] } });
    await prisma.user.create({ data: { address: other, referralCode: address.slice(2, 10) } });
    try {
      const { message } = JSON.parse((await app.inject({ method: "GET", url: `/api/auth/nonce?address=${address}&chainId=1` })).payload) as { message: string };
      const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { message, signature: await account.signMessage({ message }), address } });
      const body = JSON.parse(res.payload) as { error?: string; user?: { address?: string } };
      assert.equal(body.error, undefined);
      assert.equal(body.user?.address, address);
      const created = await prisma.user.findUnique({ where: { address } });
      assert.match(created?.referralCode ?? "", /^[0-9a-f]{8}$/);
      assert.notEqual(created?.referralCode, address.slice(2, 10));
    } finally {
      await prisma.user.deleteMany({ where: { address: { in: [address, other] } } });
    }
  });

  test("two simultaneous sign-ins with the same nonce: only one succeeds", async () => {
    const url = `/api/auth/nonce?address=${TEST_ACCOUNT.address}&chainId=1`;
    const { message } = JSON.parse((await app.inject({ method: "GET", url })).payload) as { message: string };
    const signature = await TEST_ACCOUNT.signMessage({ message });
    const login = () => app.inject({ method: "POST", url: "/api/auth/login", payload: { message, signature, address: TEST_ACCOUNT.address } });
    const results = await Promise.all([login(), login()]);
    const errors = results.map((r) => (JSON.parse(r.payload) as { error?: string }).error);
    assert.equal(errors.filter((e) => e === undefined).length, 1, `exactly one sign-in must succeed: ${JSON.stringify(errors)}`);
    assert.equal(errors.filter((e) => e === "invalid_or_expired_nonce").length, 1);
  });

  test("two simultaneous wallet links with the same nonce: only one is accepted", async () => {
    const ownerAddress = "0x3600000000000000000000000000000000000004";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });
    const nonceRes = await app.inject({ method: "GET", url: `/api/wallets/nonce?address=${TEST_ACCOUNT.address}`, headers: authHeader(user.id, ownerAddress) });
    const { message } = JSON.parse(nonceRes.payload) as { message: string };
    const signature = await TEST_ACCOUNT.signMessage({ message });
    const link = () => app.inject({ method: "POST", url: "/api/wallets", headers: authHeader(user.id, ownerAddress), payload: { address: TEST_ACCOUNT.address, signature, message } });
    const codes = (await Promise.all([link(), link()])).map((r) => r.statusCode).sort();
    assert.deepEqual(codes, [200, 400]);
    await prisma.linkedWallet.deleteMany({ where: { userId: user.id } });
  });

  test("GET /api/leaderboard returns array", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/leaderboard",
    });
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.payload) as { leaderboard: unknown[] };
    assert.ok(Array.isArray(data.leaderboard));
  });

  // Regression: refresh token must NOT be accepted as an access token via Bearer header.
  // The auth fallback now checks payload.type === "access" (P2 fix).
  test("Bearer header rejects refresh token (type !== access)", async () => {
    const ownerAddress = "0x4000000000000000000000000000000000000004";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });

    // Sign a refresh token (type: "refresh")
    const refreshToken = jwt.sign(
      { sub: user.id, address: ownerAddress, type: "refresh", jti: "test-jti" },
      JWT_SECRET,
      { expiresIn: "7d" },
    );

    // Use it as Bearer — should NOT authenticate
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${refreshToken}` },
    });

    assert.equal(res.statusCode, 401);
    const data = JSON.parse(res.payload) as { error?: string };
    assert.equal(data.error, "not_authenticated");
  });

  // Regression: valid access token via Bearer should still work for backward compat.
  test("Bearer header accepts access token (type === access)", async () => {
    const ownerAddress = "0x4100000000000000000000000000000000000004";
    await prisma.user.deleteMany({ where: { address: ownerAddress } });
    const user = await prisma.user.create({ data: { address: ownerAddress } });

    const accessToken = jwt.sign(
      { sub: user.id, address: ownerAddress, type: "access" },
      JWT_SECRET,
      { expiresIn: "15m" },
    );

    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${accessToken}` },
    });

    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.payload) as { id?: string };
    assert.equal(data.id, user.id);
  });

});

test("profileView keeps wealth data (wallets, scan totals) for the signed-in owner only", async () => {
  const { profileView } = await import("./auth.js");
  const user = {
    address: "0xowner0000000000000000000000000000000001",
    score: 12, gmStreak: 3, longestStreak: 5,
    badges: [{ badge: { id: "b1", name: "Early" } }],
    wallets: [
      { id: "w1", address: "0xsigned", label: "Main", chainType: "EVM", verificationStatus: "SIGNED" },
      { id: "w2", address: "0xclaim", label: "Claim", chainType: "EVM", verificationStatus: "UNSIGNED" },
    ],
    scans: [{ chains: ["BASE"], totalEur: 1234.5, tokenCount: 7, createdAt: "2026-11-10T00:00:00Z" }],
  };

  for (const viewer of [undefined, null, "0xsomeoneelse000000000000000000000000000002"]) {
    const view = profileView(user, viewer);
    assert.deepEqual(view.wallets, [], `no wallet for viewer ${viewer}`);
    assert.deepEqual(view.recentScans, [], `no scan total for viewer ${viewer}`);
    assert.equal(view.score, 12);
    assert.equal(view.gmStreak, 3);
    assert.deepEqual(view.badges, [{ id: "b1", name: "Early" }]);
    assert.equal(JSON.stringify(view).includes("1234.5"), false);
    assert.equal(JSON.stringify(view).includes("Main"), false);
  }

  const own = profileView(user, "0xOWNER0000000000000000000000000000000001");
  assert.deepEqual(own.wallets.map((w) => w.id), ["w1"], "owner sees signed wallets only");
  assert.equal(own.recentScans[0]!.totalEur, 1234.5);
});
