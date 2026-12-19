// Reads the tombstone ids of packages/shared/src/chain-lifecycle.ts without executing TypeScript
// (the audit runs in a Node-only CI job). Only the ids arrays inside the RETIRED_CHAINS list count:
// an `ids` array anywhere else in the file must never exempt a chain from the audit.
export function retiredIdsFromSource(source) {
  const start = source.indexOf("const RETIRED_CHAINS");
  const open = start < 0 ? -1 : source.indexOf("= [", start);
  const end = open < 0 ? -1 : source.indexOf("\n];", open);
  if (end < 0) throw new Error("RETIRED_CHAINS list not found in chain-lifecycle.ts");
  // Comments never count: an example `ids` array written in one would exempt a live chain.
  const list = source.slice(open, end).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const ids = [...list.matchAll(/\bids:\s*(\[[^\]\r\n]*\])/g)].flatMap((match) => JSON.parse(match[1]));
  if (ids.length === 0) throw new Error("No retired chain identifiers found in chain-lifecycle.ts");
  return new Set(ids.map((id) => String(id).toLowerCase()));
}
