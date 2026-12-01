# Design de l'interface MediaForge

Référence : les maquettes Google Stitch « Cinematic Forge » (bibliothèque, renommage par lot, page d'un titre, réglages), pensées pour ressembler à Plex. On reprend la **direction visuelle** (sombre, accent ambre, affiches), pas les données de démonstration. Un élément de maquette sans donnée réelle derrière n'est pas affiché (profil, notifications, mode bac à sable, historique, économies de stockage, glisser-déposer des fournisseurs, qualité vidéo sur les affiches).

L'interface tient dans `public/index.html` : une page, du CSS écrit à la main, du JS sans build, des icônes SVG inline, aucune ressource externe (pas de CDN, pas de police web).

## Principe

Thème sombre unique. Fond `#111317`, surfaces superposées par paliers, un accent ambre pour l'action, le vert pour le succès, le rouge pour la suppression (VFQ, retrait de pistes, conflits). Mobile d'abord, puis largeurs fluides (`clamp`, `minmax`, requêtes de conteneur) : testé de 360 à 1920 px.

## Couleurs

| Rôle | Valeur |
|---|---|
| Fond | `#111317` |
| Surfaces (du plus bas au plus haut) | `#0c0e12`, `#1a1c20`, `#1e2024`, `#282a2e`, `#333539` |
| Texte / texte atténué | `#e2e2e8` / `#d6c4ad` |
| Contour / contour discret | `#9e8e7a` / `#514534` |
| Accent (boutons principaux, état actif, focus) | `#ffbd49`, survol `#e5a00d`, texte dessus `#281900` |
| Succès | `#4edea3` |
| Erreur, destructif | texte `#ffb4ab`, fond `#93000a` |

## Typographie

Pile système `Inter, "Segoe UI", system-ui, -apple-system, sans-serif`, mono `ui-monospace` pour les chemins. Titres en 700, lettres légèrement resserrées : 28 px (36 px dès 768), 20 px, 16 px. Corps 16 px, texte secondaire 14 px, étiquettes en capitales 12 px espacées.

## Mise en page

- **Moins de 1024 px** : barre du haut (logo, recherche) et barre d'onglets fixe en bas (Bibliothèque, Scanner, Nettoyer, Renommer, Réglages) ; la police des onglets suit la largeur pour ne rien couper.
- **1024 px et plus** : barre latérale de largeur fluide (`--side` : 240 à 288 px) : BIBLIOTHÈQUES (celles cochées dans Réglages, toutes si rien n'est coché ; nombre de titres ; un bouton de scan remplace le compteur au survol, au focus et sur la bibliothèque ouverte), OUTILS avec compteurs, Réglages. Les libellés passent à la ligne au lieu d'être tronqués ; compteurs jamais rognés. Les pastilles de tâches de la barre du haut n'apparaissent qu'à partir de 1100 px (le bandeau d'activité dit la même chose).
- Pas de défilement horizontal de la page. Les tableaux (aperçu du renommage, nettoyage, pistes) deviennent des cartes empilées quand **leur conteneur** fait moins de 700 px (requête de conteneur, pas de breakpoint fenêtre) ; les lignes de fichier d'une fiche placent leurs actions à droite à partir de 560 px de large. L'inspecteur de pistes passe à droite de la liste dès 1280 px. Les pastilles de saisons défilent sur une ligne.
- Cibles tactiles de 44 px minimum. Les barres d'action des listes sont collées en bas et ne contiennent que l'information de sélection et l'action principale.

## Composants

- **Affiche** : carte 2:3 avec badges (confiance de l'association, fichiers à renommer), titre, année, nombre de fichiers. Toute la carte est un lien vers la page du titre. Quand deux cartes ont le même titre, le dossier du NAS est écrit sous le nom pour les distinguer (une carte = un dossier). L'affiche se charge quand la carte devient visible.
- **Pastille de filtre** : arrondie, active en ambre. Les filtres viennent de l'index (à vérifier, à renommer, films, séries).
- **Badge** : vert (OK, conservé), ambre (à vérifier, à renommer), rouge (VFQ, conflit, sera retiré). Toujours accompagné d'un mot, jamais la couleur seule.
- **Boutons** : principal ambre (un par écran), secondaire gris, destructif rouge plein avec confirmation en clair.
- **Carte** : surface `#1e2024`, bordure 1 px `#282a2e`, rayon 12 px, sans ombre. Seules les tâches de fond flottantes ont une ombre.
- **Page d'un titre** (une carte = un dossier) : bouton « Retour » (flèche) vers la bibliothèque de la carte, bandeau avec l'affiche en fond flouté, actions (changer l'association, scanner ce dossier, renommer, nettoyer), saisons en pastilles, une carte par fichier (état, pistes à retirer, chemin ; le nom proposé n'apparaît, barré puis flèche verte, que pour un fichier à renommer ; boutons Pistes, Rescanner, Renommer, Nettoyer), inspecteur de pistes à droite (sous la liste en dessous de 1280 px).
- **Arbre de scan** (onglet Scanner) : `role="tree"`, dossiers déroulés niveau par niveau, cases à cocher (un dossier coché couvre son contenu), flèches / espace / Entrée au clavier.
- **Fenêtre d'association** : dès le clic, barre animée et texte « Recherche en cours… » ou « Association en cours… », boutons désactivés, `aria-busy` ; résultat ou erreur écrits dans la zone d'état.
- **Périmètre** (Nettoyer, Renommer) : liste déroulante bibliothèque ou dossier, transmise en `prefix`.

## Accessibilité

Lien d'évitement, anneau de focus ambre de 2 px, `aria-live` pour les états, `aria-current` sur la navigation, `prefers-reduced-motion` respecté. Succès, attente et erreur ne se distinguent jamais par la couleur seule : toujours un mot ou une icône. Les actions irréversibles (renommer, retirer une piste) demandent une confirmation qui dit ce qui va se passer.
