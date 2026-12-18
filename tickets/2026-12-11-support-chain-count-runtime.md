---
type: ticket
status: closed
priority: low
project: WCORE
date: 2026-12-11
---

# /support annonce 142 chaînes, le reste du site et l'API 143

Relevé par WCORE CM le 11/12 en production.

## Constat (11/12)

- `/support` est rendue à chaque requête (`dynamic = "force-dynamic"`) : description et pied de page à 142.
- `/about` et l'accueil sont figées au build (`x-nextjs-prerender`) : 143. `/api/chains` de l'API sert 143 chaînes.
- Toutes ces pages lisent `getCoverageStats().chainConfigCount` (`apps/web/lib/coverage.ts`), qui compte les fichiers de `../../chain-registry/chains` au moment de l'appel, plus `WEB_ONLY_CHAIN_KEYS`, et retombe sur 143 écrit en dur si le dossier est introuvable.
- En local, avec le dossier du dépôt (143 fichiers suivis, tous importés par `index.ts`), le calcul donne 143.
- L'écart vient donc du contenu de `/app/chain-registry/chains` dans l'image de production (serveur Next autonome, fichiers tracés, `.ts` copiés puis `.js` compilés par `Dockerfile.railway`). Cause exacte non établie sans accès au conteneur.

## Piste

Ne plus lire le système de fichiers à l'exécution : figer le nombre au build (constante générée ou import du registre), ou le lire depuis la même source que l'API, puis un test qui compare ce nombre au registre.

## Correctif (17/12, boucle hebdomadaire)

- Le nombre n'est plus lu sur le disque au moment de la requête : `next.config.mjs` relève, au build ou au démarrage du dev, les clés et identifiants des chaînes listées par `chain-registry/chains/index.ts` et les passe par `env` ; `lib/coverage.ts` applique `isRetiredChain` et ajoute `WEB_ONLY_CHAIN_KEYS`. Plus de valeur de repli écrite en dur.
- Écrit par Codex (sous-traitance, deux tours : le premier importait le registre et cassait le build local), relu par l'agent du projet. Build local réussi ; `next start` local : `/support` et `/about` à 143.
