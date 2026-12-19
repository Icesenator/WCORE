# Guide de style du site WCORE (wcore.xyz)

Version 1 du 16/12/2026. S'applique à toute modification de `wcore-web/apps/web`.
Origine : audit visuel du 16/12 (le site « fait IA » : style générique, langue mélangée, texte trop petit).

WCORE est un outil pour **lire des chiffres** : soldes, chaînes, alertes de fermeture. Le style doit servir la lecture,
pas la décoration. En cas de doute, on choisit la version la plus sobre et la plus lisible.

## 1. Couleurs

### Jetons de base (seuls autorisés pour les surfaces et le texte)

Définis dans `app/globals.css` et exposés par `tailwind.config.ts`.

| Jeton | Valeur RGB | Usage | Contraste mesuré |
|---|---|---|---|
| `bg` | 10 10 12 | fond de page | — |
| `card` | 22 22 28 | cartes, panneaux, champs | — |
| `border` | 38 38 46 | bordures, séparateurs | — |
| `fg` | 240 240 245 | texte principal | 17,4 sur `bg` |
| `muted` | 140 140 150 | texte secondaire, libellés | 5,9 sur `bg`, 5,4 sur `card` |
| `accent` | 132 204 22 | action principale, élément actif | 10,0 sur `bg` |

Règles :
- **L'accent est rare.** Une seule action principale pleine (`bg-accent`) par écran. Ailleurs : contour ou texte accent.
- **Texte sur l'accent : toujours `text-bg`** (contraste 10,0). Jamais `text-white` (2,0, illisible).
- **Texte blanc** seulement sur un fond qui lui donne au moins 4,5 : `bg-red-600` (4,8) oui, `bg-red-500` (3,8) non, bleu de marque X `#1DA1F2` (2,8) non.
- **Pas d'opacité sur un texte qui porte une information.** `text-muted/60` tombe à 2,8 et `text-muted/50` à 2,3 :
  sous le minimum de 4,5. L'opacité réduite est réservée aux éléments désactivés et aux décorations.
- Pas de couleur en dur (`#rrggbb`) dans les composants, sauf les logos et couleurs de marque des chaînes
  (`components/icons.tsx`, `app/icon.svg`).

### Couleurs d'état (une seule teinte par sens)

| Sens | Texte | Fond léger | Bordure | Exemples |
|---|---|---|---|---|
| Danger, échec, fermeture | `text-red-400` | `bg-red-500/10` | `border-red-500/40` | chaîne arrêtée, scan en échec |
| Attention, partiel, échéance proche | `text-amber-300` | `bg-amber-400/10` | `border-amber-400/30` | résultat partiel, retrait avant une date |
| Succès, ouvert, à jour | `text-emerald-400` | `bg-emerald-400/10` | `border-emerald-400/30` | réclamation ouverte, scan complet |

Tous ont un contraste d'au moins 6,5 sur `card`. On n'utilise **pas** `yellow`, `orange` ni `green` pour un état :
ce sont aujourd'hui des doublons d'`amber` et d'`emerald` (voir § 8). Une couleur d'état ne suffit jamais seule : elle
accompagne un mot (« Partiel », « Fermée ») ou une icône, pour les daltoniens.

## 2. Typographie

- Police : celle du système (aucune police web chargée), pour la vitesse. On n'en ajoute pas sans raison mesurée.
- `font-mono` : adresses, hachages, identifiants de chaîne. Pas pour le texte courant.
- Montants et pourcentages : `tabular-nums` (les chiffres restent alignés en colonne).

| Rôle | Classe | Taille |
|---|---|---|
| Total du portefeuille | `text-3xl font-bold` | 30 px |
| Titre de page | `text-2xl font-bold` | 24 px |
| Titre de section | `text-lg font-semibold` | 18 px |
| Texte courant | `text-sm` | 14 px |
| Libellé, métadonnée | `text-xs` | 12 px |
| Minimum absolu (badge court, majuscules) | `text-[11px]` | 11 px |

**Rien en dessous de 11 px.** `text-[10px]`, `text-[9px]` et `text-[8px]` ne s'ajoutent plus (dette au § 8).

## 3. Formes, espacements, profondeur

- Rayon : `rounded-lg` pour cartes, boutons, champs ; `rounded-full` pour pastilles, badges et points d'état seulement.
  Pas de nouveau `rounded-xl` ni `rounded-2xl`.
- Profondeur : bordure `border-border` sur fond `card`. **Pas d'ombre, pas de lueur, pas de dégradé.**
- Animation : `.animate-scan` (`app/globals.css`, point qui balaie la bannière de scan) est un indicateur de progression, donc permise ; sa lueur (`shadow-[0_0_8px_…]`) ne l'est pas.
- Espacements : multiples de 4 px de Tailwind ; `p-4` ou `p-5` dans une carte, `gap-2` entre boutons, `gap-4` entre
  cartes, `space-y-6` entre sections.

## 4. Composants

### Boutons (trois niveaux, pas plus)

| Niveau | Classes | Quand |
|---|---|---|
| Principal | `rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-bg hover:brightness-110 disabled:opacity-50` | l'action de l'écran (Scanner) |
| Secondaire | `rounded-lg border border-accent/30 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/10` | actions fréquentes (Tout actualiser, Exporter) |
| Discret | `rounded-lg border border-border/60 px-3 py-1.5 text-xs text-muted hover:text-fg` | actions annexes (Ajouter, Annuler) |

Un bouton dit ce qu'il fait par un verbe (« Exporter », pas « CSV »). Un bouton désactivé a une infobulle (`title`) qui
dit pourquoi.

### Cartes

