# MediaForge : repères pour Claude

Lire **`docs/ARCHITECTURE.md`** avant d'ouvrir le code : c'est la carte complète (fichiers, flux, schéma SQLite, routes, pièges). N'ouvrir un fichier source que pour le modifier ou vérifier un détail précis.

## Chemin d'un nom (le cœur du projet)

1. `core/parser/parseFilename.ts` : nom → titre, année, kind (`movie` | `episode` | `anime`), saison, épisodes.
2. `server/matchService.ts` `matchFilename` : recherche (`api/registry.ts`, mode auto = `AUTO_ORDER`, TMDb en premier), score (`core/matcher.ts`), puis détails d'épisodes. Titre d'épisode manquant → autres fournisseurs ; saison inconnue de TMDb → renumérotation par date de diffusion (score plafonné sous `REVIEW_THRESHOLD`).
3. `server/planService.ts` `planFiles` : une association de série par **dossier de carte** (`cardFolder`) : celle de l'index (`LibraryIndex.folderMatch`), sinon le premier épisode sûr du lot ; imposée aux autres épisodes du dossier. Puis nom via `core/namer.ts` (gabarits du nom de fichier seul : le fichier reste dans son dossier), conflits.
4. `server/indexer.ts` : scan → `planFiles` par lots → `toResult` → états d'index (`ok`, `to_rename`, `no_match`, `conflict`, `duplicate`, `ignored`, `pending`).
5. `core/rename.ts` `applyRenames` : seule écriture sur disque des renommages (jamais d'écrasement, jamais hors `MEDIA_ROOT`).

Le scan et l'aperçu passent toujours par le mode auto (plus de choix global de fournisseur). Une correction se fait par « Changer l'association » (`choice` de `/api/rename/plan`, mémorisé via `setChoice`). Ce choix manuel est mémorisé par chemin (table `manual_matches`), suit les renommages (`moveChoices`) et prime au scan : l'indexeur planifie les fichiers `pending` qui en ont un avec ce choix, sans recherche ni verrou de dossier. Le champ de recherche de « Changer l'association » accepte aussi un lien de fiche TMDb/TVmaze (`POST /api/match/lookup`).

## Code connu comme mort ou hérité

- `/api/parse`, `/api/library/scan` : non appelés par l'interface.
- Noms `vfq` / `strip-quebec` / `quebec` : historiques, désignent toutes les pistes à retirer.

## Conventions

- Réponses, commentaires, messages de commit en français ; commits `feat:` / `fix:` + description française.
- Interface : un seul fichier `public/index.html`, sans build ni dépendance externe (voir `docs/DESIGN.md`).
- Vérifier : `npm run typecheck` puis `npm test`.
- Après un changement de comportement, mettre à jour `docs/ARCHITECTURE.md` (et ce fichier s'il touche le chemin d'un nom).
