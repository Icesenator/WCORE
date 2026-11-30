# Lot 0 « WCORE autonome » — brief de revue (haut risque : configuration de déploiement)

Objectif : le site, l'API et le relais CEX de WCORE se construisent et se déploient sans le dossier `wcore-gsheet/` (scripts Apps Script du classeur personnel, appelé à quitter ce dépôt public dans un lot ultérieur). Trois PR indépendantes, à fusionner dans l'ordre A, B, C.

## PR A : relais CEX
Le dossier du relais passe de `wcore-gsheet/railway-relay` à `railway-relay` (racine du dépôt). Aucun changement de code du relais : chemins dans le Dockerfile, le workflow du relais, la config Railway `cex-relay.json`, le manifeste de déploiement et la fixture du test du déployeur. Preuves : 59 tests du relais, tests du déployeur, image construite, CI verte.

## PR B : registre de chaînes
Le paquet `@wcore/chains` passe de `wcore-gsheet/dist` à `wcore-web/chain-registry`, contenu identique (l'extracteur régénère sans différence). Dépendance `file:` du paquet core, lockfile, Dockerfiles api et web (le registre est copié sous /app/chain-registry), filtres Railway api et web, manifeste de déploiement (tout `wcore-gsheet/` exclu des contextes), workflow `chains.yml` et tests alignés. Le source de vérité reste les `.gs` jusqu'au lot 2 : l'extracteur lit toujours `wcore-gsheet/src` mais écrit dans le registre public.
Preuve : images api et web construites depuis une archive du commit sans aucun fichier de `wcore-gsheet/`.

## PR C : garde de push
Hook `pre-push` : refuse toute référence hors `refs/heads/*` (étiquettes, `--follow-tags`), puis confronte chaque commit nouveau (chemins, diff, message) à une liste de refus tenue hors du dépôt public ; liste absente = refus. Essais sur dépôt jetable avec marqueurs factices. Écart au plan : installation par copie dans le dossier commun des hooks plutôt que `core.hooksPath`.

## Livraison prévue (hors J-7)
1. Fusion de A puis B (C indépendante).
2. Le réglage `dockerfilePath` du service Railway du relais passe à `railway-relay/Dockerfile` juste avant le déploiement (le déployeur refuse si les réglages stockés et la config diffèrent) ; les filtres de surveillance du service api et du service web passent de l'ancien chemin du registre au nouveau.
3. Déploiement du relais (sondes avant et après), puis api, puis web.
4. Retour arrière en deux temps : restaurer les réglages Railway à l'ancienne valeur, puis redéployer le commit précédent.

## Questions
- Un défaut de principe dans l'ordre, les exclusions de contexte ou la garde ?
- Un risque que le service api ou web démarre sans registre malgré une image construite ?
- Le fait d'exclure tout `wcore-gsheet/` des contextes peut-il retirer un fichier dont un Dockerfile a encore besoin ?
Consigne : ne bloquer que sur un défaut de principe ; le reste en conditions.
