// A retired network whose old endpoint now serves its announced successor is not a config error.
// Only the exact (chain, successor) pair is accepted: any other value still fails the check.
//
// GRAVITY: Gravity Alpha (1625) stopped on 2026-11-01 and rpc.gravity.xyz now serves Gravity L1
// (127001), the successor recorded in the Chain Sentinel registry. Scans ignore that endpoint.
const KNOWN_SUCCESSORS = { GRAVITY: 127001 };

export function verdictForServedChainId(chainKey, configured, served) {
  if (served === configured) return "match";
  return KNOWN_SUCCESSORS[chainKey] === served ? "successor" : "mismatch";
}
