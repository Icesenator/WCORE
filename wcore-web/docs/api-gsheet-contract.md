# Contrat de l'API `/api/gsheet/*` (WCORE)

Statut : documentation de l'existant, établie le 28/11/2026 par lecture du code (inventaire statique, tests lus mais non exécutés pour cet inventaire), **corrigée le 29/11/2026 contre `origin/master` (26bc456a)** : le premier inventaire portait sur un checkout plus ancien et décrivait une route retirée (`GET /cache/get`) en omettant `POST /kraken/balances`. Les numéros de ligne cités sont indicatifs (ils bougent à chaque commit) ; la source de vérité reste le code. Ce document ne contient aucune donnée personnelle. Les chemins sont relatifs à `wcore-web/apps/api/src` sauf mention contraire ; `core/` désigne `wcore-web/packages/core/src`.

Ce que ce document ne garantit pas : il n'existe pas de spécification OpenAPI ; la source de vérité reste le code. Il n'y a **aucun versionnage** de ces routes (ni segment de chemin, ni en-tête, ni `Accept-Version`). Seule la structure FX porte `fxMetadata.version:1`.

## 1. Règles communes

- Les neuf routes métier ne sont enregistrées que si `GSHEET_API_TOKEN` est configuré.
- Authentification : en-tête `x-gsheet-token` comparé en temps constant. Absent ou faux : `401 {error:"unauthorized"}`. Le cookie et le Bearer du middleware global ne suffisent pas. Pas de HMAC entrant. (`plugins/gsheet.ts:1138–1145,1342–1352`, `server-helpers.ts:95–106`)
- Limite de débit : compteur `catch_all` partagé, **par IP effective**, fenêtre fixe de 60 s, 120 requêtes par défaut (`RATE_LIMIT_CATCH_ALL`). Dépassement : `429 {error:"rate_limited",message}`. (`server.ts:167–172`, `server-helpers.ts:281–299`)
- Corps JSON : `Content-Type: application/json`, plafond 1 Mio ; `400` JSON invalide ou vide, `413` trop gros, `415` type non pris en charge. Erreurs du framework : `{statusCode,error,message,code?}`. Erreurs métier : `{error:string}` (avec `ok:false` pour `notify` et `trade-ack/take`).
- Aucun délai global de traitement HTTP ; seuls des délais internes par source existent.
- Les chemins ci-dessous sont relatifs à `/api/gsheet`.

## 2. Routes

| Méthode et chemin | Entrée | Réponse `200` | Erreurs |
|---|---|---|---|
| `POST /kraken/balances` | corps facultatif `{nonceFloor}` (chaîne de 1 à 19 chiffres, dernier nonce connu du classeur) | résultat du fournisseur de soldes Kraken côté serveur (`ok:true` et soldes), `Cache-Control: no-store` | `503 kraken_unavailable`, ou le statut et l'erreur du fournisseur avec `resumeAt` éventuel |
| `DELETE /cache/price` | query `chain`, `contract` | `{ok:true,key:"price:{chain}:{contract}"}` | `400 chain_and_contract_required`, `503 cache_unavailable` |
| `GET /stocks/portfolio` | query facultative `fresh=true`, `symbols` (ignoré) | `{ok,generatedAt,ownerAddress,dynamicLimit,holdingsStale,rows[],stats}` | `400 unexpected_query`, `503 stock_portfolio_unavailable` |
| `GET /crypto/portfolio` | query facultative `fresh=true` | `{ok,generatedAt,rows:[{canonicalSymbol,name,rank,priceEur,marketCapEur}],stats:{ranked,unpriced}}` | `400 unexpected_query`, `503 crypto_portfolio_unavailable` |
| `POST /prices` | `{chain:string,tokens:string[]}` (au plus 100 contrats uniques) | `{ok,chain,fxRate,prices:Record<contrat,{priceEur,priceUsd,source,priceTs?}>,missing[]}` | `400 missing_chain\|missing_tokens\|invalid_tokens\|too_many_tokens`, `404 chain_not_found`, `503 price_batch_failed` |
| `POST /scan` | `{address,chain,forceRefresh?,strictTokens?,customTokens?[≤200],heldContracts?[≤300]}` | `{ok,chain,chainName,vm,timestamp,native,tokens[],totalValueEur,errors[],degraded,fxRate,scanMs,…}` | `400 missing_address\|missing_chain\|invalid_*\|too_many_*`, `404 chain_not_found` |
| `POST /fx-telemetry` | `{rate,ts?,sources?,runtime?,fxMetadata?}` | `{ok:true,key}` | `400 invalid_rate`, `503 telemetry_disabled` |
| `POST /notify` | `{event:"test"}` ou `{event:"strat_rebalance",category,occurrence,…}` | `{ok,sent,duplicate?}` | `400 invalid_body`, `409 pending`, `422 ntfy_refused`, `429 daily_cap`, `502`, `503` |
| `POST /trade-ack/take` | aucun | `{ok,categories[],acks[]}` | `503 ack_disabled\|unavailable` |

Notes par route :

