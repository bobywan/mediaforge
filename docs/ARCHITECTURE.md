# Architecture de MediaForge

Carte du code pour ne pas avoir à relire les fichiers. À jour sur `main` au commit `8310b22` (v0.3.0). Les autres documents : `README.md` (usage et variables), `docs/API.md` (Scanner / Nettoyer / Renommer), `docs/TESTING.md`, `docs/DESIGN.md` (style de l'UI), `docs/portainer.md` (déploiement).

## En une page

MediaForge est une application personnelle qui remplace FileBot : elle indexe une bibliothèque de vidéos, identifie chaque fichier auprès de TMDb (référence) et TVmaze (secours), propose un nom propre, et retire les pistes audio et sous-titres inutiles (VFQ, audiodescription, autres langues) sans réencoder. **Rien n'est jamais renommé ni modifié automatiquement** : un scan ne fait que classer.

- Stack : TypeScript ESM, Node ≥ 24 (`node:sqlite` natif, pas de dépendance SQLite), Fastify 5, Zod (config), Vitest. `.nvmrc` = `24`.
- Un seul processus, un seul fichier SQLite (`DATA_DIR/mediaforge.db`), une interface web statique (`public/index.html`, un seul fichier, JS sans framework).
- Pas d'authentification : réseau local ou VPN uniquement.
- Dépendances d'exécution : `fastify`, `@fastify/static`, `@fastify/multipart` (déclarée, non utilisée dans `src/`), `dotenv`, `zod`. Outils externes : `ffmpeg` et `ffprobe` (dans l'image Docker ; dans le `PATH` en local).

## Arborescence

```
src/
  index.ts                 point d'entrée : config, ApiCache, buildApp, arrêt propre (SIGINT/SIGTERM)
  config/env.ts            schéma Zod des variables d'environnement -> Config
  core/                    logique pure, sans serveur
    types.ts               MediaKind, ParsedMedia
    parser/                parseFilename + expressions régulières (patterns.ts)
    matcher.ts             score de correspondance titre/année/type
    namer.ts               gabarits de nom (buildDestination)
    library.ts             parcours du disque, résolution sûre des chemins
    rename.ts              déplacement/renommage sur disque (applyRenames)
    media/probe.ts         ffprobe, règle de détection des pistes à retirer
    media/strip.ts         remux ffmpeg sans les pistes
  api/                     fournisseurs de métadonnées
    provider.ts            interface MetadataProvider, MediaMatch, erreurs
    providerUrl.ts         parseProviderUrl : lien de fiche TMDb/TVmaze -> fournisseur, id, type
    tmdb.ts tvmaze.ts
    registry.ts            ProviderRegistry, ordre du mode auto, santé
    cache.ts cached.ts     cache SQLite + décorateur CachedProvider
  server/                  Fastify et services
    app.ts                 assemblage (buildApp)
    indexer.ts             scan planifié : parcours, vérification, sonde
    libraryIndex.ts        table files (index SQLite), doublons, erreurs de lots
    planService.ts         plan de renommage (planFiles)
    matchService.ts        recherche d'un nom de fichier chez les fournisseurs
    stripBatch.ts          retrait de pistes en lot (un fichier à la fois)
    probeCache.ts          cache des sondes ffprobe (table probes)
    cleanIndex.ts          re-sonde d'un fichier avant retrait
    routes/*.ts            une fonction registerXxxRoutes par fichier
  utils/http.ts            fetchJson (timeout, retries, Retry-After)
  utils/rateLimit.ts       limiteur de débit FIFO + intervalles par fournisseur
public/index.html          interface (3 onglets)
tests/                     Vitest (voir docs/TESTING.md)
scripts/smoke.mjs          contrôle post-déploiement en lecture seule
scripts/build-sea.mjs      exécutable Node SEA
```

## Démarrage et assemblage

`src/index.ts` : `loadConfig()` -> `new ApiCache(DATA_DIR/mediaforge.db)` -> `buildApp({ config, cache })` -> `listen`. À l'arrêt : `app.close()` attend les jobs en cours puis ferme la base.

`buildApp` (`src/server/app.ts`) crée, dans cet ordre :

