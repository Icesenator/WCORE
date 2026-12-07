---
type: ticket
status: closed
priority: low
project: WCORE
date: 2026-12-07
closed: 2026-12-07
---

# Semgrep : tag GCM de longueur libre au déchiffrement des clés CEX

Audit Semgrep du 07/12 (règle `gcm-no-tag-length`). `decryptJson` dans `wcore-web/apps/api/src/plugins/cex.ts` créait le déchiffreur AES-256-GCM sans `authTagLength`. Node accepte alors un tag tronqué (jusqu'à 4 octets), ce qui affaiblit l'authentification du chiffré.

Risque faible : il faut pouvoir écrire dans la base pour l'exploiter.

## Résolution

`authTagLength: 16` est imposé au chiffrement et au déchiffrement. Les données déjà stockées portent un tag de 16 octets, la longueur par défaut : elles restent lisibles.