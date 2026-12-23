import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPublicHttp, assertResolvesPublic, isPrivateAddress, safeFetch, UnsafeUrlError } from "./safe-http.js";

// The resolver is injected so these assertions never depend on real DNS.
const resolvesTo = (...addresses: string[]) => async () => addresses.map((address) => ({ address }));

test("isPrivateAddress covers the ranges the old regex missed", () => {
  // fd00::/8 is half of the IPv6 unique-local block and used to pass.
  assert.equal(isPrivateAddress("fd12:3456::1"), true);
  assert.equal(isPrivateAddress("fc00::1"), true);
  // Carrier-grade NAT.
  assert.equal(isPrivateAddress("100.64.0.1"), true);
  // Cloud metadata, the reason this guard exists.
  assert.equal(isPrivateAddress("169.254.169.254"), true);
  // IPv4-mapped IPv6 must be judged on the embedded address.
  assert.equal(isPrivateAddress("::ffff:169.254.169.254"), true);
  assert.equal(isPrivateAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateAddress("0.0.0.0"), true);
  assert.equal(isPrivateAddress("::"), true);
  assert.equal(isPrivateAddress("::1"), true);
  assert.equal(isPrivateAddress("fe80::1"), true);
  assert.equal(isPrivateAddress("224.0.0.1"), true);
  assert.equal(isPrivateAddress("198.18.0.1"), true);
});

test("isPrivateAddress lets real public addresses through", () => {
  assert.equal(isPrivateAddress("1.1.1.1"), false);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
  assert.equal(isPrivateAddress("172.15.0.1"), false); // just outside 172.16/12
  assert.equal(isPrivateAddress("172.32.0.1"), false);
  assert.equal(isPrivateAddress("100.63.255.255"), false); // just outside CGNAT
});

test("isPrivateAddress refuses anything it cannot parse", () => {
  assert.equal(isPrivateAddress("not-an-ip"), true);
  assert.equal(isPrivateAddress("999.1.1.1"), true);
  assert.equal(isPrivateAddress(""), true);
});

test("assertPublicHttp rejects private literals and bad protocols", () => {
  assert.throws(() => assertPublicHttp("http://127.0.0.1:6379"), UnsafeUrlError);
  assert.throws(() => assertPublicHttp("http://169.254.169.254/latest/meta-data"), UnsafeUrlError);
  assert.throws(() => assertPublicHttp("http://[::1]:8545"), UnsafeUrlError);
  assert.throws(() => assertPublicHttp("http://[fd00::1]:8545"), UnsafeUrlError);
  assert.throws(() => assertPublicHttp("file:///etc/passwd"), UnsafeUrlError);
  assert.throws(() => assertPublicHttp("http://localhost:4000"), UnsafeUrlError);
  assert.throws(() => assertPublicHttp("http://redis.internal"), UnsafeUrlError);
  assert.throws(() => assertPublicHttp("not a url"), UnsafeUrlError);
});

test("assertPublicHttp accepts ordinary public endpoints", () => {
  assert.equal(assertPublicHttp("https://mainnet.base.org").hostname, "mainnet.base.org");
  assert.equal(assertPublicHttp("https://1.1.1.1/rpc").hostname, "1.1.1.1");
});

test("assertResolvesPublic rejects a public name pointing at a private address", async () => {
  // A name can be perfectly public and still resolve to the metadata endpoint, which
  // is exactly what the hostname check alone cannot see.
  await assert.rejects(
    assertResolvesPublic(new URL("http://rpc.example.com/"), resolvesTo("169.254.169.254")),
    (e: unknown) => e instanceof UnsafeUrlError && /dns_rebind_169\.254\.169\.254/.test((e as Error).message),
  );
});

test("assertResolvesPublic rejects when any single record is private", async () => {
  // One public A record next to a private AAAA record used to pass, because only a
  // single IPv4 address was ever resolved.
  await assert.rejects(
    assertResolvesPublic(new URL("http://rpc.example.com/"), resolvesTo("8.8.8.8", "fd00::1")),
    UnsafeUrlError,
  );
});

test("assertResolvesPublic accepts a fully public name and skips literals", async () => {
  await assertResolvesPublic(new URL("http://rpc.example.com/"), resolvesTo("8.8.8.8", "2606:4700::1111"));
  // An IP literal needs no DNS at all; the resolver must not even be consulted.
  await assertResolvesPublic(new URL("http://1.1.1.1/"), async () => { throw new Error("resolver must not run"); });
});

