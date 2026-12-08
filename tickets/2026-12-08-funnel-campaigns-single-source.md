---
type: ticket
status: open
priority: low
project: WCORE
date: 2026-12-08
---

# Liste des campagnes du tunnel écrite deux fois (Web et API)

Relevé par le second avis de la revue de la PR 277 (campagnes `x_pinned` et `x_post`). Ce défaut existait avant cette PR.

- La liste fermée des campagnes est écrite deux fois : une dans `apps/api/src/schemas.ts` (enum Zod, à deux endroits), une dans `apps/web/lib/funnel-analytics.ts` (`FunnelCampaign` et `normalizeCampaign`).
- Le risque : si une campagne n'est ajoutée que côté Web, l'API refuse l'événement (400). `trackFunnelEvent` avale cette erreur, si bien que les événements sont perdus sans bruit.
- Piste : une constante commune dans `@wcore/shared`, lue par l'enum Zod et par la normalisation du Web.
