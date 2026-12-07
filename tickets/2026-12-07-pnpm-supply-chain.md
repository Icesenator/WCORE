---
type: ticket
status: open
priority: medium
project: WCORE
date: 2026-12-07
---

# Semgrep : durcir la chaîne d'approvisionnement pnpm

Audit Semgrep du 07/12 : 4 résultats MEDIUM sur `wcore-web/pnpm-workspace.yaml` et `wcore-web/.npmrc` (`pnpm-minimum-release-age`, `pnpm-trust-policy`, `pnpm-block-exotic-sub-dependencies`, `npm-missing-minimum-release-age`).

## À faire

- Ajouter un délai minimal de publication (`minimumReleaseAge`) avant qu'une nouvelle version soit installée.
- Ajouter une politique de confiance (`trustPolicy`) et bloquer les sous-dépendances exotiques, c'est-à-dire celles qui viennent d'un dépôt git ou d'une URL et non du registre.
- Remplacer les deux valeurs gabarit de `allowBuilds` (`esbuild` et `sharp` valent « set this to true or false ») par une décision explicite.
- Vérifier ensuite `pnpm install --frozen-lockfile`, la CI et une image Railway avant de fusionner.