1. `ProviderRegistry` (`createRegistry`), chaque fournisseur enveloppé dans `CachedProvider` si un cache existe.
2. `LibraryIndex(cache.db)` : **sans cache, pas d'index** et toutes les routes `/api/index/*` répondent 503.
3. `ProbeCache(cache?.db)` (base mémoire sans cache), `Indexer` (si index), `StripBatchJob`.
4. Les routes, puis `indexer.schedule(SCAN_INTERVAL_MINUTES)`.
5. Un hook `onClose` qui attend `indexer.stop()`, `stripBatch.shutdown()` avant `cache.close()`.
6. `@fastify/static` sert `public/` (dossier à côté de `src/` ou `dist/`, ou `PUBLIC_DIR`). Absent : l'interface est désactivée (avertissement).

Callback `onStripped(rel, size, mtimeMs)` : après chaque retrait réussi, met à jour `probes` (0 piste) et la ligne d'index (`restat`) sans re-scan. `restat` pose aussi `files.written_by_us = 1` : taille et date actuelles sont celles écrites par MediaForge (le fichier n'est pas en cours de téléchargement).

## Cœur (`src/core`)

- **`parseFilename(input)`** : accepte un nom ou un chemin (retire les caractères invisibles U+200B-U+200F etc.). Extrait titre, année, saison, épisodes (`S01E02`, `S01E01E02`, `S01E01-E03`, `1x02`, `Special/OAV/OVA N` = saison 0, saison seule `S01`), partie `cd1/disc2/part1` (accolée seulement), et les tags de qualité (résolution, source, codecs, groupe de release, CRC, drapeaux). `kind` : `anime` si `[Groupe] Titre - 05`, `episode` si un épisode est trouvé, `movie` si année/résolution/source/codec, sinon `unknown`. Le titre s'arrête à l'année, à l'épisode ou au premier tag de qualité. Les cas réels sont dans `tests/corpus/corpus.json`.
- **`matcher.ts`** : `titleSimilarity` (Dice sur bigrammes après normalisation sans accents), `scoreMatch` (+0,15 si même année, -0,2 si écart > 1 an, -0,2 si film/série incohérent), `rankMatches` (tri stable).
- **`namer.ts`** : `buildDestination(format, input)`. Jetons `{title} {year} {season[:N]} {episode[:N]} {episodeTitle}`. Les parties optionnelles (` ({year})`, ` - {episodeTitle}`) disparaissent si la valeur manque. Un gabarit d'épisode doit contenir `{season}` et `{episode}` dans le nom, sinon erreur. `loadConfig` ne garde que le dernier segment de `MOVIE_FORMAT` / `EPISODE_FORMAT` (les dossiers d'un ancien gabarit sont ignorés). `part` ajoute ` - cdN`. Segments nettoyés (`:` -> ` -`, caractères interdits retirés, 180 caractères max). Défauts : film `{title} ({year})`, épisode `{title} - {season}x{episode:2} - {episodeTitle}`.
- **`library.ts`** : `resolveInRoot` (refuse `..`, absolu, lien symbolique sortant ; 400/404 via `LibraryPathError`), `listDirectory`, `scanVideos` (parcours profondeur trié, paginé par curseur = chemin du dernier fichier, liens symboliques non suivis, fichiers cachés ignorés, `onError` pour ignorer un dossier illisible), `isVideo`. Extensions vidéo : mkv mp4 avi mov wmv m4v flv webm ts mpg mpeg m2ts.
- **`rename.ts`** : `applyRenames(root, ops, minAgeMs, writtenByUs?)` ne s'arrête jamais sur une erreur ; refuse les destinations identiques dans la requête (casse ignorée), les sources non vidéo ou trop récentes (sauf si le prédicat optionnel `writtenByUs(chemin, taille, mtimeMs)` répond vrai : la route le branche sur `LibraryIndex.isOurWrite`), l'écrasement (jamais), `EXDEV` (deux volumes). `resolveNewPath` valide une destination qui n'existe pas encore (y compris via les liens symboliques des ancêtres).
- **`media/probe.ts`** : `probeTracks` (ffprobe JSON), `trackRemoval` (règle de détection), `DETECTION_VERSION = 5` (à incrémenter à chaque changement de règle : les sondes mémorisées d'une autre version sont ignorées), `MediaToolError` (`status` 409/422/500/503, `noop` = rien à retirer).
- **`media/strip.ts`** : `planStrip` (refuse le no-op et un fichier sans audio restant), `stripQuebecAudio` : `ffmpeg -c copy` vers un temporaire caché `.<nom>.strip-tmp.<ext>` dans le même dossier, vérification par ffprobe, contrôle que le fichier n'a pas changé pendant le remux, `chmod`, `rename` atomique. Un remux par fichier à la fois, plafond 6 h.

### Règle de détection des pistes (audio et sous-titres)

| `remove` | Condition |
| --- | --- |
| `vfq` | langue `fr/fre/fra` et titre `/qu[ée]b\|canad\|\bvfq\b\|\bvfc\b\|fr[-_ ]?ca\|\(ca\)/i`, ou `language_ietf` = `fr-CA` |
| `ad` | audio avec disposition `visual_impaired`, ou titre `/audio[ -]?desc\|description audio/i`, ou `\bAD\b` en majuscules |
| `lang` | langue ni la VO ni le français ; seulement si la VO est connue (`originalLanguage` de TMDb) et `STRIP_OTHER_LANGUAGES=true` ; `und`, `mis`, `zxx` et l'absence de langue sont conservés |

Une VFQ sans titre n'est jamais détectée (le code ISO ne distingue pas fr-CA de fr-FR).

## Fournisseurs (`src/api`)

| Id | Types | Particularités |
| --- | --- | --- |
| `tmdb` | tous | clé v3 (`TMDB_API_KEY`) ou jeton v4 ; langue `TMDB_LANGUAGE` ; fournit `originalLanguage` et les titres d'épisodes ; `getEpisode`, `getById` (`/movie/{id}` ou `/tv/{id}`) |
| `tvmaze` | séries | sans clé, titres en anglais ; `getEpisode`, `getById` (`/shows/{id}`, `null` pour un film) |

`getById(id, type)` (optionnel) lit une fiche exacte, `null` si 404 ; l'id doit être numérique (il entre dans le chemin de la requête). `CachedProvider` le met en cache comme `getEpisode`. `parseProviderUrl(url)` (`providerUrl.ts`, pure) reconnaît `themoviedb.org/(movie|tv)/<id>[-slug]` (avec ou sans `www`, préfixe de langue toléré) et `tvmaze.com/shows/<id>[/slug]` : hôte exact, protocole http(s), ni identifiants ni port, id numérique ; l'adresse n'est jamais appelée, on n'en extrait que l'id.

- **Fournisseurs retirés (OMDb, AniDB)** : à l'ouverture, `LibraryIndex` remet à `pending` (destination, association et message vidés) les lignes `files` hors `ignored` dont `match_json.provider` vaut `omdb` ou `anidb`, y compris les associations manuelles : le prochain scan les re-vérifie par TMDb/TVmaze (sinon `folderMatch` imposerait un fournisseur disparu). Fichiers résiduels de `DATA_DIR`, supprimables à la main : `anime-titles.dat.gz*` et la table `provider_quota`. Les variables `OMDB_*` et `ANIDB_*` d'une ancienne `.env` sont ignorées (le schéma zod retire les clés inconnues).
- **Mode auto** (`AUTO_ORDER` dans `registry.ts`) : film `tmdb` ; épisode, anime et inconnu `tmdb, tvmaze` (les animes passent par TMDb puis TVmaze). Le premier fournisseur configuré qui renvoie des résultats gagne ; une erreur passe au suivant mais est journalisée et visible (`lastError`) ; `failed = true` si aucun résultat et au moins une erreur (traité comme passager).
- **Cache** (`CachedProvider`, table `api_cache`) : 30 jours, 24 h pour une réponse vide, jamais les erreurs ; clé = fournisseur + variante (TMDb : `<langue>+ol`) + paramètres ; requêtes identiques en vol dédupliquées.
- **Débit** (`utils/rateLimit.ts`) : TMDb et TVmaze 100 ms entre appels. `fetchJson` : timeout 10 s, 2 nouvelles tentatives, `Retry-After` sur 429 (30 s max).

## Serveur (`src/server`)

### Index de la bibliothèque (`libraryIndex.ts`, `indexer.ts`)

Table `files(path PK, size, mtime, state, destination, match_json, message, fmt_hash, checked_at, original_language, tracks_to_remove, probed_at, probe_detection)` ; index `files_state_path` et `files_clean` (partiel : `tracks_to_remove > 0`). Autres tables dans le même fichier : `manual_matches(path PK, choice_json)` (association choisie à la main : `{ provider, id, title, type, year?, originalLanguage? }`, voir plus bas), `settings(key, value)` (dossiers choisis, clé `scan_folders` ; bibliothèques affichées, clé `visible_libraries`), `batch_errors(kind, path, message, at)`, `probes`, `api_cache`. Les colonnes ajoutées après coup sont créées à l'ouverture (`EXTRA_COLUMNS`) : migration sans outil externe.

États : `pending`, `ok`, `to_rename`, `no_match`, `conflict`, `duplicate`, `ignored`.

**Clé de carte = dossier du NAS** : l'arborescence de `MEDIA_ROOT` est respectée. `cardFolder(path)` (`core/library.ts`) donne `folder` = premier dossier sous la bibliothèque (dossier de premier niveau) et `library` = premier segment : `Series/Les Tortues Ninja 2003/Season 01/x.mkv` -> `Series/Les Tortues Ninja 2003` / `Series`. Un fichier posé à la racine d'une bibliothèque (`Films/X (1997).mkv`) est sa propre carte (`folder` = son chemin) ; à la racine de `MEDIA_ROOT`, `library` vaut `''`. `groups()` produit un groupe par (fournisseur, id, `folder`) : deux dossiers associés au même titre restent deux cartes. `groupFiles` / `groupDetails` prennent `(provider, id, folder)`. Un renommage avec `choice` n'écrit que les fichiers listés dans `files` : changer l'association d'une carte ne touche pas l'autre dossier.

**Un scan (`Indexer.run`)** : un seul à la fois, lancé par `POST /api/index/scan` ou par le minuteur (`SCAN_INTERVAL_MINUTES`, premier passage ~10 s après le démarrage). **Scan ciblé** : `POST /api/index/scan` avec `{ paths }` (1 à 100 dossiers ou fichiers vidéo, validés par `Indexer.resolveTargets` avant de démarrer) ne parcourt que ces chemins (`start(paths)`), sans modifier le choix de dossiers enregistré ; `purge`, `pending`, `countPending/countTooRecent` et `unprobed` sont restreints au périmètre (`scopeSql` : égal au chemin ou sous `chemin/`), donc rien hors périmètre n'est purgé, vérifié ni sondé.

1. `scanning` : parcours de chaque dossier (`scanFolders()` = choix de l'interface en base, sinon `SCAN_FOLDERS`, sinon toute la racine). `LibraryIndex.touch` : une ligne reste inchangée si **taille, date (ms) et hash du format** sont identiques ; sinon elle repasse `pending` (en gardant la sonde seulement si taille et date n'ont pas changé). Un dossier illisible est loggé et ignoré (`lastError`).
2. Purge : `purge(seen, within?)` supprime les lignes absentes, **seulement si le parcours est complet, sans dossier ignoré, et si au moins un fichier a été vu**. Conséquence : restreindre les dossiers scannés retire de l'index les fichiers des autres dossiers.
3. `verifying` : fichiers `pending` par lots de `SCAN_BATCH` (un lot = un commit). `planFiles` (les fichiers qui ont une association manuelle, `LibraryIndex.choices`, sont regroupés par choix identique et planifiés avec ce choix : pas de recherche, et il prime sur le verrou de dossier ; les autres en mode auto) -> `toResult` ; `resolve` écrit les verdicts puis recalcule les doublons. Avec `SCAN_DRAIN=true` les lots s'enchaînent ; arrêt à la première erreur passagère d'un fournisseur (les fichiers restent `pending`, jamais `no_match`). Les fichiers modifiés depuis moins de `SCAN_MIN_AGE_MINUTES` (seuil fixé au début du run) restent `pending`, sauf ceux marqués `written_by_us` (voir `onStripped`) : la marque est remise à NULL dès que le scan voit une autre taille ou date.
4. `probing` : `ffprobe` un fichier à la fois sur les fichiers vérifiés sans sonde à jour (`probed_at` nul ou autre `DETECTION_VERSION`). Le résultat est `tracks_to_remove`. ffprobe absent : arrêt de la phase et `lastError`. Sonde en échec : `null`, non retentée avant modification du fichier.

**Verdict (`toResult`)** : `unchanged` avec score ≥ 0,6 -> `ok` (nom déjà bon) ; `unchanged` plus faible -> `no_match` ; `ready` / `review` -> `to_rename` ; `conflict` -> `conflict` ; le reste -> `no_match`.

**Doublons (`markDuplicates`)** : calculés sur tout l'index, clé = destination sans extension vidéo, casse ignorée. Dans un groupe de 2 ou plus, le premier `ok` reste, les autres deviennent `duplicate` (message `Même destination que <chemin>`). Un doublon dont le groupe se dissout repasse `pending`.

**Renommage = nom seulement** (depuis `#4`) : la destination garde le dossier de la source (`dirname(source)` + nom du gabarit), le fichier n'est plus déplacé ; la variable `RENAME_KEEP_FOLDER` n'existe plus. Le hash de format (`fmtHash`) inclut `movieFormat`, `episodeFormat` et la constante `'keep'` : changer l'un des trois re-vérifie tout.

**Association manuelle mémorisée** : `POST /api/rename/plan` avec `choice` appelle `setChoice(results, choice)`, qui remplace le verdict des lignes indexées (hors `ignored`) et enregistre le choix par chemin dans `manual_matches` (remplace le précédent ; seuls `provider`, `id`, `title`, `type`, `year`, `originalLanguage` sont gardés). Le choix est indépendant de la ligne `files` : il survit à un retour en `pending` (fichier modifié, nouveau gabarit, sortie d'un groupe de doublons, `forget`) et à un fichier seulement ignoré. `POST /api/rename/apply` (annulation comprise) appelle `moveChoices` : le choix de la source passe à la destination (un choix déjà présent sur la destination est écrasé, effacé si la source n'en a pas). `purge` supprime les choix des fichiers disparus. Un choix incompatible avec le fichier (film pour un nom d'épisode) donne un verdict `no_match`, comme à l'aperçu.

Autres opérations de l'index : `moveRows(ops)` (après renommage : la ligne de `from` devient celle de `to`, état `ok` si `to` est la destination mémorisée, `to_rename` pour une annulation (même dossier que la destination mémorisée), `pending` sinon, `pending` sans destination ; une source absente n'invente rien), `forget(paths)`, `restat` (après retrait, pose `written_by_us`), `isOurWrite(chemin, taille, mtimeMs)`, `setIgnored`, `cleanPaths/listClean/cleanCounts`, `replaceErrors/addError/listErrors/dismissErrors/errorCounts`, `getScanFolders/setScanFolders`, `getVisibleLibraries/setVisibleLibraries`. `list`, `listClean` et `cleanPaths` acceptent un `prefix` (dossier ou fichier).

### Plan de renommage (`planService.ts`)

`planFiles(registry, config, files, requested, log)` : concurrence 4, `matchFilename` sur le nom de base (l'année du dossier de la carte, ex. `Les Tortues Ninja 2003`, sert d'indice `yearHint` quand le nom du fichier n'en a pas ; l'année du fichier l'emporte ; pas d'appel réseau en plus, le cache de recherche est clé sur la requête), puis `detectConflicts` (déjà identique = `unchanged`, destination existante ou prise dans le lot = `conflict`). Refus (`error`) : nom d'épisode apparié à un film, gabarit d'épisode invalide ; `no-match` : aucune correspondance, ou série sans numéro d'épisode. `REVIEW_THRESHOLD = 0,6` sépare `ready` de `review`. `transient` signale les échecs de fournisseur.

**Verrou de série par carte** (paramètre `lockOf`, mode `auto` sans `choice`) : les fichiers sont groupés par `cardFolder`. Pour une carte, le verrou est `LibraryIndex.folderMatch(folder)` (série la plus fréquente des lignes déjà vérifiées, score ≥ 0,6), sinon le premier plan de série fiable du lot. Il est imposé (`forced`, score d'origine conservé) aux autres fichiers de la carte qui ont un numéro d'épisode : deux épisodes d'un même dossier ne peuvent plus finir sous deux séries ou deux fournisseurs. Une renumérotation (score plafonné) ne verrouille pas. Les fichiers posés directement dans une bibliothèque ne sont pas verrouillés. L'indexeur et `/api/rename/plan` branchent tous deux `lockOf`. L'interface n'a plus de sélecteur global de fournisseur : la correction passe par « Changer l'association ».

### Autres services

- **`matchService.ts`** : `matchFilename` (parse, recherche, classement, détail d'épisode via `getEpisode` pour une série avec saison). Cache de recherche par run (`SearchCache`). `resolveOriginalLanguage` (VO d'un chemin, `null` si inconnue).
- **`stripBatch.ts`** : lot de retraits, séquentiel, annulable entre deux fichiers, état en mémoire ; les erreurs `strip` sont persistées dans `batch_errors`. Hook `prepare` = `refreshProbe` (`cleanIndex.ts`) : re-sonde un fichier si taille/date ont changé, si la sonde a plus de 7 jours (`PROBE_MAX_AGE_MS`) ou une autre version de détection.
- **`probeCache.ts`** : table `probes(path, size, mtime, vfq_tracks, detection, original_language)`. Un fichier inchangé n'est pas re-sondé. Un retrait refusé (rien à retirer, ou plus d'audio après) compte 0.

### Routes

| Route | Fichier | Rôle |
| --- | --- | --- |
| `GET /api/health` | health.ts | `{ status, version, commit }` (version = `package.json`, commit = `GIT_SHA` de l'image) |
| `POST /api/parse` | parse.ts | `parseFilename` |
| `POST /api/match` | match.ts | `{ filename, provider? }` -> correspondances |
| `POST /api/match/lookup` | match.ts | `{ url }` (1..2048) : lien de fiche TMDb/TVmaze -> `{ match }` (forme d'un élément de `matches`). 400 lien non reconnu ou fournisseur non configuré / sans `getById`, 404 fiche introuvable, 502 échec du fournisseur |
| `GET /api/providers` | providers.ts | état et santé des fournisseurs |
| `DELETE /api/cache` | cache.ts | vide `api_cache` |
| `GET /api/library?path=` | library.ts | contenu d'un dossier |
| `GET /api/library/scan?path&cursor&limit` | library.ts | fichiers vidéo, paginé |
| `POST /api/index/scan` | libraryIndex.ts | 202 `{ started }` ; corps optionnel `{ paths }` = scan ciblé (400 si un chemin est hors racine, absent ou non vidéo) |
| `GET /api/index/status` | idem | compteurs par état, `clean`, `errors`, phase et progression |
| `GET /api/index/items?state&cursor&limit&prefix?` | idem | page par état, `prefix` = dossier ou fichier |
| `GET /api/index/library` | idem | un groupe par carte `{ ...match, files, lowest, folder, library, states }` |
| `GET /api/index/library/files`, `/library/episodes` `?provider&id&folder` | idem | fichiers d'une carte (`folder` obligatoire) |
| `GET/PUT /api/index/visible-libraries` | idem | `{ available, selected }` / `{ libraries }` ; préférence d'affichage, liste vide = toutes, ne filtre aucune route |
| `GET/PUT /api/index/folders` | idem | dossiers scannables et choisis (liste vide = tout) |
| `POST /api/index/ignore`, `/unignore` | idem | `{ paths }` |
| `GET /api/index/clean?cursor&limit&prefix?` | idem | fichiers à nettoyer |
| `GET /api/index/errors`, `POST /api/index/errors/dismiss` | idem | erreurs des lots |
| `GET /api/media/tracks?path=` | media.ts | pistes d'un fichier |
| `POST /api/media/strip-quebec` | media.ts | retrait unitaire (`dryRun` possible) |
| `POST /api/media/strip-quebec/batch`, `GET` idem, `POST .../cancel` | media.ts | retrait en lot (`paths`, ou `fromIndex` avec `prefix` optionnel) |
| `POST /api/rename/plan` | rename.ts | `{ files, provider?, choice? }` (1 à 500 fichiers) ; `choice` = association choisie à la main, mémorisée par chemin |
| `POST /api/rename/apply` | rename.ts | `{ operations: [{ from, to }], undo? }` ; déplace la ligne d'index, la sonde et le choix manuel de la source à la destination, remplace les erreurs `rename`, tient le journal d'annulation (`settings.last_rename` : remplacé si au moins un renommage réussit ; avec `undo: true`, ne garde que les opérations en échec). Le fichier trop récent est accepté s'il est tel que le nettoyage l'a écrit (`isOurWrite`). Les lignes `files` et `probes` suivent le fichier (`moveRows`, `ProbeCache.move`) |
| `GET /api/rename/undo` | rename.ts | `{ operations }` : opérations qui annulent le dernier renommage (vide = rien à annuler) |

Les noms `strip-quebec*` sont historiques (à l'origine seul l'audio VFQ était retiré) et conservés. Les POST sans corps utile (`/analysis/stop`, `/batch/cancel`, `/errors/dismiss`) vivent dans un contexte Fastify isolé qui ignore le corps, pour accepter `Content-Type: application/json` vide ; `/api/index/scan` y vit aussi mais lit un corps JSON optionnel (vide accepté, JSON invalide = 400). Les messages d'erreur ne contiennent jamais de chemin absolu du serveur.

## Interface (`public/index.html`)

Un fichier, JS sans framework, cinq vues sélectionnées par hash plus la page d'une carte (`#title/<fournisseur>/<id>/<dossier encodé>`, route `GET /api/index/library/episodes?provider&id&folder` ; un hash mal formé ou incomplet ouvre l'accueil) : **Bibliothèque** (`home` ou `home/<bibliothèque>` : grille d'affiches, une par dossier, filtrable ; le filtre est dans le hash et le bouton « Retour » de la fiche y revient), **Scanner** (`data-view="scan"` : bouton de scan, progression par phase, compteurs, arbre de dossiers et fichiers à scanner par `POST /api/index/scan { paths }` lu avec `GET /api/library?path=` niveau par niveau, choix des dossiers des scans automatiques enregistré par `PUT /api/index/folders` ; les boutons « Scanner cette bibliothèque », « Scanner ce dossier » et « Rescanner » passent par la même fonction `startScan`, qui signale `started: false` et les 400), **Nettoyer** (`clean` : liste des fichiers à nettoyer, limitée par un périmètre bibliothèque ou dossier envoyé en `prefix` ; avec un périmètre la liste est chargée en entier et les compteurs sont calculés côté client, ceux de `/api/index/clean` étant globaux, retrait en lot avec progression et annulation, erreurs réessayables), **Renommer** (`rename` : listes issues de l'index, même périmètre (`prefix`), choix du fournisseur, plan, confirmation, application, bouton « Annuler le dernier renommage », erreurs). **Réglages** (`settings`) choisit les bibliothèques affichées dans la barre latérale (`GET/PUT /api/index/visible-libraries`, aucune coche = toutes ; la barre latérale seule est filtrée), affiche l'état des fournisseurs (`/api/providers`), le vidage du cache et la version (comparée à la dernière release GitHub). Le champ de recherche de la fenêtre « Changer l'association » accepte aussi l'adresse d'une fiche TMDb (film ou série) ou TVmaze : l'interface l'envoie à `POST /api/match/lookup` et réutilise la carte d'affiche du résultat, puis envoie le `choice` habituel à `/api/rename/plan`. Les actions irréversibles passent par une boîte de confirmation (`ask`). Style : `docs/DESIGN.md`.

## Configuration

Toutes les variables sont dans `.env.example` ; schéma et bornes dans `src/config/env.ts` (une valeur vide vaut « non défini » ou le défaut). Défauts du code qui diffèrent de `docker-compose.yml` : `SCAN_INTERVAL_MINUTES` 0 dans le code, 60 dans le compose. Les variables Portainer doivent être passées explicitement dans `environment:` du compose (`RENAME_*` n'existe plus ; en revanche `SCAN_FOLDERS` y figure).

## Build, CI, déploiement

| Besoin | Commande ou fichier |
| --- | --- |
| Développer | `npm run dev` (`tsx watch`) |
| Compiler / lancer | `npm run build` (`tsconfig.build.json` -> `dist/`), `npm start` |
| Types / tests | `npm run typecheck`, `npm test` (seuils de couverture dans `vitest.config.ts`) |
| Smoke post-déploiement | `npm run smoke -- http://hote:3010` |
| Exécutable local | `npm run package:sea` (bundle esbuild CJS + Node SEA, sortie `bin/`) |
| Image | `Dockerfile` : build `node:24-alpine`, exécution avec `ffmpeg`, utilisateur `node`, volumes `/media` et `/data`, `GIT_SHA` en `ARG`, healthcheck sur `/api/health` |
| CI | `.github/workflows/ci.yml` : typecheck + tests avec couverture, installe `ffmpeg` (les tests de pistes l'utilisent), Node via `.nvmrc` |
| Publication | `.github/workflows/docker.yml` sur push `main` : CI puis image GHCR `latest`, `<version>` et `<sha>` (amd64 + arm64), puis release GitHub `vX.Y.Z` si cette version de `package.json` n'a pas encore de release |
| NAS | `docker-compose.yml` + `docs/portainer.md` ; `PUID` / `PGID` = propriétaire de la bibliothèque |

**Versions** : la version de `package.json` est la source unique (`/api/health`, tag Git, tag d'image). Pour publier : monter la version dans `package.json` et fusionner sur `main`.

## Tests (`tests/`)

Une zone par fichier : `parser`, `corpus`, `namer`, `matcher`, `library`, `scanCursor`, `rename`, `media` (vrai ffmpeg), `vfq`, `languages`, `clean`, `indexer`, `duplicates`, `min-age`, `rename-index`, `folder-lock`, `match-route`, `match-lookup-route`, `provider-url`, `manual-choice`, `providers-route`, `cache-route`, `server`, `env`, `arcane`, `pipeline.integration` (disque et SQLite réels, faux fournisseurs) ; `tests/api/` par fournisseur (`tmdb`, `tvmaze`, `cached`, `registry`, `http`, `rateLimit`, `retryAfter`) ; `tests/mkv.ts` fabrique de petits MKV. Détails et procédure du corpus : `docs/TESTING.md`.

## Pièges connus

- **Sans base, pas d'index** : `buildApp` sans `cache` laisse `/api/index/*` en 503 (cas des tests de routes sans base).
- **`DETECTION_VERSION`** : tout changement de `trackRemoval` doit l'incrémenter, sinon les anciennes sondes restent crues.
- **Le choix des dossiers purge l'index** des fichiers hors sélection au scan suivant.
- **`POST /api/rename/apply` et l'index** : la ligne d'index, la sonde (`probes`) et le choix manuel (`manual_matches`) suivent le fichier ; la liste est à jour sans scan et l'interface relit ses listes (`reloadLists`). Un fichier renommé ou supprimé hors de MediaForge est vu comme nouveau au scan suivant et perd son choix (purge).
- **État en mémoire** (perdu au redémarrage) : progression du scan et `lastError` de l'indexeur, `StripBatchJob`, santé des fournisseurs. Persistés : index, erreurs de lots, sondes, cache, dossiers choisis.
- **Ne pas lancer deux retraits sur un même fichier** : refusé par 409 (`inProgress`).
- **Fichier trop récent** : ni vérifié, ni renommé, ni retiré tant que `SCAN_MIN_AGE_MINUTES` n'est pas écoulé. Exception : un fichier réécrit par un retrait de pistes (taille et date identiques à celles notées par `restat`) peut être renommé et vérifié aussitôt.
- **Les tests de pistes** dépendent de `ffmpeg` ; sans lui ils sont ignorés et la couverture chute.
