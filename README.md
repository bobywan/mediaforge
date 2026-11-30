# MediaForge

Application **personnelle et non commerciale** de renommage et d'organisation de fichiers multimédias (films, séries, mangas). Elle remplace FileBot pour mon usage.

## Fonctionnalités visées

- Analyse des noms de fichiers : titre, année, saison/épisode (`S01E02`, `1x02`), tags de qualité et de release.
- Recherche de métadonnées via **TMDb** et **TVmaze** (clients réels), avec **OMDb** (compteur quotidien `OMDB_DAILY_LIMIT`, pause à minuit UTC une fois atteint) et **AniDB** (recherche par titre via le dump officiel `anime-titles`, téléchargé au plus une fois par 24 h dans `DATA_DIR` ; activé par `ANIDB_CLIENT`).
- API + interface web en trois onglets (Scanner, Nettoyer, Renommer) sur un index persistant ; mode automatique ou choix du fournisseur de métadonnées.
- Déploiement sur NAS via Docker / Portainer, ou exécutable local (Node SEA).

## Stack

TypeScript (ESM), Node.js 24+, Fastify, Vitest, `tsx` pour le développement.

## Démarrage

```bash
cp .env.example .env   # puis renseigner les clés API
npm install
npm run dev            # serveur en mode watch sur http://localhost:3000
npm test
```

## Variables d'environnement

Voir `.env.example`. TMDb demande une clé v3 (`TMDB_API_KEY`) ou un jeton v4 (`TMDB_READ_TOKEN`). TVmaze n'a pas besoin de clé. Ne jamais commiter `.env`.

`DATA_DIR` (défaut `./data`, `/data` dans Docker) contient `mediaforge.db`, le cache SQLite des appels aux fournisseurs : 30 jours pour un résultat, 24 h pour une réponse vide, erreurs jamais mises en cache. Les appels sont espacés par fournisseur (OMDb 250 ms, TMDb et TVmaze 100 ms) et un `Retry-After` sur 429 est respecté (30 s max). `DELETE /api/cache` vide le cache (`{ "cleared": n }`). Le même dossier contient `anime-titles.dat.gz` (dump AniDB, rafraîchi au plus une fois par 24 h ; un échec de téléchargement est mémorisé dans `anime-titles.dat.gz.failed` : fin du blocage puis cause, 6 h, ou 24 h sur une erreur 4xx ; visible dans `details` de `GET /api/providers`) et, dans la base, le compteur quotidien OMDb (non effacé par `DELETE /api/cache`). Monter `DATA_DIR` sur un volume pour le conserver.

## Index de la bibliothèque

`mediaforge.db` contient aussi un index des fichiers vidéo (chemin, taille, date, état). Un scan parcourt toute la bibliothèque, ne vérifie auprès des fournisseurs que les fichiers nouveaux ou modifiés (ou si `MOVIE_FORMAT` / `EPISODE_FORMAT` ont changé), puis classe chaque fichier : `ok` (déjà bien nommé, correspondance ≥ 0,6 : liste blanche automatique), `to_rename`, `no_match`, `conflict` (la destination existe déjà sur disque), `duplicate` ou `ignored`. Rien n'est jamais renommé automatiquement.

