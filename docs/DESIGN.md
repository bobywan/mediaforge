# Design de l'interface MediaForge

Référence de style fournie par le propriétaire du projet (esthétique « serre botanique de nuit » : canvas vert forêt, panneaux blanc os, un seul vert néon d'action). On reprend la **direction visuelle** (couleurs, formes, typographie, règles), pas le nom, le logo ni le texte de la marque d'origine. L'interface reste un outil : pas de hero marketing, pas de bande de logos, pas de maquettes inclinées.

## Principe

Mixte clair/sombre. Bandeau et barre de navigation sombres (Forest Depths), zone de travail claire (Pure White / Bone White). Un seul accent : **Electric Sprout**. Typographie plate, surfaces plates, bordures fines. Pas d'ombre portée sauf la barre de navigation flottante.

## Couleurs

| Nom | Valeur | Rôle |
|---|---|---|
| Forest Depths | `#122314` | Surface sombre : en-tête, barre de nav, panneaux sombres. Jamais la couleur du bouton principal |
| Moss Shadow | `#273f2b` | Couleur de **texte et de bordure** (jamais un fond) ; état sélectionné de la nav |
| Lichen Sage | `#7e8371` | Texte secondaire atténué, bordures de badges |
| Pale Fern | `#b7bda5` | Bordures moyennes, contours de champs, séparateurs ; texte secondaire sur fond sombre |
| Electric Sprout | `#68ef3f` | **Seule couleur d'action** : bouton principal, état actif, anneau de focus, mot d'accent |
| Deep Verdant | `#26a200` | Accent secondaire : liens, icônes, survol |
| Sprout Wash | `#e7f9dd` | Fond de badge de succès |
| Mist Green | `#d9deca` | Séparateur léger sur surfaces claires |
| Onyx Olive | `#30322a` | Texte sur fond clair, filets sur fond sombre |
| Pure White | `#ffffff` | Fond clair, texte sur fond sombre |
| Bone White | `#f2f5eb` | Cartes surélevées sur fond clair (jamais `#fff` pour une carte) |
| Soft Mist | `#dcdfe3` | Filets neutres |
| Cool Stone | `#d6d6d6` | Contrôles désactivés |
| Carbon | `#222222` | Liens sur fond clair |

## Typographie

Pas de police externe (l'image est servie hors ligne, pas de requête vers un CDN) : pile système `Inter, "Segoe UI", system-ui, -apple-system, sans-serif`. Titres affichés : même pile en 700, interligne serré (0.9 à 1.2), espacement de lettres légèrement négatif. Accent éditorial (badges, petites citations) : `"Instrument Serif", "Source Serif 4", Georgia, serif` en 400, usage rare.

Échelle : 12 / 14 / 16 / 18 / 20 / 24 / 32 / 40 px. Corps 400, étiquettes 500, sous-titres 600, titres et boutons 700. Ne jamais mettre le corps de texte en 500+ : pour insister, passer **un mot** en Electric Sprout (fond sombre) ou changer de taille.

## Espacement et formes

- Unité de base 8 px ; seules exceptions 4 px (padding vertical des badges) et 3 px (ajustements d'icônes).
- Largeur max 1200 px, contenu centré. Espacement entre blocs 24 à 48 px (pas les 80 à 120 px d'une page marketing).
- Rayons : nav 28 px, cartes 16 à 24 px, badges 20 à 40 px, champs 24 px, boutons 8 px (compacts) ou 28 px (pilule).
- Densité confortable : padding des cartes 24 à 40 px, écart entre éléments 8 à 16 px.

## Composants

- **Barre de navigation flottante** : fond Onyx Olive ~90 %, rayon 28 px, marge haute 24 px, ombre `0 8px 32px rgba(0,0,0,0.25)`. Contient le nom de l'application à gauche et les étapes du parcours ; l'étape active en Electric Sprout.
- **Bouton principal** : fond Electric Sprout, texte Onyx Olive, 500, padding 8×20, pilule 28 px. **Un seul par écran.**
- **Bouton secondaire** : transparent, bordure 1 px Pure White (sur sombre) ou Onyx Olive (sur clair), même forme.
- **Bouton destructif** : jamais vert. Contour Onyx Olive, texte explicite (« Retirer la piste… »), confirmation obligatoire. Pas de deuxième couleur d'accent.
- **Champ** : bordure 1 px Pale Fern, rayon 24 px, padding 12×16 ; focus : bordure Electric Sprout.
- **Badge de statut** : Sprout Wash + texte Moss Shadow, 500 12 à 13 px, padding 4×12, rayon 20 à 40 px. Pour « attention » ou « erreur », rester sur les neutres (contour Onyx Olive, texte explicite) : pas d'autre teinte d'accent.
- **Carte** : Bone White sur fond blanc, bordure 1 px Mist Green, rayon 16 à 24 px, sans ombre.
- **Tableau** : sans cadre lourd, filets Mist Green, en-têtes en 600, ligne survolée Bone White.
- **Orbe décoratif** : dégradé `#000000` vers `#273f2b` avec grain, 30 à 50 % d'opacité, rogné par le bord, uniquement derrière l'en-tête sombre, pur décor (aucune info dessus).

## À faire

- Electric Sprout = unique couleur d'action (CTA, état actif, focus).
- Alterner bandes sombres (Forest Depths) et claires (Pure White), sans dégradé entre elles.
- Bordure 1 px `#30322a` sur chaque carte, bouton et champ posés sur fond sombre.
- Corps en 400, emphase par un mot en vert ou par la taille.

## À ne pas faire

- Pas de seconde couleur d'accent.
- Moss Shadow n'est jamais un fond.
- Pas d'ombre sur les cartes, badges, boutons (réservé à la barre flottante).
- Pas de texte en dégradé.
- Pas de valeur hors rythme de 8 px (hors exceptions 4 px et 3 px).
- Pas de police serif pour le corps de texte.

## Adaptation à l'application (décidée par le chantier de refonte)

- Accessibilité d'abord : contraste suffisant (Electric Sprout uniquement avec texte Onyx Olive ; texte Lichen Sage jamais sur Pure White pour de l'information essentielle), focus visible, cibles tactiles d'au moins 40 px, `prefers-reduced-motion` respecté.
- L'état de succès, d'attente et d'erreur ne se distingue jamais par la couleur seule : toujours une icône ou un mot.
- Les actions irréversibles (renommer, retirer une piste) demandent une confirmation en clair qui dit ce qui va se passer.