test("assertResolvesPublic fails closed on resolver errors and empty results", async () => {
  await assert.rejects(
    assertResolvesPublic(new URL("http://rpc.example.com/"), async () => { throw new Error("ENOTFOUND"); }),
    (e: unknown) => e instanceof UnsafeUrlError && /dns_lookup_failed/.test(e.message),
  );
  await assert.rejects(
    assertResolvesPublic(new URL("http://rpc.example.com/"), resolvesTo()),
    (e: unknown) => e instanceof UnsafeUrlError && /dns_no_addresses/.test(e.message),
  );
});

test("safeFetch blocks the request before it is issued", async () => {
  let called = false;
  const fetchImpl = (async () => { called = true; return new Response("{}"); }) as unknown as typeof fetch;

  await assert.rejects(
    safeFetch("http://rpc.example.com", undefined, { resolveAddresses: resolvesTo("10.0.0.5"), fetchImpl }),
    UnsafeUrlError,
  );
  assert.equal(called, false, "the fetch must never be issued for a private target");
});

test("safeFetch passes a legitimate endpoint through untouched", async () => {
  let seen: string | undefined;
  const fetchImpl = (async (input: URL) => { seen = String(input); return new Response("{}"); }) as unknown as typeof fetch;

  const res = await safeFetch("https://mainnet.base.org/", undefined, {
    resolveAddresses: resolvesTo("8.8.8.8"),
    fetchImpl,
  });
  assert.equal(res.status, 200);
  assert.equal(seen, "https://mainnet.base.org/");
});

test("safeFetch connects only to an address it has checked, even when the name changes in between", async () => {
  const { createServer } = await import("node:http");
  let reached = 0;
  const server = createServer((_req, res) => { reached++; res.end("inside"); }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as { port: number };
    let asked = 0;
    const flips = async () => [{ address: ++asked === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }];
    await assert.rejects(
      safeFetch(`http://rebind.example.com:${port}/`, undefined, { resolveAddresses: flips }),
      (e: unknown) => e instanceof UnsafeUrlError && /dns_rebind_127\.0\.0\.1/.test(e.message),
    );
    assert.equal(asked, 2, "the connection asked again");
    assert.equal(reached, 0);
  } finally { server.close(); }
});

test("safeFetch rejects a redirect to a private address before following it", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: URL) => {
    seen.push(String(input));
    return new Response(null, { status: 302, headers: { location: "http://metadata.example/latest" } });
  }) as unknown as typeof fetch;

  await assert.rejects(
    safeFetch("https://public.example/start", undefined, {
      resolveAddresses: async (host) => resolvesTo(host === "metadata.example" ? "169.254.169.254" : "8.8.8.8")(),
      fetchImpl,
    }),
    UnsafeUrlError,
  );
  assert.deepEqual(seen, ["https://public.example/start"]);
});

test("safeFetch follows and validates a public redirect", async () => {
  const seen: Array<{ url: string; redirect: RequestInit["redirect"] }> = [];
  const fetchImpl = (async (input: URL, requestInit?: RequestInit) => {
    seen.push({ url: String(input), redirect: requestInit?.redirect });
    if (seen.length === 1) {
      return new Response(null, { status: 302, headers: { location: "https://target.example/rpc" } });
    }
    return new Response("ok");
  }) as unknown as typeof fetch;

  const response = await safeFetch("https://source.example/start", undefined, {
    resolveAddresses: resolvesTo("8.8.8.8"),
    fetchImpl,
  });
  assert.equal(await response.text(), "ok");
  assert.deepEqual(seen, [
    { url: "https://source.example/start", redirect: "manual" },
    { url: "https://target.example/rpc", redirect: "manual" },
  ]);
});

test("safeFetch rejects redirect loops and excess redirects", async () => {
  const loopFetch = (async (input: URL) => new Response(null, {
    status: 302,
    headers: { location: String(input).endsWith("/a") ? "/b" : "/a" },
  })) as unknown as typeof fetch;
  await assert.rejects(
    safeFetch("https://public.example/a", undefined, { resolveAddresses: resolvesTo("8.8.8.8"), fetchImpl: loopFetch }),
    (e: unknown) => e instanceof UnsafeUrlError && /redirect_loop/.test(e.message),
  );

  let calls = 0;
  const endlessFetch = (async () => new Response(null, {
    status: 302,
    headers: { location: `/hop-${++calls}` },
  })) as unknown as typeof fetch;
  await assert.rejects(
    safeFetch("https://public.example/start", undefined, {
      resolveAddresses: resolvesTo("8.8.8.8"),
      fetchImpl: endlessFetch,
    }),
    (e: unknown) => e instanceof UnsafeUrlError && /too_many_redirects/.test(e.message),
  );
  assert.equal(calls, 6);
});