- **Dossiers scannés** : `SCAN_FOLDERS` (ex. `Films,Series,Concerts,Download`) limite le scan à ces dossiers de premier niveau de `MEDIA_ROOT` ; vide = tout. Un dossier illisible (permission refusée, introuvable) est loggé puis ignoré : le scan continue, et l'index n'est alors pas purgé des fichiers « disparus ».
- **Lots et reprise** : les fichiers à vérifier le sont par lots de `SCAN_BATCH` (défaut 200, 1 à 2000). Le lot ménage les limites de débit de TMDb, TVmaze et OMDb (1000 requêtes par jour) et la protection anti-ban d'AniDB ; c'est aussi l'unité de commit en base, donc l'avancement est visible et un arrêt reprend au lot suivant. Avec `SCAN_DRAIN=true` (défaut), un scan (manuel ou planifié) enchaîne les lots jusqu'à épuisement des fichiers `pending` ; `false` = un seul lot par scan (ancien comportement). Une erreur passagère d'un fournisseur laisse les fichiers `pending` (jamais `no_match`) et arrête le scan ; le suivant reprend.
- **Fichiers récents** : un fichier modifié depuis moins de `SCAN_MIN_AGE_MINUTES` minutes (défaut 10, 0 = désactivé, max 10080) est peut-être encore en cours de téléchargement. Il reste `pending` (compté dans `counts.pending`), n'est ni vérifié ni proposé au renommage, et n'empêche pas le lot suivant ni la fin du scan ; il est réessayé au scan suivant. `POST /api/rename/apply` refuse aussi de le déplacer (erreur `Fichier modifié il y a moins de N min`).
- **Planification** : `SCAN_INTERVAL_MINUTES` (défaut du code 0 = désactivé, max 10080) lance un scan périodique, le premier ~10 s après le démarrage. `docker-compose.yml` le fixe à 60 par défaut (et `.env.example` aussi) : sans cela rien ne vide les `pending` et la bibliothèque n'est jamais classée toute seule. Un seul scan à la fois.
- **Doublons** (`duplicate`) : au niveau de tout l'index (pas seulement du lot), les fichiers qui visent la même destination, sans tenir compte de la casse ni de l'extension (`Aladdin (1992).mkv` et `.mp4`), sont mis à part. Un fichier déjà bien nommé (`ok`) du groupe reste `ok` ; tous les autres du groupe passent `duplicate` avec le message `Même destination que <chemin>` (sans fichier `ok`, tous le deviennent). Recalculé après chaque lot, chaque ignore/unignore et chaque renommage ; un doublon dont le groupe disparaît repasse `pending` et est re-vérifié. Ignorer un doublon le fait sortir du groupe. Chaque élément `duplicate` porte `duplicateOf` : les chemins des autres fichiers du groupe.
- **Multi-disques** : `X (2026).CD1.mkv` / `CD2`, `cd1`, `disc1`, `part1` (numéro accolé) donnent `Films/X (2026) - cd1.mkv` / `- cd2.mkv` (convention Plex/Jellyfin) et ne sont pas des doublons entre eux. `Part 2` avec espace reste dans le titre.
- **Noms** : les caractères de formatage invisibles (U+200B-U+200F, U+202A-U+202E, U+2060, U+FEFF) sont ignorés ; `Special N`, `Spécial N`, `OAV N`, `OVA N` après un titre sont lus comme saison 0, épisode N (`Gurren Lagann - Special 10 - Épisode 10.mkv` → `Gurren Lagann`, 0x10).
- **Animes** : seul un nom au format `[Groupe] Titre - 05` est classé `anime` et va vers AniDB. Une bibliothèque en `Titre - S01E05` est un épisode et passe par TMDb (titres dans `TMDB_LANGUAGE`, français par défaut) puis TVmaze. AniDB ne sert qu'aux noms de release d'anime.

## API

