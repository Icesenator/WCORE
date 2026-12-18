import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildHeaders } from "./lib/security-headers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Read only at build/dev configuration time, never from a page request. Use the
// generated index, not directory contents (Railway also has compiled .js files).
const registryDir = path.resolve(__dirname, "../../chain-registry/chains");
const registryIndex = readFileSync(path.join(registryDir, "index.ts"), "utf8");
const registryIdentities = Array.from(
  registryIndex.matchAll(/import \{ (\w+) \} from "\.\/(\w+)\.js";/g),
  ([, entryKey, file]) => {
    const source = readFileSync(path.join(registryDir, `${file}.ts`), "utf8");
    const key = source.match(/\bkey\s*:\s*["']([^"']+)["']/)?.[1];
    const id = source.match(/\bCHAIN_ID\s*:\s*["']?(0x[\da-f]+|\d+)/i)?.[1];
    if (!key) throw new Error(`Missing generated chain key: ${file}`);
    // Same form as RETIRED_CHAINS: a decimal chain id (a hex CHAIN_ID such as 0x0504 becomes 1284).
    return [entryKey, key, id ? String(Number(id)) : ""];
  },
);
if (!registryIdentities.length) throw new Error("Empty generated chain registry");

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next inlines this snapshot in server code; retirement stays in @wcore/shared.
  env: { WCORE_COVERAGE_REGISTRY: JSON.stringify(registryIdentities) },
  output: "standalone",
  // Monorepo: without this, Next emits the standalone server at
  // .next/standalone/server.js (tracing root = app dir), but the CI webServer
  // and the postbuild script expect .next/standalone/apps/web/server.js.
  // Pointing to the pnpm workspace root restores the apps/web prefix.
  outputFileTracingRoot: path.join(__dirname, "../../"),
  reactStrictMode: true,
  transpilePackages: ["@wcore/shared"],
  typedRoutes: false,
  // Matching of routes AND of header `source` patterns becomes case-sensitive. Without it Next.js matches
  // case-insensitively and applies headers before resolving the route, so /CMC/crypto/bubbles/EMBED would
  // receive the embed framing exception while rendering the generic 404 (see lib/security-headers.mjs).
  // Consequence: a URL with a capital letter in a static segment (e.g. /Profile) is now a 404.
  experimental: { caseSensitiveRoutes: true },
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "raw.githubusercontent.com" },
      { protocol: "https", hostname: "assets.coingecko.com" },
    ],
  },
  async headers() {
    return buildHeaders();
  },
};

export default nextConfig;
