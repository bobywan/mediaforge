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
| `MEDIA_PATH` | dossier parent de la bibliothèque côté NAS, ex. `/volume1/Medias`, monté en un seul volume sur `/media` (l'appli voit tout son contenu). Ne pas monter Films, Series et Download séparément : le déplacement entre eux échouerait (« entre deux volumes ») |
| `DATA_PATH` | chemin NAS du cache SQLite, ex. `/volume1/docker/mediaforge` (défaut `./data`) |
| `PORT` | port exposé, ex. `3000` |
| `TMDB_API_KEY` ou `TMDB_READ_TOKEN` | clé TMDb |
| `TMDB_LANGUAGE` | ex. `fr-FR` |
| `OMDB_API_KEY` | optionnel |
| `OMDB_DAILY_LIMIT` | requêtes OMDb réelles par jour UTC (défaut `1000`) ; au-delà, OMDb est en pause jusqu'à minuit UTC |
| `ANIDB_CLIENT` / `ANIDB_CLIENT_VERSION` | optionnel : active AniDB (dump des titres, 1 téléchargement par 24 h dans `/data`) ; ex. `mediaforgeboby` / `1` |
| `SCAN_INTERVAL_MINUTES` | scan automatique de la bibliothèque, en minutes (défaut `60` dans le compose ; `0` = désactivé) |
| `SCAN_MIN_AGE_MINUTES` | fichier modifié depuis moins de N minutes ignoré (téléchargement en cours), défaut `10`, `0` = désactivé |
| `SCAN_BATCH` | fichiers vérifiés par lot (défaut `200`, unité de commit et de reprise) |
| `SCAN_DRAIN` | `true` (défaut) : un scan enchaîne les lots jusqu'à épuisement ; `false` : un lot par scan |
| `RENAME_KEEP_FOLDER` | `true` : le renommage garde le fichier dans son dossier (pas de déplacement Download → Films). Nécessaire avec Docker : chaque dossier est un volume distinct, un déplacement entre eux échoue (« entre deux volumes ») ; défaut `false` |
| `STRIP_OTHER_LANGUAGES` | `true` (défaut) : le retrait de pistes enlève aussi les audio et sous-titres ni en VO (langue originale donnée par TMDb) ni en français ; VO inconnue = aucun retrait par langue ; `false` : seuls VFQ et audiodescription |
| `PUID` / `PGID` | UID et GID du conteneur (défaut `1000` / `1000`). À régler sur le propriétaire de la bibliothèque et de `DATA_PATH` : `id <utilisateur>` en SSH sur le NAS. Sans droit d'écriture, le renommage et le retrait de pistes échouent |

## 4. Deploy the stack
L'image est téléchargée depuis GHCR (`ghcr.io/bobywan/mediaforge:latest`), construite par GitHub Actions à chaque push sur `main` : pas de build sur le NAS. Vérification : `http://IP_DU_NAS:3000/api/health` renvoie `{"status":"ok"}`.

## Remarques
- Droits sur la bibliothèque : renseigner les variables de stack `PUID` et `PGID` (voir tableau ci-dessus), puis « Update the stack ». Le retrait de pistes remplace le fichier : il appartient ensuite à cet utilisateur.
- Le dépôt étant la source du compose, l'onglet Editor de la stack est en lecture seule : modifier le fichier dans le dépôt, puis « Pull and redeploy ».
- Pas d'authentification dans l'application : ne pas l'exposer sur Internet (réseau local ou VPN uniquement).
- Mise à jour : « Pull and redeploy » dans la stack.