| Route | Rôle |
| --- | --- |
| `GET /api/providers` | Fournisseurs : `id`, `label`, `configured`, `kinds`, plus `lastError`, `lastErrorAt`, `lastOkAt` (en mémoire, depuis le démarrage ; un échec en mode auto, avalé au profit du fournisseur suivant, y figure et est journalisé) et `details` (`null`, sauf AniDB : `dumpPresent`, `dumpMtime`, `blockedUntil` = fin du blocage anti-ban après un échec, `lastDownloadError`). |
| `POST /api/index/scan` | 202 `{ started }`, un scan à la fois ; draine les lots si `SCAN_DRAIN`. |
| `GET /api/index/status` | `running`, `counts` (par état, `duplicate` compris), `lastRunAt`, `lastError`, `tooRecent` (fichiers `pending` laissés de côté au dernier scan car trop récents), `phase`, `found`, `toVerify`, `done` (fichiers vérifiés pendant le scan), `startedAt`, `updatedAt`. |
| `GET /api/index/items?state=to_rename\|no_match\|conflict\|duplicate\|ignored&cursor&limit` | Page triée par chemin ; les `duplicate` ont `status: "duplicate"`, `message` et `duplicateOf`. |
| `POST /api/index/ignore` / `unignore` | `{ paths }`, 1 à 1000 chemins relatifs. Un fichier ignoré le reste jusqu'à sa modification. |
| `DELETE /api/cache` | Vide le cache des fournisseurs (`{ "cleared": n }`) ; il n'y a volontairement ni lecture ni écriture. |
| `GET /api/media/tracks?path=` | `{ path, originalLanguage, sizeBytes, tracks }` : pistes vidéo/audio/sous-titres (`index`, `type`, `codec`, `language`, `title`, `default`, `remove`, `quebec`). `remove` : `'vfq'`, `'ad'`, `'lang'` ou `null` (raison du retrait) ; `quebec` (= `remove === 'vfq'`) est gardé pour compatibilité. Demande `ffprobe` (503 s'il est absent). |
| `POST /api/media/strip-quebec` | `{ path, dryRun? }` : retire les pistes VFQ (audio et sous-titres) et d'audiodescription sans réencodage (voir ci-dessous). Le nom de la route est historique. |
| `POST /api/media/strip-quebec/batch`, `GET` (état), `POST .../cancel` | Même retrait en lot, un fichier à la fois (voir « Pistes VFQ et audiodescription »). |
| `GET /api/index/clean`, `GET /api/index/errors`, `POST /api/index/errors/dismiss`, `POST /api/media/strip-quebec/batch` `{ fromIndex }` | Section Nettoyer, erreurs des lots, retrait depuis l'index : voir `docs/API.md` (sections Scanner, Nettoyer, Renommer-Déplacer). |
| `POST /api/rename/apply` | Refuse (par opération) deux destinations identiques dans la requête, ne s'arrête pas sur une erreur. Après un renommage, les lignes d'index des fichiers concernés sont supprimées et revues au scan suivant. |

`/api/index` est un espace de noms (status, items, scan, ignore…), pas une ressource. Sans base (pas de cache), les routes `/api/index/*` répondent 503.

## Scripts

| Script | Rôle |
| --- | --- |
| `npm run dev` | Serveur en mode watch |
| `npm run build` / `npm start` | Compilation vers `dist/` et lancement |
| `npm run typecheck` | Vérification des types |
| `npm test` | Tests Vitest |
| `npm run package:sea` | Exécutable local (Node SEA) |
| `npm run docker:build` | Image Docker |

## Docker / Portainer

```bash
docker compose up -d
```

Voir `docs/portainer.md` pour le déploiement pas à pas sur Portainer.

## Renommage

L'interface propose un aperçu avant toute modification : choisis une liste issue du dernier scan, vérifie les destinations, coche ceux à renommer, puis « Appliquer ». Un bouton permet d'annuler le dernier renommage.

- Un fichier existant n'est jamais écrasé ; les destinations restent dans `MEDIA_ROOT`. Le renommage ne déplace plus le fichier : il garde son dossier et seul son nom change (le plan applique le dernier segment du gabarit au dossier d'origine).
- Gabarits configurables : `MOVIE_FORMAT` et `EPISODE_FORMAT` (jetons `{title}` `{year}` `{season:2}` `{episode:2}` `{episodeTitle}`).
  Par défaut : `Films/{title} ({year})` et `Series/{title}/{title} - {season}x{episode:2} - {episodeTitle}`. Seul le dernier segment compte pour le plan : `Films/Abominable (2019).mkv` devient `Abominable (2019).mkv` dans son dossier actuel, et un épisode `Arcane - 1x01 - Titre.mkv`. (`POST /api/rename/apply` accepte toujours une destination dans un autre dossier de `MEDIA_ROOT`.)
- Le scan de la bibliothèque est paginé (`GET /api/library/scan?path=&cursor=&limit=`, 1000 fichiers par page par défaut, 5000 max) : il n'y a plus de limite globale. `MAX_SCAN_DEPTH` (défaut 20, de 1 à 64) borne la profondeur des sous-dossiers parcourus.
- L'application n'a pas d'authentification : à garder sur le réseau local ou derrière un VPN.

## Pistes VFQ et audiodescription

`POST /api/media/strip-quebec` remuxe le fichier avec `ffmpeg -c copy` (image Docker : `ffmpeg` installé ; en local, `ffmpeg` et `ffprobe` doivent être dans le `PATH`) sans les pistes à retirer, dans un temporaire caché du même dossier puis remplacement atomique après vérification. Il faut donc de la place libre pour une seconde copie du fichier.

- Sont retirés, et rien d'autre (VFF/TrueFrench, VO, sous-titres VFF, forcés VFF et anglais restent) :
  - **VFQ** (`remove: "vfq"`) : une piste **audio ou sous-titres** dont la langue est `fr`/`fre`/`fra` (ou `language_ietf` `fr-CA`) **et** dont le titre évoque le Québec, regex `/qu[ée]b|canad|\bvfq\b|\bvfc\b|fr[-_ ]?ca/i` (`Québec`, `Canadien`, `VFQ`, `VFC`, `fr-CA`, y compris « Français Forcé (VFQ) »). Le code ISO ne distingue pas fr-CA de fr-FR : une VFQ sans titre n'est jamais détectée ni retirée.
  - **Autre langue** (`remove: "lang"`, désactivable par `STRIP_OTHER_LANGUAGES=false`) : une piste **audio ou sous-titres** dont la langue n'est ni la **VO** ni le français. Exemple, VO anglaise avec des pistes `en`, `fr`, `es`, `de`, `fr-CA` : `en` et `fr` restent, `es`, `de` et `fr-CA` (VFQ) sont retirées ; si la VO est le français, seul le français est gardé. La VO est le `original_language` du meilleur résultat TMDb (`originalLanguage` sur `GET /api/media/tracks` et sur chaque ligne d'analyse, ISO 639-1) ; **VO inconnue = pas de retrait par langue** (autres fournisseurs que TMDb, aucune correspondance). Les codes de piste (`eng`, `fre`, `jpn`…) sont ramenés en ISO 639-1 ; une piste sans langue ou `und`/`mis`/`zxx` est toujours conservée.
  - **Audiodescription** (`remove: "ad"`) : une piste **audio**, quelle que soit sa langue, dont la disposition ffprobe `visual_impaired` vaut 1, ou dont le titre matche `/audio[ -]?desc|description audio/i` (insensible à la casse) ou `/\bAD\b/` (majuscules seulement : « Mad Max » ou « Adventure » ne matchent pas).
