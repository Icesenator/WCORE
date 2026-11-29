# Bouton « Trade fait » de la page privée (jeton dédié) : mode d'emploi

Deux routes étroites de l'API pour une page privée (Apps Script, appel côté serveur). Aucune valeur de jeton n'est écrite ici ni dans le dépôt : seuls les NOMS des variables apparaissent.

## Ce que fait le jeton, et ce qu'il ne fait jamais

- `GET /api/ops/trade-ack/pending` : liste les notifications de rééquilibrage que la page peut acquitter maintenant, sous forme de couples `{category, occurrence}` avec les heures (`notifiedAt`, `expiresAt`). Aucun montant, symbole ni plateforme.
- `POST /api/ops/trade-ack/mark` avec `{category: "crypto"|"action", occurrence}` : enregistre l'accusé exactement comme le bouton ntfy du téléphone (même verrou, mêmes lignes, mêmes clés). Réponses : `200 {ok:true}`, `200 {ok:true, duplicate:true}` (déjà acquittée ou prise), `404 not_pending` (inconnue, trop ancienne ou lien expiré), `400`, `401`, `429`, `503`.
- L'effet réel d'un accusé : le classeur relit les comptes à son prochain passage (toutes les 10 min). Jamais un ordre, un virement ou une lecture de solde.
- Le jeton `x-trade-ack-token` n'ouvre rien d'autre : ni `/api/gsheet/*`, ni notifications, ni sessions. Le jeton `x-gsheet-token` n'ouvre pas ces deux routes.

## Règles de décision (une seule fonction, `tradeAckState`)

1. Lien expiré (6 h après l'envoi, à la seconde près) ou occurrence inconnue ou incomplète : refusé, même si l'accusé a déjà été pris.
2. Accusé déjà pris : no-op `duplicate`.
3. Accusé frais (au plus 2 h, bornes incluses) non pris : no-op `duplicate`.
4. Accusé de plus de 2 h jamais pris : listé de nouveau, `mark` le réactive (comportement du bouton ntfy, inchangé).
5. Aucun accusé : listé, `mark` le crée.

## Réglages (variables du service `api`, lues à CHAQUE requête)

| Variable | Rôle |
|---|---|
| `TRADE_ACK_PAGE_ENABLED` | `true` ou `1` pour activer. Absent, vide ou autre : les deux routes répondent 404 (comme une route inconnue). Valeur par défaut au déploiement : `false`. |
| `TRADE_ACK_PAGE_TOKEN` | Jeton courant (au moins 32 caractères). Vide : routes désactivées, même si le suivant est rempli. |
| `TRADE_ACK_PAGE_TOKEN_NEXT` | Jeton suivant, facultatif, accepté en même temps que le courant (rotation sans coupure). |

Le jeton est généré et posé par Florian seul (Railway et propriétés du script de la page). Il ne passe jamais par une session Claude, un message, un fichier suivi ou un journal. Un changement de variable sur Railway redéploie le service.

## Limites

- Budget métier (partagé par les deux routes et les deux emplacements de jeton, pas par IP) : 10 requêtes par minute et 30 par heure ; au-delà : `429`.
- Le budget est partagé entre `pending` et `mark` : la page ne doit PAS interroger `pending` en boucle (pas de rafraîchissement automatique fréquent) ; charger la liste à l'ouverture de la page ou sur un rafraîchissement manuel, et garder le budget pour les `mark`.
- Tentatives refusées (sans jeton, mauvais jeton, jeton du classeur) : seulement un petit compteur par IP et 10 minutes (20), qui ne consomme jamais le budget métier et n'est jamais consulté pour une requête valide (les serveurs Apps Script partagent des IP).
- Panne du magasin de compteurs : `503`, aucun accusé enregistré (échec fermé).
- Aucun CORS : appel de serveur à serveur seulement. Le jeton n'est jamais journalisé.

## Marche à suivre (Florian)

1. Déploiement de l'API avec `TRADE_ACK_PAGE_ENABLED=false` (par défaut) : les routes sont en 404.
2. Après deux ACCORD de superviseurs sur le code : Florian génère un jeton d'au moins 32 caractères aléatoires, le pose dans Railway (`TRADE_ACK_PAGE_TOKEN`) et dans les propriétés du script de la page, puis passe `TRADE_ACK_PAGE_ENABLED` à `true`.
3. Première validation : à la prochaine VRAIE alerte de rééquilibrage, Florian appuie sur le bouton de la page. Pas d'essai avec une occurrence factice en production (son accusé déclencherait une vraie relecture) ; les essais factices se font sur une base de test.
4. Rotation : poser le nouveau jeton dans `TRADE_ACK_PAGE_TOKEN_NEXT` et dans la page, puis le passer en courant et vider le suivant.

## Retour arrière

1. `TRADE_ACK_PAGE_ENABLED=false` (routes en 404 immédiatement).
2. Vider `TRADE_ACK_PAGE_TOKEN` et `TRADE_ACK_PAGE_TOKEN_NEXT`.
3. Si besoin, purger les accusés de la page non pris (`purgeUntakenPageAcks`, sous le verrou commun ; ne touche jamais une ligne prise ni réactivée par le bouton ntfy). Les accusés déjà enregistrés restent prenables par le classeur pendant 2 h au plus.
4. Revert de la PR.
