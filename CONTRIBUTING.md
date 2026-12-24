# Contribuer à MediaForge

Ce guide s'adresse aux personnes comme aux assistants IA. L'installation et les commandes sont dans le
[README](README.md). Ce fichier dit comment proposer un changement.

Ce projet est développé avec l'aide d'un assistant IA (Claude, Anthropic).

## Démarrer

1. Node de `.nvmrc` (`nvm use`).
2. `npm ci`, puis `npm run typecheck` et `npm test` doivent passer.

## Branches et pull requests

- On ne commite jamais sur `main`. Une branche par sujet : `feat/…`, `fix/…`, `docs/…`, `chore/…`, partie de `origin/main` à jour.
- Une pull request par branche, relue avant le merge. Seul le propriétaire du dépôt merge.

## Commits et versions

Message : `type(portée): description`, en français, à l'impératif, court. La portée est facultative.

```
feat(indexeur): ajoute le mode pending
fix(renommage): garde la date après nettoyage
docs: complète le guide d'installation
```

Le type décide de la version ([SemVer](https://semver.org/lang/fr/)) :

| Type                                            | Version                                   |
| ----------------------------------------------- | ----------------------------------------- |
| `feat`                                          | mineure (`0.4.0` → `0.5.0`)               |
| `fix`, `perf`, `refactor`, `revert`             | correctif (`0.4.0` → `0.4.1`)             |
| `type!:` ou pied `BREAKING CHANGE: …`           | majeure (`0.4.0` → `1.0.0`)               |
| `docs`, `test`, `ci`, `chore`, `style`, `build` | aucune : publiés avec la version suivante |

Après chaque merge sur `main`, le job `release` de `docker.yml` pose le tag `vX.Y.Z` et publie la release GitHub avec
ses notes (`scripts/release.js`), puis l'image Docker est publiée avec ce tag. `npm run release:plan` montre les tags à
venir. Ne jamais poser de tag à la main. La version de `package.json` ne sert plus à la publication.
`CHANGELOG.md` est figé : l'historique vit dans les [Releases](https://github.com/bobywan/mediaforge/releases).
