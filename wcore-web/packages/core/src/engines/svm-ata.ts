import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";

const ATA_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/**
 * Associated token account of a wallet for a mint, under one token program: the first program
 * address that is not an ed25519 point. Null when an input is not a 32-byte base58 address (a mint
 * whose case was lost usually still decodes: the caller must check that the mint exists).
 */
export function associatedTokenAddress(owner: string, mint: string, tokenProgram: string): string | null {
  let seeds: Uint8Array[];
  try { seeds = [owner, tokenProgram, mint].map((value) => bs58.decode(value)); } catch { return null; }
  if (seeds.some((seed) => seed.length !== 32)) return null;
  for (let bump = 255; bump >= 0; bump--) {
    const address = createHash("sha256")
      .update(Buffer.concat([...seeds, Uint8Array.of(bump), bs58.decode(ATA_PROGRAM_ID), Buffer.from("ProgramDerivedAddress")]))
      .digest();
    if (!isCurvePoint(address)) return bs58.encode(address);
  }
  return null;
}

function isCurvePoint(bytes: Uint8Array): boolean {
  try { ed25519.Point.fromBytes(Uint8Array.from(bytes)); return true; } catch { return false; }
}
