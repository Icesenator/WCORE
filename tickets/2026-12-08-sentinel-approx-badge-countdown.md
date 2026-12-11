---
type: ticket
status: closed
priority: low
project: WCORE
date: 2026-12-08
---

# Sentinel : compte à rebours à l'heure près sur le badge d'une échéance approximative

Relevé par Codex en revue de la PR 276. Pour une échéance marquée `approximate` (Kite, Neon EVM), la date et le compte à rebours principal affichent « vers le … (heure non annoncée) » et « ≈ ». En revanche, l'infobulle et le libellé accessible du badge affichent encore un compte à rebours à l'heure près, calculé sur l'heure retenue en interne (début de journée UTC).

Le défaut est antérieur à la PR 276.

## À faire

- Faire passer l'infobulle et le libellé accessible du badge par `formatDeadlineCountdown(ms, approximate)`.
- Ajouter un test.
- Revoir aussi le libellé « attendu ces jours-ci », pensé pour un arrêt de réseau, quand l'échéance est une date limite de retrait (« before December 31 »).

## Résolution (11/12/2026)

- L'infobulle et le libellé accessible du badge passent par `formatDeadlineCountdown` (fonction `sentinelBadgeTitle`, testée).
- Pendant les deux jours qui suivent une échéance approximative, une date limite pour agir (retrait, unstake, réclamation) affiche « date limite atteinte » ; « attendu ces jours-ci » reste réservé à l'arrêt du réseau.
