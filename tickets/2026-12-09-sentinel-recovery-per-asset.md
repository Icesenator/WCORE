---
type: ticket
status: open
priority: low
project: WCORE
date: 2026-12-09
---

# Sentinel : une seule valeur de récupération par fiche, quel que soit l'actif

Relevé par Codex lors de la revue de la PR 278 (fiche Zilliqa).

- `recoveryAfterShutdown` vaut pour toute la fiche. Pour Zilliqa, la reprise sur Ethereum ne couvre que le ZIL d'un portefeuille ordinaire ou en staking. Un portefeuille qui ne détient que d'autres jetons voit pourtant, après le gel, « récupération prévue ».
- Contournement actuel : la note de la fiche (FR et EN) dit explicitement que la page ne couvre pas les autres jetons.
- Piste : un état de récupération par actif (par exemple `recoveryAssets`), sur le modèle de `DeadlineFact.assets`, lu par `evaluateChain`.
