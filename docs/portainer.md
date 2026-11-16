# Déploiement sur Portainer

Le dépôt GitHub est privé : Portainer a besoin d'un jeton d'accès pour le cloner.

## 1. Jeton GitHub (lecture seule)
GitHub → Settings → Developer settings → Fine-grained tokens → nouveau jeton limité au dépôt `bobywan/mediaforge`, permission **Contents: Read-only**.

## 2. Créer la stack
Portainer → Stacks → Add stack → **Repository**
- Repository URL : `https://github.com/bobywan/mediaforge`
- Reference : `refs/heads/main`
- Compose path : `docker-compose.yml`
- Authentication : activer, utilisateur `bobywan`, mot de passe = le jeton
- (optionnel) GitOps updates : mise à jour automatique ou par webhook

## 3. Variables d'environnement de la stack
| Variable | Valeur |
|---|---|
| `MEDIA_PATH` | chemin NAS de la bibliothèque, ex. `/volume1/media` |
| `DATA_PATH` | chemin NAS du cache SQLite, ex. `/volume1/docker/mediaforge` (défaut `./data`) |
| `PORT` | port exposé, ex. `3000` |
| `TMDB_API_KEY` ou `TMDB_READ_TOKEN` | clé TMDb |
| `TMDB_LANGUAGE` | ex. `fr-FR` |
| `OMDB_API_KEY` | optionnel |
| `OMDB_DAILY_LIMIT` | requêtes OMDb réelles par jour UTC (défaut `1000`) ; au-delà, OMDb est en pause jusqu'à minuit UTC |
| `ANIDB_CLIENT` / `ANIDB_CLIENT_VERSION` | optionnel : active AniDB (dump des titres, 1 téléchargement par 24 h dans `/data`) ; ex. `mediaforgeboby` / `1` |
| `SCAN_INTERVAL_MINUTES` | scan automatique de la bibliothèque, en minutes (défaut `0` = désactivé) |
| `SCAN_BATCH` | fichiers vérifiés par scan (défaut `200`) |

## 4. Deploy the stack
L'image est construite sur le NAS (premier build : quelques minutes). Vérification : `http://IP_DU_NAS:3000/api/health` renvoie `{"status":"ok"}`.

## Remarques
- Droits sur la bibliothèque : si besoin, décommenter `user: "UID:GID"` dans `docker-compose.yml`.
- Pas d'authentification dans l'application : ne pas l'exposer sur Internet (réseau local ou VPN uniquement).
- Mise à jour : « Pull and redeploy » dans la stack.
