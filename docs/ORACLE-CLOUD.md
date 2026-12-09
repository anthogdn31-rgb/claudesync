# Héberger le serveur gratuitement sur Oracle Cloud

Durée : environ 30 minutes. Coût : 0 € (offre « Always Free »).

## 1. Créer le compte

1. Allez sur <https://www.oracle.com/fr/cloud/free/> → **Commencer gratuitement**.
2. Choisissez la **Home Region** **France Central (Paris)** ou **France South (Marseille)**. Elle ne pourra plus être changée.
3. Une carte bancaire est demandée pour vérification. Ne passez **pas** le compte en « Pay As You Go » : en restant sur le compte gratuit, aucun frais n'est possible.

## 2. Créer la machine virtuelle

Console Oracle → **Compute → Instances → Create instance**.

| Réglage | Valeur |
|---|---|
| Name | `claudesync` |
| Image | **Canonical Ubuntu 24.04** |
| Shape | **VM.Standard.E2.1.Micro** (AMD, toujours disponible) ou **VM.Standard.A1.Flex** (ARM, 1 OCPU / 6 Go suffisent) ; les deux portent la mention *Always Free-eligible* |
| Networking | laisser « Create new virtual cloud network » et **cocher « Assign a public IPv4 address »** |
| SSH keys | **Generate a key pair for me** → téléchargez la **clé privée** (fichier `.key`) et gardez-la précieusement |

Cliquez sur **Create**. Au bout d'une minute, notez l'**adresse IP publique** de l'instance.

> Si vous obtenez « Out of host capacity » avec A1, choisissez la shape E2.1.Micro.

## 3. Ouvrir les ports 80 et 443 côté Oracle

Page de l'instance → lien du **Subnet** → **Security Lists** → *Default Security List* → **Add Ingress Rules** :

| Source CIDR | IP Protocol | Destination Port Range |
|---|---|---|
| `0.0.0.0/0` | TCP | `80` |
| `0.0.0.0/0` | TCP | `443` |

(Le pare-feu interne de la machine est ouvert automatiquement par le script d'installation.)

## 4. Obtenir un nom gratuit avec DuckDNS

1. Allez sur <https://www.duckdns.org>, connectez-vous (Google, GitHub…).
2. Créez un sous-domaine, par exemple `claudesync-anthony`.
3. Dans le champ **current ip**, mettez l'**IP publique** d'Oracle → **update ip**.

Votre adresse sera `claudesync-anthony.duckdns.org`.

## 5. Se connecter à la machine

Depuis Windows (PowerShell) ou Linux, dans le dossier où est la clé :

```bash
ssh -i ssh-key-claudesync.key ubuntu@IP_PUBLIQUE
```

(Sous Linux, faites d'abord `chmod 600 ssh-key-claudesync.key`.)

## 6. Installer ClaudeSync

```bash
sudo apt update && sudo apt install -y git
git clone https://github.com/VOTRE_COMPTE/claudesync.git
cd claudesync
sudo bash server/deploy/install.sh claudesync-anthony.duckdns.org
```

Sans dépôt GitHub, envoyez le dossier depuis votre PC : `scp -i ssh-key-claudesync.key -r claudesync ubuntu@IP_PUBLIQUE:~`.

Le script installe tout, obtient le certificat HTTPS et vous propose de créer les comptes (mot de passe de 10 caractères minimum).

## 7. Dans l'application

Adresse du serveur : `claudesync-anthony.duckdns.org` → bouton **Tester** → identifiant et mot de passe → **Se connecter**.

## Entretien

| Besoin | Commande (dans `claudesync/server/deploy`) |
|---|---|
| Voir les journaux | `docker compose logs -f server` |
| Lister les comptes | `docker compose exec server npm run user -- list` |
| Changer un mot de passe | `docker compose exec server npm run user -- passwd anthony` |
| Mettre à jour le serveur | `cd ~/claudesync && git pull && sudo bash server/deploy/install.sh claudesync-anthony.duckdns.org` |
| Sauvegarder la base | `docker compose exec server npm run user -- backup /data/sauvegarde.db` puis `docker compose cp server:/data/sauvegarde.db ~/` |

### Instance récupérée par Oracle

Oracle peut récupérer une instance gratuite jugée inactive (processeur presque inutilisé pendant plusieurs jours). Vous recevez un e-mail avant. Si cela arrive : refaites les étapes 2 à 6 (l'IP change : mettez-la à jour sur DuckDNS). Seuls les comptes sont à recréer.
