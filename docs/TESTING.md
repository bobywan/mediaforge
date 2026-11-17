# Tests

## Pyramide

| Niveau | Où | Lancer | Ce que ça attrape |
| --- | --- | --- | --- |
| Unitaire | `tests/**/*.test.ts`, `tests/api/` | `npm test` | Logique isolée : parseur, namer, fournisseurs (HTTP simulé), index, routes (`app.inject`). |
| Corpus | `tests/corpus/corpus.json` + `tests/corpus.test.ts` | `npx vitest run tests/corpus.test.ts` | Régressions du parseur sur de vrais noms de fichiers. |
| Intégration | `tests/pipeline.integration.test.ts` | `npx vitest run tests/pipeline.integration.test.ts` | Scan, vérification par lots, index, doublons et relances incrémentales, avec vrai disque et vraie base SQLite, faux fournisseurs. |
| Smoke | `scripts/smoke.mjs` | `npm run smoke -- http://hote:3010` | Un déploiement qui répond mais dont les fournisseurs ou l'index sont cassés. Lecture seule (GET). |
| UI | à venir | | Voir « Plus tard » ci-dessous. |

Fichiers trop récents (`SCAN_MIN_AGE_MINUTES`) : `tests/min-age.test.ts` (seuil exact, mtime futur, valeur 0, drain mixte, doublons, lot `/api/rename/apply` mixte). Les tests d'`Indexer` fixent `SCAN_MIN_AGE_MINUTES=0` pour que les fichiers fraîchement écrits soient vérifiés ; vieillir un fichier avec `utimes`, jamais avec `sleep`.

Typage : `npm run typecheck`. Couverture : `npm test -- --coverage` (rapport dans `coverage/`).

## Ajouter un cas au corpus

Chaque bug de prod du parseur devient un cas. La procédure est en en-tête de `tests/corpus/corpus.json` (`_how_to_add`) :

1. Ajouter `{ "input": "<nom vu en prod>", "kind", "title", "year"?, "season"?, "episodes": [...], "part"? }` à `cases`.
2. Écrire l'attendu en lisant le nom, pas en recopiant la sortie du parseur.
3. Si le parseur se trompe : mettre le cas dans `knownIssues` (`expected`, `actual`, `note`). Le test échoue dès que le bug est corrigé : déplacer alors l'entrée vers `cases`.
4. Noms de fichiers médias uniquement, aucune autre donnée personnelle.

## Smoke test

`npm run smoke -- [baseUrl] [--wait=5]` (défaut `http://localhost:3010`). Lit `/api/health`, `/api/providers`, `/api/index/status` (deux échantillons si un run est en cours) et `/api/analysis`.
Code de sortie 1 si un contrôle critique échoue (service injoignable, aucun fournisseur configuré, index indisponible). Les `WARN` (erreur récente, fournisseur jamais OK, scan ancien, pas de progrès) ne font pas échouer. `OLD` signale un champ absent d'une ancienne version.

## Ce que la CI exige

`.github/workflows/ci.yml` (pull request et push hors `main` ; sur `main`, c'est `docker.yml` qui l'appelle, une seule fois) : Node 24, `npm ci`, `npm run typecheck`, `npm test -- --coverage`. Les seuils de couverture sont dans `vitest.config.ts` (lignes et instructions 93 %, fonctions 95 %, branches 87 %, un peu sous la mesure). `docker.yml` appelle ce workflow : l'image GHCR n'est publiée que s'il passe.

## Plus tard : Playwright

Pour l'UI (`public/index.html`, tableau fenêtré, pastilles, progression), ajouter Playwright avec un serveur local branché sur de faux fournisseurs (même principe que `tests/pipeline.integration.test.ts`), un dossier média temporaire de fichiers vides, et 3 ou 4 parcours : scan avec progression, filtre Doublons, défilement du tableau d'analyse, ignorer / rétablir. Non installé pour l'instant.