test("safeFetch sends nothing when it cannot check the address it connects to", async () => {
  const { createServer } = await import("node:http");
  let reached = 0;
  const server = createServer((_req, res) => { reached++; res.end("inside"); }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const agents = globalThis as unknown as Record<symbol, unknown>;
  const name = Symbol.for("undici.globalDispatcher.1");
  const agent = agents[name];
  let lookups = 0;
  try {
    agents[name] = undefined;
    await assert.rejects(
      safeFetch(`http://rebind.example.com:${(server.address() as { port: number }).port}/`, undefined, { resolveAddresses: async () => { lookups++; return [{ address: "8.8.8.8" }]; } }),
      (e: unknown) => e instanceof UnsafeUrlError && /address_check_unavailable/.test(e.message),
    );
    assert.deepEqual([reached, lookups], [0, 0]);
  } finally {
    agents[name] = agent;
    server.close();
  }
});

test("a host with several addresses is refused as soon as one of them is private, IPv6 included", async () => {
  for (const address of ["fd00::1", "::1", "10.0.0.5"]) {
    const resolveAddresses = async () => [{ address: "8.8.8.8" }, { address: "2606:4700:4700::1111" }, { address }];
    await assert.rejects(assertResolvesPublic(new URL("https://mixed.example/"), resolveAddresses), UnsafeUrlError, address);
  }
  await assertResolvesPublic(new URL("https://public.example/"), async () => [{ address: "8.8.8.8" }, { address: "2606:4700:4700::1111" }]);
});

test("safeFetch applies fetch redirect method semantics", async () => {
  for (const [status, expectedMethod] of [[301, "GET"], [302, "GET"], [303, "GET"], [307, "POST"], [308, "POST"]] as const) {
    const methods: string[] = [];
    const fetchImpl = (async (_input: URL, requestInit?: RequestInit) => {
      methods.push(requestInit?.method ?? "GET");
      return methods.length === 1
        ? new Response(null, { status, headers: { location: "/target" } })
        : new Response("ok");
    }) as unknown as typeof fetch;
    await safeFetch("https://public.example/start", { method: "POST", body: "payload" }, {
      resolveAddresses: resolvesTo("8.8.8.8"),
      fetchImpl,
    });
    assert.deepEqual(methods, ["POST", expectedMethod], `status ${status}`);
  }
});

test("isPrivateAddress judges an IPv4 address embedded in IPv6 whatever its spelling", () => {
  // The URL parser rewrites [::ffff:169.254.169.254] to its hexadecimal form.
  assert.equal(new URL("http://[::ffff:169.254.169.254]/").hostname, "[::ffff:a9fe:a9fe]");
  assert.equal(isPrivateAddress("::ffff:a9fe:a9fe"), true);            // metadata
  assert.equal(isPrivateAddress("::ffff:7f00:1"), true);               // loopback
  assert.equal(isPrivateAddress("::ffff:a00:1"), true);                // 10.0.0.1
  assert.equal(isPrivateAddress("::a9fe:a9fe"), true);                 // IPv4-compatible
  assert.equal(isPrivateAddress("0:0:0:0:0:ffff:a9fe:a9fe"), true);    // not compressed
  assert.equal(isPrivateAddress("0000:0000:0000:0000:0000:ffff:c0a8:0001"), true);
  // A public address stays public under the same spelling.
  assert.equal(isPrivateAddress("::ffff:808:808"), false);
  assert.equal(isPrivateAddress("::ffff:8.8.8.8"), false);
  // Anything that is not a well-formed IPv6 address is refused.
  assert.equal(isPrivateAddress("::ffff:zzzz:1"), true);
  assert.equal(isPrivateAddress("1::2::3"), true);
});

test("assertPublicHttp refuses a private IPv4 written as IPv4-mapped IPv6", () => {
  for (const host of ["[::ffff:169.254.169.254]", "[::ffff:127.0.0.1]", "[::ffff:10.0.0.1]", "[::ffff:a9fe:a9fe]"]) {
    assert.throws(() => assertPublicHttp(`http://${host}/latest/meta-data`), UnsafeUrlError, host);
  }
});
