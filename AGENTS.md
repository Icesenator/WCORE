**Règles communes ProjetIA** : elles ne sont plus recopiées ici. Claude Code les charge au démarrage depuis `~/.claude/rules/projetia-regles-communes.md`, sur le PC de Florian ; si leur texte n'est pas dans tes consignes, lis ce fichier avant de travailler, et si tu ne peux pas le lire, dis-le avant d'agir. Elles se modifient seulement à la racine `D:\ProjetIA`.

Session sans accès à ce fichier ni à `D:\ProjetIA` (cloud, autre machine) : le dire à Florian avant d'agir, puis s'en tenir aux règles propres ci-dessous et à une branche de travail. Sans son accord direct : ni fusion, ni mise en production, ni suppression, ni opération financière, ni envoi ou publication en son nom (commentaire de PR ou d'issue compris), ni usage d'un secret, d'un compte ou d'une permission, ni partage de données personnelles, ni changement d'une règle ou d'une garde, ni question tranchée à sa place.

## Mission

Développer et exploiter le produit WCORE : le site wcore.xyz, son API et ses services Railway (dont le relais CEX), le registre de chaînes et les scripts associés. Le community management de @WCORExyz relève du sous-projet WCORE CM (`D:\ProjetIA\WCORE\CM`). Clé Orchestration : `wcoreRoot`.

### Séparation WCORE / Finances (règle de Florian du 04/12/2026)

Mot pour mot : « Tout ce qui touche à mes finances personnelles, c'est finance. Tout ce qui touche au site web WCore, à son API, à Railway, tout ça, c'est WCore. Je ne veux plus que l'agent WCore touche au classeur G-Sheet, tout simplement. Et je ne veux pas que finance touche au site web WCore. »

- WCORE ne lit ni n'écrit le classeur Invest 2.0, ne publie pas ses scripts Apps Script (même à la demande de Finances) et ne lance pas les scripts du dépôt qui y accèdent (`scripts/details-missing-rows.cjs`, `scripts/strat-tech-check.cjs`, `wcore-web/scripts/parity-gsheet-vs-web.cjs`). Toute demande sur le classeur va à Finances.
- Finances ne touche ni au site, ni à l'API, ni à Railway ; il consomme l'API.
- Nouvelle chaîne : WCORE l'ajoute au registre et à l'API, puis prévient Finances, qui ajoute l'onglet et le scan du classeur.
- Exceptions en cours, jusqu'à leur bascule (ordre de la racine du 04/12) : la neutralisation des copies de liaison clasp dans les dossiers de WCORE ; le relais ntfy et `trade-ack` de l'API (retiré sur message de Finances, plan LOT ACK) ; le contrôle Sentinel.

## graphify

Graphify's project-scoped graph path is `D:\ProjetIA\WCORE\graphify-out\graph.json`. `D:\ProjetIA\WCORE\.tmp\graphify-input` is the only extraction corpus.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Use WCORE memory in this order:
1. **Code structure first.** Use graft (section « Graft » below). When it does not answer, or for a path between two concepts, run a targeted `rtk graphify query "<question>" --graph "D:\ProjetIA\WCORE\graphify-out\graph.json"`, `rtk graphify path "<A>" "<B>" --graph "D:\ProjetIA\WCORE\graphify-out\graph.json"`, or `rtk graphify explain "<concept>" --graph "D:\ProjetIA\WCORE\graphify-out\graph.json"`.
2. **Markdown decisions/history second.** For WCORE rationale, decisions, plans, or history, search the project Markdown (`ROADMAP.md`, `Wiki/`, `journal/`, tickets with frontmatter) and read only the matching section or line range. Obsidian is no longer required (order of 2026-11-12); the vault may stay.
3. **Raw source last.** Use targeted file search and narrow source reads only when the first two layers do not answer the question or source verification is required.

Rules:
- For narrow questions, never read all of `graphify-out/graph.json`, `graphify-out/GRAPH_REPORT.md`, `ROADMAP.md`, `AGENTS.md`, or `CHANGELOG.md`. Do not broadly crawl Graphify output or the Markdown notes.
- Keep Graphify operations project-local. Do not use global graphs, install Git hooks, start watchers, or configure an LLM/backend.
- Code-only AST extraction needs no provider extras or API keys. Never request or expose provider keys for it.
- Never run `graphify extract` or `graphify update` directly from the repository root, and never extract `D:\ProjetIA\WCORE` or `.`. `D:\ProjetIA\WCORE\.tmp\graphify-input` is the only extraction corpus.
- Rebuild or refresh only with `npm run graphify:sync`.
- Never call the shared stager (`D:\ProjetIA\scripts\graphify-project.ps1`) directly for WCORE. It does not read this project's `.gitignore`, so local trees (`data/chrome-profile`, `.generated`, `graft`, `_vault`, `invest-gas`, `.worktrees`, `.claude`) leak into `.tmp/graphify-input`. Two WCORE-owned guards keep the published artifact clean: `scripts/graphify-prune-local-nodes.cjs` (chained after `graphify:sync`, keeps only nodes whose source is tracked by git) and `scripts/graph-artifact-guard.test.cjs` (run by `npm run test:scripts` and by the `graph-artifact-guard` CI job). The source is excluded too, via `.graphify-exclude` (read by the shared stager when present).
- graft stays the code graph. A manual Obsidian export (optional) must use `rtk graphify export obsidian --graph "D:\ProjetIA\WCORE\graphify-out\graph.json" --dir "D:\ProjetIA\WCORE\.generated\graphify"`.

## Session journaling (reflex, not optional)

Every session must be journaled continuously, not just at the end:
- Log at each milestone (task done, bug found/fixed, decision, config/file change).
- Target: a journal note (`journal/YYYY-MM-DD-*.md`), created if missing, then **append** at each milestone. Never rewrite the whole note.
- Minimal content: context, actions (files modified), results/verifications, lessons, status.
- If a session runs over ~30 min, journal at least once mid-session, even partially.

## Cross-project rules

See ../AGENTS.md:
1. **Data property** — collect proprietary data first, store locally
2. **Terminal + Markdown** — CLI scripts and plain Markdown notes (Obsidian optional since 2026-11-12)
3. **Wiki & Raw (Karpathy)** — write Raw first, distill to Wiki after
4. **Monthly audit** — 1st of every month, full system audit
5. **No learning loops** — every output verifiable against ground truth
6. **Session journaling** — continuous session logs (see above)
7. **Principle** — never build SEO projects with LLMs without rules 1-5
## Mémoire et notes

- Une décision s'écrit dans le Wiki ou la roadmap, puis dans le journal.
- Jamais de positions ni de montants exacts, ni de secrets, dans une mémoire ou une note publique.

## Nettoyage filigranes IA

- Aucun agent ne retire une marque de provenance IA de sa propre initiative, par aucun moyen ; seulement sur demande explicite de Florian, pour un contenu dont il est propriétaire (règle 9 de `D:\ProjetIA\AGENTS.md`).

## Autonomie et continuité (décisions de Florian : R-022 du 13/09, R-023 du 13/09, R-032)

Florian veut que l'agent agisse sans demander pour tout travail sûr, réversible ou sauvegardé, cohérent avec la roadmap, et qu'il ne s'arrête pas tant qu'un travail sûr et faisable existe. Un jalon atteint, des tests verts, un runtime sain, une reprise réussie ou un compte rendu ne sont pas des raisons de rendre la main : après chaque checkpoint, l'agent choisit le travail suivant et l'exécute.

- **Méthode** : l'agent choisit commandes, outils, ordre et découpage ; cela ne lui donne aucun droit nouveau sur les domaines soumis à un gate. Il corrige et refactore avec une justification technique, écrit et lance tests, build, lint et typecheck, met à jour docs, roadmap et contexte, et change de méthode quand une méthode échoue (sans répéter à l'identique la même tentative). Il crée, modifie, déplace ou supprime les fichiers du projet, écrit des scripts temporaires, utilise les outils locaux, ajoute une dépendance justifiée et fait des migrations réversibles. Pour trancher un choix normal sans demander : sécurité, conservation des données et des preuves, réversibilité, fiabilité, minimalité, simplicité, puis coût. Une revue n'est pas requise entre deux tâches normales.
- **Recherche** : quand la preuve suffit, il arrête de chercher et agit, sans viser la certitude absolue ; après un checkpoint, l'action suivante est concrète, jamais un plan.
- **Modèles** : un modèle, un fournisseur ou un backend inconnu n'est pas un gate ; `auto` est valide ; une restriction exige une preuve technique ou un ordre explicite de Florian.
- **Runtime** : il gère seul le runtime qui appartient clairement à WCORE (lancer, arrêter, relancer, ports locaux), après avoir identifié le propriétaire et préservé l'état avant toute action destructive ; jamais le runtime d'un autre projet sans propriété démontrée.
- **Reprise** : après un crash, un redémarrage ou une interruption, il relit la roadmap, `review-context.md` et les preuves sur disque, reconstruit l'état réel, puis reprend le premier travail incomplet sans redemander la permission ni refaire une enquête déjà prouvée.
- **Priorités** : (1) gate ou événement devenu exigible ; (2) tâche active reprenable ; (3) plus haute priorité TODO faisable ; (4) tâche bloquée dont la condition de reprise a disparu ; (5) anomalie de surveillance qualifiée ; (6) maintenance bornée et justifiée. Pas de P2 quand une P1 faisable existe, sauf raison écrite ; pas de travail inventé pour paraître actif. Une tâche soumise à une échéance n'empêche pas le reste du travail ; à son échéance, l'agent finit le micro-pas en cours, fait un checkpoint, exécute cette tâche, vérifie, puis reprend.
- **Goulot** (Florian, 24/12/2026, à la racine) : avant d'améliorer, mesure ce qui limite le résultat visé en ce moment (utilisateur, coût, délai) ; traite cela d'abord, puis remesure, car le goulot se déplace. Le reste attend, sauf une urgence (sécurité, données fausses, service en panne).
- **Identifiants** : toute nouvelle tâche ou anomalie qualifiée reçoit un `PRIORITY_ID` stable `P<0-3>-<DOMAINE>-<NOM>` (`P0-SEC/PROD/DATA-*`, `P1-GOV/REL/OBS/DATA-*`, `P2-CHAIN/CM/MAINT-*`, `P3-DOC/OPT-*`) inscrit dans `ROADMAP.md`, jamais recyclé ni renommé (`-RETRY`, `-FINAL`, `-2` ou nouvel ID après un redémarrage sont interdits) : même tâche, même ID jusqu'à `DONE`.
- **Checkpoint** : il écrit `CURRENT_TASK=`, `CURRENT_PRIORITY_ID=`, `CURRENT_PHASE=`, `LAST_COMPLETED_MILESTONE=`, `CURRENT_FACTS=`, `CURRENT_ASSUMPTIONS=`, `OPEN_UNKNOWNS=`, `NEXT_SAFE_ACTION=`, `BLOCKERS=` (et `WATCHERS=`, `TIME_GATES=`, `ACTIVE_EXECUTION_TASK=` si utile).
- **Pause** : quand rien d'utile n'est faisable maintenant mais qu'une responsabilité reste active, une pause bornée suivie d'une nouvelle vérification est normale ; pas de boucle d'interrogation serrée, pas de travail artificiel. Une revérification automatique n'est annoncée que si un mécanisme persistant du projet est prouvé ; sinon l'écrire `AUTOMATIC_RECHECK=NOT_YET_PROVEN`.
- Hard blockers légitimes (seuls motifs d'arrêt) : secret requis sans autorisation d'accès ; permission système/ACL réellement absente ; owner externe indispensable ; action externe irréversible non autorisée ; risque sérieux de corruption/perte de données ou de preuve ; conflit d'ordres explicites irréconciliables ; impossibilité de préserver un invariant critique ; frontière de propriété runtime impossible à établir avant une action destructive. Avant de bloquer : tout le travail sûr possible, puis HARD_BLOCKER= / WORK_COMPLETED= / WHY_NO_SAFE_CONTINUATION= / EXACT_UNBLOCK_CONDITION= / NEXT_ACTION_AFTER_UNBLOCK=. Jamais bloquer pour hésitation, choix d'implémentation, UNKNOWN secondaire, backend inconnu, test rouge récupérable, erreur de commande, pluralité de solutions, absence de certitude parfaite, interruption précédente ou reboot. Une tâche bloquée n'est pas un agent bloqué : enregistrer le blocage et sa condition de reprise, puis passer au travail suivant.
- **Rendre la main** : seulement sur instruction explicite de Florian, ou quand trois conditions sont réunies : un hard blocker, plus aucun travail sûr faisable, plus aucun autre travail de la roadmap faisable. Dans ce cas, écrire TRUE_HARD_BLOCKER_GATED= / ALL_SAFE_WORK_EXHAUSTED= / NO_OTHER_ACTIONABLE_ROADMAP_WORK= / WORK_COMPLETED= / WHY_NO_SAFE_CONTINUATION= / EXACT_UNBLOCK_CONDITION= / NEXT_ACTION_AFTER_UNBLOCK=.
- Sécurité : l'autonomie sur la méthode ne justifie jamais exposition de secrets, publication de credentials, contournement d'ACL/OS, destruction aveugle, manipulation du runtime d'un autre projet sans preuve d'owner, faux succès ou fabrication de preuve. Les gates existants (kill/restart, Chrome, dépause, cycle, POST, Corr-id, ACK, secrets/credentials, actions destructives, permissions externes) ne sont pas levés par cette politique.

<!-- graft:start -->
## Graft — repo context graph

This repo is indexed in `graft/`: small linked markdown nodes that explain each
system and carry exact file:line spans, kept in sync with the code through git.

For ANY task here — understanding how something works, finding where code lives,
or scoping a change — get context from the graph before grepping or opening
source files. Re-ask freely (it's cheap) and reuse literal identifiers you
already have (symbol, error string, file name) as the query. New to this repo?
Run `graft map` first — a token-budgeted orientation (dir clusters, hubs,
hotspots), no LLM, no key.

- Run `graft ask "<your question>" --source` → ranked nodes with the relevant
  code spans inlined (each hit's ≤8-line crux by default; `--full` for whole
  definitions when the crux isn't enough). Match the tool to the task shape:
  for understanding or editing, the top node IS the answer — cite its
  `covers:` file:line spans and edit straight from `--source`. For
  exhaustive tasks ("every occurrence / every caller of this pattern"), ranked
  results are top-N, not complete — run `graft grep "<literal>"` instead
  (exhaustive over indexed files, grouped by enclosing symbol), falling back
  to raw `grep -rn` only for unindexed files.
- `graft skeleton <file>` → every definition's signature + span, ~10× cheaper
  than reading the file; use it to skim an API surface.
- `graft callers <symbol>` gives precomputed, exact edges — who calls this.
  Add `--direction out` for what it calls, or `--depth N` to walk
  transitively for the full blast radius. For structural questions, skip
  ranking and use this directly.
- Or browse: `graft/INDEX.md` lists every node; follow the links.
- Monorepos and folders of multiple repos rank fairly across sub-projects —
  hits carry `[scope/]` labels naming which one they're from. Narrow with
  `graft ask "<task>" --in <scope>/` once you know where you're working.

If a returned span is truncated ("+N more lines"), open the file at that exact
range before finalizing. Only open source files when a node genuinely lacks a
needed detail, and then at the exact file:line the node points to — never
re-read whole files.

After big code changes, refresh the graph with `graft build` (deterministic,
no API key, $0).
<!-- graft:end -->

---
## Page X et community management

Le community management de @WCORExyz relève de WCORE CM (`CM/AGENTS.md`), qui en porte les règles, dont le gate R-024. Depuis cette session : aucune publication, réponse ni autre action qui écrit sur X (la lecture demandée par la garde de fraîcheur, en fin de fichier, reste permise), aucune connexion de wallet ni signature, aucune métrique inventée. Une demande qui concerne la page X se transmet à la session de WCORE CM.

## 9bis. Contexte de revue (obligatoire)

Mettre à jour `review-context.md`, à la racine du projet, quand l'état a changé : à chaque jalon,
avant une demande de revue, et avant de rendre la main, y compris sur un blocage ou une erreur. C'est la source que lisent les agents et les
arbitres pour leurs revues : il doit donc être factuel, vérifiable et assez complet pour juger sans
autre source, sans plafond de taille qui tronquerait l'état utile. Exclure les secrets (clés, tokens,
credentials, .env) et les identifiants runtime réels ; utiliser uniquement des alias
anonymisés. Signaler les sources indisponibles sans inventer de données.

Les sections suivantes sont un minimum de structure ; ajouter toute section ou tout
détail nécessaire à un état exhaustif :

- `## État actuel` : objectif courant, mode actif, invariants
- `## Terminé depuis la dernière revue` : commits, tests verts, décisions
- `## En cours / bloqué` : tâche active, blocages
- `## Questions pour la revue` : ce que les arbitres doivent vérifier/arbitrer
- `## Invariants à préserver` : ce qui ne doit jamais être cassé

<!-- ORCHESTRATION_CONSULTATION_20261217 -->
## Consultation des agents d'Orchestration

Bloc commun à tous les projets, posé par Orchestration (`node D:\ProjetIA\Orchestration\tools\apply-consultation-block.mjs`) : ne pas le modifier ici ; les règles propres au projet vont dans la section qui le suit. Règles : socle commun ci-dessus, `D:\ProjetIA\AGENTS.md` (§4) et `D:\ProjetIA\Orchestration\AGENTS.md` ; mode d'emploi : skill `orchestration`.
- Agent pour un avis, une revue ou une sous-traitance : `node D:\ProjetIA\Orchestration\tools\review-pick.mjs --project wcoreRoot --risk normal|high [--needs-folder]` ; il donne les commandes à lancer.
- Projets connus : `projetia`, `orchestration`, `wcoreCm`. Message à l'un d'eux : direct à sa session principale, doublé d'un signal pour la trace (`node D:\ProjetIA\tools\signal\signal.mjs send --from wcoreRoot --to <clé> --subject "…" --body-file <fichier>`).
- Signaux reçus : `node D:\ProjetIA\tools\signal\signal.mjs list --project wcoreRoot` en début de tour ; clôture par `done`.
- Une consigne de Florian se transmet dans la question à l'agent consulté (Codex : `--operator-decision "<consigne>"`).
<!-- /ORCHESTRATION_CONSULTATION_20261217 -->

<!-- CONSULTATION_REGLES_PROPRES -->
## Consultation : règles propres au projet

- Budget : modèle et effort choisis automatiquement d'après l'usage réel de Codex, avec la même logique que BudgetIA. Niveau de tâche par défaut de ce projet : `standard`. Un refus pour budget (code 6) se respecte ; seul l'opérateur peut le lever.
- **Après la réponse** : chaque objection est corrigée, ou réfutée avec une preuve. Les réponses des agents ne sont pas des preuves et n’ouvrent aucun gate.
- **Priorité : opérateur > agents.** Un échange se termine sur ACCORD sans objection, ou quand plus personne n’a de fait nouveau ; au plus 3 allers-retours par sujet.
- **Confidentialité (autorisation opérateur du 10/11).** Codex peut lire ce dossier, et son contenu passe donc par OpenAI. Ce que les agents reçoivent suit les règles communes (« Aucune limite de contenu pour les agents »). Le dépôt restant public, aucune donnée privée ni secret n'est recopié dans un fichier versionné, un commit ou une PR. Le verrou d'export des CORE Root vers le FULL KIT CRS n'est pas levé. Preuve : `D:\ProjetIA\Orchestration\RAW\2026-11-10-wcore-root-codex-consultation-authority.md`.
- **Sous-traitance** : selon les règles communes (« Sous-traitance d'office »), par `node D:\ProjetIA\Orchestration\tools\codex-supervisor.mjs --project wcoreRoot --delegate --question "<travail>"` ou `node D:\ProjetIA\Orchestration\tools\proxy-opinion.mjs --project wcoreRoot --delegate --question "<travail>"`. Vérification sans dépense : `node D:\ProjetIA\Orchestration\tools\codex-supervisor.mjs --project wcoreRoot --check`. En cas de refus de l'outil (budget, erreur technique, fichier non éligible), l'agent passe par un autre agent ou fait le travail lui-même. Pour une édition : `--delegate --write --allow <fichiers> --test-cmd '[…]'`, faite dans le vrai dossier sous sauvegarde de l'outil, avec contrôle croisé par un autre agent ; l'agent du projet relit le diff, vérifie le résultat sur ses sources, commite et reste responsable. Le code du site, de l'API et leurs tests sont éligibles : les éditions bornées (renommage, remplacement de classes, traductions, tests) y partent d'office. Jamais de sous-traitance pour une décision d'autorisation ou une opération gated.
<!-- /CONSULTATION_REGLES_PROPRES -->

## Échanges entre agents
Les échanges entre agents passent par les signaux de boîte (`node D:\ProjetIA\tools\signal\signal.mjs send`) et par les messages entre sessions.

<!-- CHILD_SIDE_FRESHNESS_GUARD (WCORE-owned, durable) -->
IN_TURN_CONTINUITY_REQUIRED=TRUE
CHILD_SIDE_FRESHNESS_GUARD=TRUE
GARDE: avant CHAQUE micro-etape potentiellement longue, executer
`node scripts/cm-continuity-runner.cjs --guard-check --budget-ms=<duree estimee ms>`.
Si `action_required=REFRESH_X_NOW` (age >= 12 min, ou age+budget > 15 min) : suspendre le non-CM,
faire une VRAIE lecture X (CDP 9222), qualifier, puis `--x-observed` (JAMAIS sans lecture reelle), puis reprendre.
Le resident est un CAPTEUR (SENSOR_ONLY) : il n injecte aucun message et ne peut PAS reveiller le modele.
Historique des gaps X : `node scripts/cm-continuity-runner.cjs --coverage-ledger`.
SENSOR_CAN_WAKE_MODEL=FALSE ; POST_TURN_AUTO_REINVOKE_PROVEN=FALSE ; AUTOMATIC_RECHECK_PROVEN=FALSE.