- **`/scan`** : un wallet et une chaîne par appel ; le format de l'adresse est contrôlé par le moteur de la chaîne. Une chaîne désactivée ou une exception de scan renvoie `200` avec `ok:true`, `degraded:true`, résultats vides et une erreur `[WEB_SCAN_ERROR]`. La réparation de prix est limitée par défaut à 24 jetons. Le schéma des jetons dépend du moteur (EVM, SVM, Cosmos, TON) et n'est pas fermé. (`plugins/gsheet.ts:1232–1315`)
- **`/prices`** : ne renvoie que des prix EUR finis et strictement positifs ; concurrence par défaut de 3 jetons. (`plugins/gsheet.ts:1207–1230`)
- **`/stocks/portfolio`** : jusqu'à 5 000 titres demandés, 300 lignes classées plus les positions détenues ; `ownerAddress` est le wallet propriétaire configuré côté serveur. (`stocks/stock-portfolio.ts`)
- **`/notify`** : quota partagé de 20 envois par 24 h (`NTFY_DAILY_CAP`). **`/trade-ack/take`** : prise au plus une fois, dans les 2 h suivant l'acquittement.
- **`/kraken/balances`** : `POST` et `no-store`, car chaque appel peut consommer un nonce Kraken ; l'API est l'appelant unique de Kraken (le classeur ne signe plus rien) ; la réponse contient des soldes de compte (donnée financière), le détenteur du jeton les lit. (`plugins/gsheet.ts`)
- `GET /cache/get` (lecture d'une clé quelconque du cache) **n'existe plus** : retiré, avec un test qui garantit son absence (`plugins/gsheet.test.ts`, « cache/get route is removed »).
- `HEAD` existe pour `/stocks/portfolio` et `/crypto/portfolio`. `OPTIONS` relève du CORS générique sans authentification ; `x-gsheet-token` n'est pas dans la liste des en-têtes CORS autorisés.

## 3. Adresses, IP et conservation (important pour la confidentialité)

Ce qui est **prouvé par le code** :

1. **Journaux de requêtes (Pino/Fastify)** : au niveau `info`, chaque requête journalise `method`, `url`, `host`, **`remoteAddress` (IP effective)** et `remotePort`, puis le statut et la durée. Le corps et les en-têtes ne sont pas journalisés. Le masquage de l'URL ne vise que les liens d'acquittement ; **toute adresse placée dans une query ou un paramètre d'URL serait donc journalisée avec l'IP**. L'adresse de `POST /scan` est dans le corps, donc absente du journal de requête. Les messages d'avertissement peuvent reprendre des messages d'erreur non expurgés. (`server.ts:54–80`, `trust-proxy.ts`)
2. **Redis** : le scan met en cache des clés qui contiennent **le wallet en clair**, par moteur : EVM `disc:`/`native:`/`bal_cache:`/`token:`…`:{wallet}` (24 h pour la découverte, 1 h pour les soldes, 10 min pour les portefeuilles vides) ; SVM, Cosmos et TON de 24 h à 1 h, avec des marqueurs « vide » de 2 min. L'IP figure dans la clé `rate_limit:catch_all:ip:{IP}`, TTL fixe de 60 s. Les TTL sont appliqués par `SET … PX`. (`core/engines/*`, `server-helpers.ts:281–299`)
3. **PostgreSQL** : aucune table ne stocke le wallet scanné ni l'IP. `scam_verdicts` et `scam_scan_logs` contiennent des adresses de **contrats** de jetons (pas du wallet), sans purge trouvée. `ops_events` (notify et trade-ack) ne contient qu'une empreinte dérivée et l'occurrence, purgé au-delà de 2 j (7 j au plus). (`prisma/schema.prisma`, `plugins/gsheet-notify.ts`)
4. **Métriques** : agrégats en mémoire et snapshots PostgreSQL sans dimension wallet ni IP, purgés au-delà de 7 j. Aucun export de traces.
5. **Corrélation dans Redis** : pendant au plus 60 s, la clé de limite de débit (qui contient l'IP) et les clés de cache de solde ou de découverte (qui contiennent le wallet) coexistent dans le même Redis. Aucun lien explicite n'est stocké entre les deux ; mais quiconque peut lire Redis pourrait rapprocher une IP et un wallet par la seule proximité temporelle des écritures. Redis est donc à traiter comme une source de données sensibles.
6. **Aucune route ne lit le cache sans restriction** : l'ancienne route `GET /cache/get`, qui lisait n'importe quelle clé du magasin derrière le seul jeton, a été **retirée**. Seule `DELETE /cache/price` touche le cache (suppression d'une clé `price:{chain}:{contract}`, jamais de lecture). Une version antérieure de ce document décrivait encore l'ancienne route (erreur corrigée le 29/11/2026).
7. **Wallet propriétaire exposé** : `GET /stocks/portfolio` renvoie `ownerAddress`, le wallet configuré côté serveur, à tout porteur du jeton (`stocks/stock-portfolio.ts`).
8. **Limite de débit et appels depuis Apps Script** (exploitation, non mesuré) : le compteur `catch_all` est par IP effective. Les appels émis depuis un script Google partent très probablement d'adresses sortantes mutualisées entre utilisateurs de Google : leur quota de 120 requêtes par 60 s peut alors être partagé et déclencher des `429` sans abus du client. À confirmer par une mesure avant de s'y fier pour un volume élevé.

Ce qui **n'est pas établi** par le code et qui est à vérifier côté exploitation avant d'annoncer une durée de conservation : la rétention des journaux de l'hébergeur (Railway), la persistance et les sauvegardes de Redis et de PostgreSQL, et ce que conservent les fournisseurs RPC et explorateurs appelés pendant un scan.

Recommandations pour un client qui veut limiter l'empreinte : utiliser `POST /scan` (adresse dans le corps), jamais de GET avec une adresse dans l'URL ; ne pas mettre d'adresse dans `sources` de `/fx-telemetry` ; traiter `x-gsheet-token` comme un secret : il ouvre le scan, les prix, les portefeuilles (dont `ownerAddress`), les soldes Kraken (`/kraken/balances`), l'envoi de notifications et la prise des accusés ; ne pas envoyer d'adresse avant d'avoir confirmé la durée de conservation de l'hébergeur.
