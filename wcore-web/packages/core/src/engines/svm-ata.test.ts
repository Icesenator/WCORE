import { test } from "node:test";
import assert from "node:assert/strict";
import { associatedTokenAddress } from "./svm-ata.js";

const PROGRAMS = {
  spl: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "2022": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
} as const;

// Public wallets, addresses read on mainnet on 2026-12-22: owner, mint, token account.
const ON_CHAIN: Array<[string, string, string, keyof typeof PROGRAMS]> = [
  ["vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg", "HyU5k4ZKMkLNnbuZDAGvwxTXbxubAcdJNYcotAre2fBL", "23JU2CbfV1ChU12DTd7t3WpDsMW1Z1f39gPr5wzWiEdy", "spl"],
  ["vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg", "C4TJbSnUyhdKhAV2emVPMbFfazHRSXvY2sQvk3sh4XjE", "5WoEaebSMJteWbsWYzqxgvufM9mAQaZzWU6A24ZdaxR2", "spl"],
  ["vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg", "FS66v5XYtJAFo14LiPz5HT93EUMAHmYipCfQhLpU4ss8", "6qnXV9v8ZXMJ3yH8PVVBWtPCzptBM9XiKvzJ2bSAkF9Z", "spl"],
  ["vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "9jrTvdU2Am3UmgSAX8EKS9wwrSufkWRbZzEukDogqpQg", "spl"],
  ["vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg", "Fxgdfsy1Z5Mvh53o69s2Ev6TGxtAJ1RQ5RJ5moCpKmQZ", "ASoLSGaCGGXYX1L5GML6k1Z2gqvqFaqPgpjqU4eJSroT", "spl"],
  ["vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg", "5YNgH2XbHo2dhdFGxWVNxLTMz1GE5goUV7bQmWDvt8Sc", "AZkESE1HyUW2wnFF6V556rwQWV8YXrRaZHcupPhibh6x", "spl"],
  ["vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg", "55USDUivJLe4L1kY64XK1nDPAqbphG6nRpTjk2iZ5PwG", "FyGEmTsWd8s1hyyXSjqzw3NUWDSeLHGoL8gREUjVkUac", "spl"],
  ["vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg", "FbvoNxSK7tcWhgk8B57DLYWEfLagZN2qBnaUDNi18ZAc", "GwHEn8D4G7YDJXyJwEfGHbSvTxpHYhE6x7qfkG1tZPMm", "spl"],
  ["9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "FJW95bhsDM9wS1cyzHCENSPyKZEXDSFstktsoN3VAfNt", "13jZmJ2j8TZ6G3Myp6PTDe2pHcibK8dFY1WMPtshryzk", "2022"],
  ["9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "B7iAwKSxgtFwjR7ZLLo3MPDiddLd6rGp4qLh4wiUFkog", "14XhCEQYWP3Qb99tDowUyHVQgECFc5Mu8XebNwr76Jt2", "2022"],
  ["9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "bioJ9JTqW62MLz7UKHU69gtKhPpGi1BQhccj2kmSvUJ", "5THMvbZPhTEHjAx9LtAfExJmDDJFpRCS2jJQ3Hinxbc", "2022"],
  ["9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "HEMWJXYYLyCTjfJyhUMVnBTe1ST21oxjthznVZ1xpump", "Kxg9jeY26jZGE3LcuxJqGheuPkxrYK1GAtuLZV95TcH", "2022"],
  ["9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "GeCt8hTyVGXK2oM9T9EGwmtcwprmMM4iimTyG18npump", "SfabnWmVWXvzeiBeHthoSQ6mNXgCHPsWFN8aCvWMuBm", "2022"],
  ["9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "GcDnf5naWSQNwnZKLX4X44yHRYUJs6qZ6r1HD8KtBcNJ", "UnAZbXqyqBhXFvzj1qWRvttspexwgTbXU58NgJfrY5z", "2022"],
];

test("associatedTokenAddress matches accounts read on chain, for both token programs", () => {
  for (const [owner, mint, account, program] of ON_CHAIN) {
    assert.equal(associatedTokenAddress(owner, mint, PROGRAMS[program]), account);
  }
});

test("associatedTokenAddress rejects what is not a 32-byte address", () => {
  const [owner, mint] = ON_CHAIN[0]!;
  assert.equal(associatedTokenAddress(owner, "0x0000000000000000000000000000000000000001", PROGRAMS.spl), null);
  assert.equal(associatedTokenAddress(owner, mint.slice(0, 20), PROGRAMS.spl), null);
});
