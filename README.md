# MediaForge

Application **personnelle et non commerciale** de renommage et d'organisation de fichiers multimédias (films, séries, mangas). Elle remplace FileBot pour mon usage.

## Fonctionnalités visées

- Analyse des noms de fichiers : titre, année, saison/épisode (`S01E02`, `1x02`), tags de qualité et de release.
- Recherche de métadonnées via **TMDb** et **TVmaze** (clients réels), avec **OMDb** (compteur quotidien `OMDB_DAILY_LIMIT`, pause à minuit UTC une fois atteint) et **AniDB** (recherche par titre via le dump officiel `anime-titles`, téléchargé au plus une fois par 24 h dans `DATA_DIR` ; activé par `ANIDB_CLIENT`).
- API + interface web : glisser-déposer des fichiers, mode automatique ou choix du fournisseur de métadonnées.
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

`DATA_DIR` (défaut `./data`, `/data` dans Docker) contient `mediaforge.db`, le cache SQLite des appels aux fournisseurs : 30 jours pour un résultat, 24 h pour une réponse vide, erreurs jamais mises en cache. Les appels sont espacés par fournisseur (OMDb 250 ms, TMDb et TVmaze 100 ms) et un `Retry-After` sur 429 est respecté (30 s max). `DELETE /api/cache` vide le cache (`{ "cleared": n }`). Le même dossier contient `anime-titles.dat.gz` (dump AniDB, rafraîchi au plus une fois par 24 h ; un échec de téléchargement est mémorisé dans `anime-titles.dat.gz.failed`, 6 h, ou 24 h sur une erreur 4xx) et, dans la base, le compteur quotidien OMDb (non effacé par `DELETE /api/cache`). Monter `DATA_DIR` sur un volume pour le conserver.

## Index de la bibliothèque

`mediaforge.db` contient aussi un index des fichiers vidéo (chemin, taille, date, état). Un scan parcourt toute la bibliothèque, ne vérifie auprès des fournisseurs que les fichiers nouveaux ou modifiés (ou si `MOVIE_FORMAT` / `EPISODE_FORMAT` ont changé), puis classe chaque fichier : `ok` (déjà bien nommé, correspondance ≥ 0,6 : liste blanche automatique), `to_rename`, `no_match`, `conflict` ou `ignored`. Rien n'est jamais renommé automatiquement.

- `SCAN_INTERVAL_MINUTES` (défaut 0 = désactivé, max 10080) : scan périodique, le premier ~10 s après le démarrage. `SCAN_BATCH` (défaut 200, 1 à 2000) : fichiers vérifiés par scan, le reste reste `pending` pour le scan suivant. Une erreur passagère d'un fournisseur laisse les fichiers `pending` (jamais `no_match`) et arrête le scan.
- API : `POST /api/index/scan` (202 `{ started }`, un seul scan à la fois), `GET /api/index/status`, `GET /api/index/items?state=to_rename|no_match|conflict|ignored&cursor&limit`, `POST /api/index/ignore` et `/unignore` (`{ paths }`, 1 à 1000 chemins relatifs). Un fichier ignoré le reste jusqu'à sa modification. Après `POST /api/rename/apply`, les lignes des fichiers renommés sont supprimées et revues au scan suivant. Sans base (pas de cache), ces routes répondent 503.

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

L'interface propose un aperçu avant toute modification : sélectionne les fichiers à la main dans la bibliothèque, vérifie les destinations, coche ceux à renommer, puis « Appliquer ». Un bouton permet d'annuler le dernier renommage.

- Un fichier existant n'est jamais écrasé ; les destinations restent dans `MEDIA_ROOT`.
- Gabarits configurables : `MOVIE_FORMAT` et `EPISODE_FORMAT` (jetons `{title}` `{year}` `{season:2}` `{episode:2}` `{episodeTitle}`).
  Par défaut : `Films/{title} ({year})` et `Series/{title}/{title} - {season}x{episode:2} - {episodeTitle}`, soit `Films/Abominable (2019).mkv` et `Series/Arcane/Arcane - 1x01 - Titre.mkv`.
  `MEDIA_ROOT` doit donc être le dossier parent qui contient `Films` et `Series`.
- Le scan de la bibliothèque est paginé (`GET /api/library/scan?path=&cursor=&limit=`, 1000 fichiers par page par défaut, 5000 max) : il n'y a plus de limite globale. `MAX_SCAN_DEPTH` (défaut 20, de 1 à 64) borne la profondeur des sous-dossiers parcourus.
- L'application n'a pas d'authentification : à garder sur le réseau local ou derrière un VPN.

## Structure

```
src/core/     parsing des noms de fichiers
src/api/      clients de métadonnées (TMDb, TVmaze, AniDB, OMDb)
src/server/   serveur Fastify
src/utils/    utilitaires (HTTP, limiteur de débit, logs)
tests/        tests Vitest
```
