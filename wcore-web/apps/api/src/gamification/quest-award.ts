import type { PrismaClient } from "@wcore/db";

// Quete attribuee par le serveur a la fin d'un scan authentifie. Avant ce module, aucune quete n'etait
// jamais attribuee : la seule ecriture de user_quests etait POST /api/quests/:questId/complete (sans
// verification, retiree le 17/12/2026), que le site n'appelait pas. La quete first_scan (25 points, semee en production) restait donc hors d'atteinte, et le
// classement, qui promet « Connect and scan to appear here », restait vide (aucun score positif).
export const FIRST_SCAN_QUEST_KEY = "first_scan";

export interface QuestAwardOutcome {
  awarded: boolean;
  scoreReward: number;
}

// Idempotent et sur sous concurrence : l'insertion passe par la contrainte unique (userId, questId) avec
// skipDuplicates, et le score n'est credite que si une ligne a vraiment ete inseree, dans la meme transaction.
// Un rejeu de job, deux scans simultanes ou une quete deja reclamee a la main ne creditent donc jamais deux fois.
export async function awardQuestOnce(
  prisma: Pick<PrismaClient, "$transaction">,
  userId: string,
  questKey: string,
): Promise<QuestAwardOutcome> {
  return prisma.$transaction(async (tx) => {
    const quest = await tx.quest.findUnique({ where: { key: questKey }, select: { id: true, scoreReward: true } });
    if (!quest) return { awarded: false, scoreReward: 0 };
    const { count } = await tx.userQuest.createMany({ data: [{ userId, questId: quest.id }], skipDuplicates: true });
    if (count !== 1) return { awarded: false, scoreReward: 0 };
    await tx.user.update({ where: { id: userId }, data: { score: { increment: quest.scoreReward } } });
    return { awarded: true, scoreReward: quest.scoreReward };
  });
}

// Une chaine compte comme scannee avec la meme regle que le job asynchrone (plugins/scan.ts, statut "done") :
// sans erreur, meme si le portefeuille est vide, ou avec des jetons malgre une erreur partielle. Un scan dont
// toutes les chaines ont echoue ne rapporte donc la quete sur aucun parcours (synchrone, lot, asynchrone).
export function isScannedChain(chain: { errors: readonly unknown[]; tokens: readonly unknown[] }): boolean {
  return chain.errors.length === 0 || chain.tokens.length > 0;
}

// Criteres des quetes de scan (P2-GAM-QUEST-CRITERIA, 20/12/2026), tous verifies sur le resultat du scan
// et attribues une seule fois par compte (contrainte unique userId/questId) :
// - first_scan : au moins une chaine scannee (isScannedChain) ;
// - scan_10_chains (« Explorer ») : au moins 10 chaines DISTINCTES scannees pour un meme portefeuille dans une
//   requete (une chaine repetee dans la demande ne compte qu'une fois) ;
// - multi_wallet : au moins 3 portefeuilles distincts avec une chaine scannee dans une meme requete (lot).
// daily_gm et whale_watch sont retirees : un GM rapporte deja ses points chaque jour (la quete le paierait
// deux fois), et l'adresse scannee n'est pas prouvee appartenir au compte, donc un seuil de valeur se
// contourne en scannant n'importe quelle adresse publique. Leurs lignes restent en base ; seule la liste
// publique les cache, et les points deja attribues ne sont pas touches.
export const EXPLORER_QUEST_KEY = "scan_10_chains";
export const MULTI_WALLET_QUEST_KEY = "multi_wallet";
export const EXPLORER_MIN_CHAINS = 10;
export const MULTI_WALLET_MIN_WALLETS = 3;
export const RETIRED_QUEST_KEYS: ReadonlySet<string> = new Set(["daily_gm", "whale_watch"]);

export interface ScannedWallet {
  address: string;
  scannedChainKeys: readonly string[];
}

// Une adresse EVM ne depend pas de la casse ; les autres formats (base58, bech32) restent tels quels.
function walletIdentity(address: string): string {
  return /^0x[0-9a-f]+$/i.test(address) ? address.toLowerCase() : address;
}

export function scanQuestKeys(wallets: readonly ScannedWallet[]): string[] {
  // validateChains met les cles en majuscules sans dedoublonner, et getChain ne connait aucun alias :
  // la cle en majuscules suffit a identifier une chaine.
  const chainsByWallet = new Map<string, Set<string>>();
  for (const w of wallets) {
    if (w.scannedChainKeys.length === 0) continue;
    const id = walletIdentity(w.address);
    const set = chainsByWallet.get(id) ?? new Set<string>();
    for (const key of w.scannedChainKeys) set.add(key.toUpperCase());
    chainsByWallet.set(id, set);
  }
  if (chainsByWallet.size === 0) return [];
  const keys = [FIRST_SCAN_QUEST_KEY];
  if (Math.max(...[...chainsByWallet.values()].map((s) => s.size)) >= EXPLORER_MIN_CHAINS) keys.push(EXPLORER_QUEST_KEY);
  if (chainsByWallet.size >= MULTI_WALLET_MIN_WALLETS) keys.push(MULTI_WALLET_QUEST_KEY);
  return keys;
}

// Appel des routes de scan : ne leve jamais et n'attend rien du resultat, pour ne pas retarder ni faire
// echouer le scan lui-meme. Chaque quete est tentee meme si une autre echoue.
export async function awardScanQuests(prisma: Pick<PrismaClient, "$transaction">, userId: string, wallets: readonly ScannedWallet[]): Promise<void> {
  for (const key of scanQuestKeys(wallets)) {
    try {
      await awardQuestOnce(prisma, userId, key);
    } catch (err) {
      console.error(`awardScanQuests(${key}) failed:`, err instanceof Error ? err.message : String(err));
    }
  }
}
