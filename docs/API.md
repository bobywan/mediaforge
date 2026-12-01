# API : sections Scanner, Nettoyer, Renommer-Déplacer

Trois sections indépendantes qui lisent le même index SQLite (`files` dans `mediaforge.db`). Seul le scan lit le disque et les fournisseurs ; Nettoyer et Renommer lisent l'index. Toutes les routes `/api/index/*` répondent `503 { "error" }` sans base (pas de cache). Les messages sont en français. Les routes déjà documentées dans le README (`/api/index/scan`, `/items`, `/ignore`, `/unignore`, `/api/media/*`, `/api/rename/*`) ne changent pas, sauf ce qui est dit ci-dessous.

## Scanner

`POST /api/index/scan` → `202 { started }` (inchangé). Un scan fait maintenant trois phases : `scanning` (parcours, taille et date), `verifying` (fournisseurs, par lots), `probing` (ffprobe, un fichier à la fois). Un fichier dont `(chemin, taille, date)` n'a pas changé n'est ni re-vérifié ni re-sondé. Un changement de `MOVIE_FORMAT` / `EPISODE_FORMAT` re-vérifie les fichiers mais garde leur sonde. La sonde passe aussi quand un fournisseur est en panne (elle ne concerne que les fichiers déjà vérifiés). Si `ffprobe` est absent, le scan finit et `lastError` le dit ; les fichiers sont sondés au scan suivant.

`GET /api/index/status` : champs existants, plus

```json
{
  "phase": "scanning | verifying | probing | null",
  "toProbe": 120, "probed": 37,
  "clean": { "files": 12, "tracks": 31, "bytes": 48230000000, "unprobed": 0 },
  "errors": { "strip": 0, "rename": 2 }
}
```

`toProbe` / `probed` : fichiers à sonder et déjà sondés pendant ce run. `clean` : voir ci-dessous. `errors` : nombre d'erreurs mémorisées par type.

## Nettoyer

`GET /api/index/clean?cursor&limit&prefix` : fichiers qui ont au moins une piste à retirer (VFQ, audiodescription, autre langue que la VO et le français), triés par chemin. `limit` 1 à 1000 (défaut 200), `cursor` = `next` de la page précédente.

```json
{
  "items": [{ "path": "Films/A (2001).mkv", "size": 123, "mtime": 1700000000000, "tracks": 2, "probedAt": 1700000100000 }],
  "next": null,
  "counts": { "files": 12, "tracks": 31, "bytes": 48230000000, "unprobed": 0 }
}
```

`prefix` (dossier ou fichier relatif à MEDIA_ROOT) restreint `items` et `counts` à ce périmètre ; sans `prefix`, `counts` est global. `counts.unprobed` : fichiers dont la sonde manque ou date d'une autre version de la règle de détection (le scan les sonde). Un fichier dont la sonde a échoué (illisible) n'est pas dans la liste et n'est pas retenté avant d'être modifié.

`POST /api/media/strip-quebec/batch` accepte maintenant exactement un de :

- `{ "paths": [...] }` : comme avant (1 à 1000 chemins, tous validés d'abord ; un seul invalide refuse le lot).
- `{ "fromIndex": true }` : tous les fichiers à nettoyer de l'index (pas de limite de 1000). Un fichier disparu depuis devient une erreur de son élément, pas un refus du lot.

Réponses : `202 { started: true, total }` ; `200 { started: false, total: 0 }` si rien à nettoyer ; `400` (les deux ou aucun) ; `409` (un lot tourne) ; `503` (`fromIndex` sans index).

Avant de retirer les pistes d'un fichier du lot, le serveur compare le fichier à l'index : si sa taille ou sa date diffèrent, ou si la sonde a plus de 7 jours (constante `PROBE_MAX_AGE_MS`, `src/server/cleanIndex.ts`) ou une autre version de détection, ce fichier seul est re-sondé (ffprobe) et l'index mis à jour, sans re-scan. L'élément porte alors `note`, par exemple `"Fichier modifié depuis le scan : re-sondé (0 piste(s) à retirer)."`. Si la re-sonde est impossible, la `note` le dit et le retrait est tenté quand même (il sonde de toute façon le fichier lui-même). Après un retrait réussi, la ligne d'index passe à la nouvelle taille et date, `tracks = 0` : le fichier quitte la liste.

`GET /api/media/strip-quebec/batch` : inchangé, sauf que chaque élément de `items[]` peut porter `note`.

```json
{ "state": "done", "total": 3, "done": 3, "failed": 1, "current": null, "bytesSaved": 100,
  "items": [{ "path": "...", "status": "ok|skipped|error|pending|running", "bytesBefore": 10, "bytesAfter": 4, "error": "...", "note": "..." }] }
```

Le lot ne s'arrête jamais sur une erreur : l'élément passe `error` (avec `error`) et le suivant est traité. `skipped` (rien à retirer, fichier trop récent) n'est pas une erreur. Seules les `error` sont mémorisées (voir ci-dessous).

## Renommer-Déplacer

`POST /api/rename/plan` (même corps, même réponse) : un élément porte `originalLanguage` (VO ISO 639-1) quand `STRIP_OTHER_LANGUAGES` est actif et que la VO est connue. Nouveaux refus, `status: "error"` avec `message` et sans `destination` :

- le nom est celui d'un épisode (numéro d'épisode trouvé) mais la correspondance est un film : `Le nom ressemble à un épisode mais « X » est un film : proposition refusée.` ;
- `EPISODE_FORMAT` ne contient pas `{season}` quelque part et `{episode}` dans le nom du fichier (dernier segment) : `Gabarit d'épisode invalide : le nom du fichier doit contenir {season} et {episode}.` Un titre d'épisode manquant n'enlève jamais la saison ni le numéro.

Dans l'index ces éléments sont classés `no_match` avec ce message (jamais `to_rename` ni `duplicate`).

`POST /api/rename/apply` (même corps `{ operations: [{ from, to }] }`, même réponse `{ results: [{ from, to, status: "renamed|skipped|error", error? }] }`) :

- deux opérations de la requête qui visent la même destination (casse ignorée) sont refusées **toutes les deux** (`status: "error"`, `Même destination qu’une autre opération de la requête : refusé.`), aucune n'est déplacée ;
- une erreur sur une opération (source absente, destination existante, déplacement entre deux volumes, droits) ne stoppe jamais la suite ;
- les erreurs de la requête remplacent les erreurs `rename` mémorisées (`path` = `from`) ; une requête sans erreur les efface.

## Erreurs des lots (survivent au redémarrage)

Table `batch_errors (kind, path, message, at)`. Une erreur par `(kind, path)` ; `at` en ms epoch. `kind` : `strip` (remplacées au démarrage de chaque lot de retrait) ou `rename` (remplacées par chaque `POST /api/rename/apply`).

`GET /api/index/errors?kind=strip|rename` (sans `kind` : tous)

```json
{ "items": [{ "kind": "strip", "path": "Films/B (2002).mkv", "message": "Fichier illisible par ffprobe.", "at": 1700000000000 }],
  "paths": ["Films/B (2002).mkv"] }
```

`POST /api/index/errors/dismiss?kind=strip|rename` (sans corps ; sans `kind` : tout) → `{ "dismissed": n }`.

**Réessayer** : renvoyer `paths` tel quel à `POST /api/media/strip-quebec/batch` `{ paths }` (type `strip`), ou à `POST /api/rename/plan` `{ files: paths }` puis `/api/rename/apply` (type `rename`, `path` est la source). Le nouveau lot remplace les erreurs du même type : ce qui réussit disparaît.
