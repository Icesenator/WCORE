---
type: ticket
status: open
priority: P2
id: P2-CHAIN-SENTINEL-BANNER-ASSETS
created: 2026-12-12
---

# Sentinel : le bandeau du portefeuille ne tient pas compte des actifs détenus

Constat (revue Codex de la PR 299) : `SentinelWalletAlert.tsx` affiche l'échéance et l'état de récupération de la chaîne, sans la note. Sur Cyber, un détenteur du seul CYBER y voit le compte à rebours du bridge et « annoncée, non ouverte », alors que sa réclamation sur BNB Chain est ouverte : l'information n'est que sur la page Sentinel.

À décider : afficher la note (ou une indication par actif) dans le bandeau, ou filtrer l'échéance selon les actifs détenus. Vaut pour toutes les chaînes à échéance limitée à certains actifs.