Fond `bg-card`, `rounded-lg border border-border p-5`. Une carte = une seule chose (une chaîne, un portefeuille, une
alerte). Pas de grille de cartes identiques « icône + titre + phrase » pour présenter des fonctions : c'est le marqueur
le plus visible d'un site généré. Préférer un exemple réel du produit (capture, extrait de résultat).

### Badges d'état

`rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase` + couleurs du § 1. Texte traduit (« PARTIEL »,
pas « DEGRADED » sur la version française).

### Champs

`rounded-lg border border-border bg-bg px-3 py-2 text-sm` ; texte d'exemple (`placeholder`) court et lisible en entier
sur mobile ; message d'erreur en `text-xs text-red-400` sous le champ.

### Icônes

Pas de caractères Unicode (↗ ↔ ＝ →) ni d'emojis comme icônes de fonction. Une icône vient d'un seul jeu, en SVG, avec
`aria-hidden` et un texte à côté. Tant qu'aucun jeu n'est choisi, on écrit le mot sans icône.

### Chargement, vide, erreur

- Chargement : un squelette à la taille du contenu attendu ; jamais un « Chargement… » seul qui fait sauter la page.
- Vide : une phrase qui dit quoi faire (« Collez une adresse pour commencer »).
- Erreur : ce qui a échoué et ce que l'utilisateur peut faire (« Réessayer »), sans jargon technique.

## 5. Textes et langue

- Tout texte visible passe par `t("clé")` (`lib/i18n.ts`, FR et EN). Pas de texte en dur dans un composant, ni de dictionnaire local ou de ternaire `fr ? … : …`.
- Le rendu serveur est en anglais (`<html lang="en">`, état initial `en` de `PreferencesProvider`) ; la langue choisie s'applique au montage. Ne jamais remettre un état initial `fr` : tout visiteur verrait d'abord du français.
- Un composant qui peut s'afficher sans fournisseur de préférences utilise `useOptionalPreferences()` et retombe sur
  l'anglais.
- Pas de citation anglaise brute dans la version française : on résume en français et on met le lien vers la source.
- Montants via `formatValue` ; dates et heures dans le fuseau du lecteur, avec le fuseau écrit si l'heure compte
  (échéances Sentinel).
- Ton : direct, factuel, sans superlatif ni promesse non vérifiée (« 143 chaînes », jamais « toutes les chaînes du monde »).

## 6. Ce qu'on s'interdit

- Dégradés, lueurs (`glow`), ombres portées, verre dépoli.
- Animations décoratives, défilement 3D, shaders. Seules animations permises : indicateur de chargement, transition de
  survol courte.
- Grilles de cartes identiques pour vendre des fonctions ; slogans génériques.
- Emojis ou flèches Unicode comme icônes.
- Texte gris clair sous 11 px ou sous le contraste 4,5.
- Plus d'une action principale pleine par écran.
- Mélange de langues sur une même page.

## 7. Références

Pour s'inspirer (regarder, ne pas copier) : cta.gallery (boutons d'action), footer.design (pieds de page),
styles.refero.design (styles de vrais produits). Aucune « skill » de design tierce n'est installée sans décision de
Florian.

## 8. Dette actuelle (inventaire du 16/12/2026, `app/` et `components/`)

Corrigé le 17/12/2026 : textes sous 11 px (89), opacité sur du texte informatif, `text-accent-foreground`, textes blancs mesurés sous 4,5. Opacité retirée aussi des messages d état (bandeau après scan, erreurs RPC des cartes de chaîne, dernier résultat connu, prix manquant). Restent volontairement : opacité réduite sur les éléments vraiment désactivés ou en attente (action GM indisponible, bouton de nouvel essai en cours), et l icône ⚠️ des jetons frauduleux, et initiales de repli de `TokenIcon` sous 11 px (décoratives, `aria-hidden`, le symbole est lu à côté).

| Écart | Quantité | Correction |
|---|---|---|
| États en `yellow`/`orange` au lieu d'`amber` | ~100 classes | aligner sur `amber` |
| États en `green` au lieu d'`emerald` | ~30 classes | aligner sur `emerald` |
| `rounded-xl` (25) et `rounded-2xl` (4) | 29 | `rounded-lg` |
| `text-white` des pastilles de `TokenIcon` sur couleur générée (contraste à mesurer) | 3 | fond plus sombre si sous 4,5 |
| Lueur sur l'indicateur de scan (`ScanProgressBanner`) | 1 | retirer l'ombre |
| Textes hors `t()` : dictionnaire local dans `MyGroups`, ternaires dans `WalletManager` | 2 composants | clés dans `lib/i18n.ts` |
| Flèches Unicode comme icônes (accueil, page portefeuille) | plusieurs | mot seul, puis jeu d'icônes |
| Textes encore en anglais en FR (badges, erreurs de scan, erreurs de connexion du portefeuille) ; menu latéral, barre du haut, bouton de connexion et pied de page traduits le 17/12/2026 | plusieurs | clés i18n |

Ordre conseillé : contraste et tailles (lisibilité), puis couleurs d'état, puis icônes, puis refonte de Sentinel.

## 9. Avant chaque PR qui touche l'interface

- [ ] Couleurs : seulement les jetons et les trois couleurs d'état ; texte sur accent en `text-bg`.
- [ ] Aucun texte informatif sous 11 px ni avec opacité réduite.
- [ ] Tous les textes passent par `t()` ; vérifié en FR et en EN.
- [ ] Pas de dégradé, d'ombre, d'emoji-icône, de carte « fonction » générique.
- [ ] Captures avant/après, bureau et mobile (375 px).
