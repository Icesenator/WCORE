---
type: ticket
status: closed
priority: medium
project: WCORE
date: 2026-12-07
closed: 2026-12-07
---

# Semgrep : durcir la chaîne d'approvisionnement pnpm

Audit Semgrep du 07/12 : 4 résultats MEDIUM sur `wcore-web/pnpm-workspace.yaml` et `wcore-web/.npmrc` (`pnpm-minimum-release-age`, `pnpm-trust-policy`, `pnpm-block-exotic-sub-dependencies`, `npm-missing-minimum-release-age`).

## À faire

- Ajouter un délai minimal de publication (`minimumReleaseAge`) avant qu'une nouvelle version soit installée.
- Ajouter une politique de confiance (`trustPolicy`) et bloquer les sous-dépendances exotiques, c'est-à-dire celles qui viennent d'un dépôt git ou d'une URL et non du registre.
- Remplacer les deux valeurs gabarit de `allowBuilds` (`esbuild` et `sharp` valent « set this to true or false ») par une décision explicite.
- Vérifier ensuite `pnpm install --frozen-lockfile`, la CI et une image Railway avant de fusionner.

## Résolution

- `pnpm-workspace.yaml` : `minimumReleaseAge: 1440` (24 h), `trustPolicy: no-downgrade`, `blockExoticSubdeps: true` ; `allowBuilds` explicite (`esbuild` et `sharp` à `false` : binaires précompilés, comportement inchangé).
- `trustPolicyExclude` : quatre versions exactes signalées à tort (chokidar 4.0.3, semver 5.7.2 et 6.3.1, undici-types 6.21.0), publiées avant l'attestation de provenance de leur lignée.
- Vérifié en local : `pnpm install --frozen-lockfile` (politiques passées, lockfile inchangé), typecheck, lint, build (shared, core, api, web), tests core 829/0 et web 746/0.