- Refus (422) s'il n'y a rien à retirer ou si le fichier n'aurait plus aucune piste audio ; 409 si le fichier a été modifié depuis moins de `SCAN_MIN_AGE_MINUTES` ou si un retrait est déjà en cours dessus. `dryRun: true` ne modifie rien (`bytesAfter: null`).
- La requête dure le temps du remux (plusieurs minutes pour un gros fichier sur un NAS).

**Détection au scan.** Chaque ligne de `GET /api/analysis` porte `vfq` (noms historiques : au moins une piste à retirer, VFQ audio/sous-titres ou audiodescription, et seulement si le retrait est possible : un fichier qui n'aurait plus aucun audio après coup vaut `false`), `originalLanguage` (VO, `null` si inconnue), `vfqTracks` (nombre de pistes à retirer, toutes raisons) et `vfqError` (message si ffprobe ne lit pas le fichier ; `vfq` vaut alors `false`, le scan continue). Un seul ffprobe à la fois. Le résultat est mémorisé par (chemin, taille, date) dans la table `probes` de `mediaforge.db`, avec la version de la règle de détection (`DETECTION_VERSION`) et la VO (un changement de VO re-sonde le fichier) : une ligne d'une autre version est ignorée et re-sondée (les fichiers déjà sondés avant l'ajout des sous-titres et de l'audiodescription le sont donc au prochain scan) ; un re-scan ne re-sonde que les fichiers nouveaux ou modifiés (et les illisibles, jamais mémorisés). Si `ffprobe` est absent, le scan continue sans VFQ et `vfqUnavailable` (au niveau de la réponse) porte le message, une seule fois.

**Retrait en lot.** `POST /api/media/strip-quebec/batch` `{ paths }` (1 à 1000 chemins vidéo, tous validés comme ci-dessus : un seul invalide refuse le lot, 400/404 ; 409 si un lot tourne déjà) répond 202 `{ started, total }` et retire les pistes VFQ et d'audiodescription **un fichier à la fois** avec les mêmes garanties que le retrait unitaire. `GET .../batch` donne l'état (il survit au rechargement de la page, pas au redémarrage du serveur) : `state` (`idle|running|done|cancelled`), `cancelRequested`, `total`, `done` (fichiers traités, quel que soit le résultat), `failed` (statut `error`), `current`, `bytesSaved` et `items[]` (`path`, `status` = `pending|running|ok|skipped|error`, `bytesBefore`, `bytesAfter`, `error`). Rien à retirer ou fichier trop récent (409) = `skipped` ; fichier illisible, remux en échec ou disparu = `error` ; le lot continue dans tous les cas. `POST .../batch/cancel` (`{ cancelled }`) s'arrête après le fichier en cours, jamais au milieu d'un remux. Après un retrait réussi (lot ou unitaire), le cache de sonde, la ligne d'analyse et la ligne d'index du fichier sont mis à jour : `vfq` repasse à `false` sans re-scan.

## Structure

```
src/core/     parsing des noms, gabarits, parcours du disque, pistes ffprobe/ffmpeg
src/api/      clients de métadonnées (TMDb, TVmaze, AniDB, OMDb), cache, quota
src/server/   serveur Fastify, index SQLite, scan, plan de renommage, retrait en lot
src/utils/    utilitaires (HTTP, limiteur de débit)
public/       interface web (un seul fichier)
tests/        tests Vitest
```

## Documentation

| Fichier | Contenu |
| --- | --- |
| `docs/ARCHITECTURE.md` | carte complète du code, flux d'un scan, schéma SQLite, routes, CI, pièges connus |
| `docs/API.md` | sections Scanner, Nettoyer, Renommer-Déplacer |
| `docs/TESTING.md` | pyramide de tests, corpus, smoke, CI |
| `docs/DESIGN.md` | style de l'interface |
| `docs/portainer.md` | déploiement sur Portainer |
