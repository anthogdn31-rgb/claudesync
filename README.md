# ClaudeSync 1.4

Application de bureau **Windows 10/11 et Linux** qui coordonne en temps réel qui utilise Claude, pour que plusieurs personnes ne s'en servent jamais en même temps.

- Un seul utilisateur à la fois : quand l'un prend la main, les autres sont verrouillés dans l'application.
- **File d'attente** : les demandes sont servies dans l'ordre, et Claude est réservé au suivant quand il est libéré.
- Synchronisation instantanée entre Windows et Linux, même sur des réseaux différents, **sans ouvrir de port** chez les utilisateurs.
- Notifications système, barre système, démarrage automatique, libération automatique en cas de coupure, mises à jour automatiques.
- **Logo coloré dans la barre des tâches**, personnel à chaque utilisateur : 🟢 libre ou c'est vous qui l'utilisez, 🔴 un autre l'utilise, 🔵 une demande d'accès vous concerne (envoyée ou reçue), ⚪ hors ligne.
- **Compteur d'utilisation** : temps passé sur Claude et nombre de sessions par membre, en direct, par jour, semaine, mois ou depuis le début.
- Interface de bureau moderne : barre de titre intégrée, navigation latérale, liste des membres en direct, anneau de session animé, historique avec statistiques (la barre de titre du système reste disponible dans les paramètres).

> **À lire avant d'utiliser ClaudeSync.** Les conditions d'utilisation grand public d'Anthropic interdisent de partager les identifiants d'un compte Claude ou de mettre son compte à disposition de quelqu'un d'autre. ClaudeSync ne touche jamais à Claude (aucun mot de passe, cookie, jeton ou fichier de Claude n'est lu ou modifié). L'application coordonne seulement l'accès et ouvre `claude.ai` dans le navigateur. Elle convient par exemple à des personnes qui ont **chacune leur compte** et qui partagent un poste, une ressource ou un créneau. Pour partager légalement une offre entre plusieurs personnes, regardez l'offre Claude Team.

**Démarrage rapide :** serveur gratuit sur Oracle Cloud → [docs/ORACLE-CLOUD.md](docs/ORACLE-CLOUD.md) · installateurs → onglet *Actions* (ou *Releases*) du dépôt GitHub.

---

## 1. Choix techniques

| Élément | Technologie | Pourquoi |
|---|---|---|
| Application de bureau | **Electron 45** (JavaScript) | Une seule base de code pour Windows et Linux. Barre système, notifications natives et trousseau sécurisé sont intégrés. `electron-builder` produit `.exe`, `.msi`, `.AppImage`, `.deb` et `.rpm`. |
| Temps réel | **Socket.IO** sur WebSocket sécurisé (`wss://`) | Les clients ouvrent eux-mêmes une connexion *sortante* : aucun port à ouvrir chez vous. Reconnexion automatique et battement de cœur intégrés. |
| Serveur central | **Node.js** + Express | Même langage que le client. Le protocole est partagé (`shared/protocol.js`). |
| Stockage | **SQLite** (`node:sqlite`, intégré à Node.js) | Aucune base à installer. Verrou, historique et journal d'audit survivent aux redémarrages. |
| Authentification | **scrypt** + jetons **JWT** révocables | Un compte par utilisateur. Le jeton est stocké **chiffré** sur le poste (DPAPI sous Windows, libsecret/KWallet sous Linux). |
| HTTPS | **Caddy** | Certificat Let's Encrypt obtenu et renouvelé automatiquement. |
| Mises à jour | **electron-updater** + Releases GitHub | Téléchargement en arrière-plan, installation au redémarrage. |

Pourquoi pas Tauri ? Tauri produit des binaires plus légers, mais il demande du Rust, et ses fonctions de barre système et de démarrage automatique sous Linux reposent sur des greffons moins matures. Electron est plus simple à maintenir et se comporte de façon plus homogène sur les distributions visées.

## 2. Architecture

```
 ┌──────────────────────┐                         ┌──────────────────────┐
 │  Poste Windows        │                         │  Poste Linux          │
 │  ClaudeSync (Electron)│                         │  ClaudeSync (Electron)│
 │  ┌─────────────────┐  │                         │  ┌─────────────────┐  │
 │  │ Interface (HTML)│  │                         │  │ Interface (HTML)│  │
 │  └───────▲─────────┘  │                         │  └───────▲─────────┘  │
 │      IPC │ (preload)  │                         │      IPC │ (preload)  │
 │  ┌───────┴─────────┐  │                         │  ┌───────┴─────────┐  │
 │  │ Processus princ.│  │                         │  │ Processus princ.│  │
 │  │ tray · notifs · │  │                         │  │ tray · notifs · │  │
 │  │ autostart · WS  │  │                         │  │ autostart · WS  │  │
 │  └───────┬─────────┘  │                         │  └───────┬─────────┘  │
 └──────────┼────────────┘                         └──────────┼────────────┘
            │  wss:// sortant (443)                           │  wss:// sortant (443)
            └──────────────────┐            ┌─────────────────┘
                               ▼            ▼
                    ┌──────────────────────────────┐
                    │  Serveur (VPS / Oracle Cloud) │
                    │  Caddy (HTTPS) → Node.js      │
                    │  ├ API REST  /api/...         │
                    │  ├ Socket.IO (temps réel)     │
                    │  ├ SessionManager (verrou,    │
                    │  │  file, réservations)       │
                    │  └ SQLite (comptes, verrou,   │
                    │     historique, audit)        │
                    └──────────────────────────────┘
```

**Le serveur est la seule source de vérité.** Les clients envoient des actions (`session:acquire`, `session:release`, `access:request`…), le serveur les valide puis diffuse l'état complet à tout le monde.

**Protection contre les demandes simultanées.** Node.js traite les événements un par un, et chaque action du `SessionManager` est synchrone (vérification + modification sans interruption). Si deux utilisateurs cliquent « Utiliser Claude » à la même milliseconde, le premier message reçu obtient l'accès et l'autre reçoit l'erreur `BUSY`. Ce cas précis est vérifié par le test d'intégration. Quand le détenteur cède Claude, le transfert est direct : personne ne peut s'intercaler.

**Cycle de vie d'une session**

```
 LIBRE (vert) ──Utiliser──▶ OCCUPÉ (rouge) ──Demander l'accès──▶ OCCUPÉ + FILE (orange)
    ▲                          │                                   │          │
    │              Libérer / coupure > 2 min            Céder (transfert)   Refuser
    │                          │                                   │          │
    │                          ▼                                   ▼          ▼
    └── file vide ◀────── libération ──file non vide──▶ RÉSERVÉ 60 s    le suivant de
                                                        au 1er de la file  la file est présenté
                                                        (expire → suivant)
```

### Arborescence

```
claudesync/
├── shared/protocol.js            # Événements, statuts, codes d'erreur (commun client/serveur)
├── server/
│   ├── src/index.js              # Démarrage du serveur
│   ├── src/app.js                # HTTP + API REST + tâches de fond (réutilisé par les tests)
│   ├── src/socket.js             # Temps réel Socket.IO, anti-spam, revérification du jeton
│   ├── src/sessionManager.js     # Cœur métier : verrou, file, réservations, auto-libération
│   ├── src/db.js                 # Accès SQLite (seul fichier à réécrire pour changer de base)
│   ├── src/auth.js               # scrypt, JWT, anti force brute
│   ├── src/cli.js                # Comptes et sauvegardes
│   ├── test/                     # 15 tests unitaires + test d'intégration réseau
│   ├── Dockerfile
│   └── deploy/                   # install.sh, docker-compose + Caddy, service systemd
├── desktop/
│   ├── src/main/                 # Processus principal Electron
│   │   ├── main.js               # Fenêtre, IPC, actions, cycle de vie
│   │   ├── connection.js         # Client Socket.IO, reconnexion
│   │   ├── url.js                # Validation des adresses (HTTPS obligatoire sur Internet)
│   │   ├── view.js               # Règles de verrouillage (communes à l'UI et au tray)
│   │   ├── tray.js               # Barre système (icône colorée + menu)
│   │   ├── autostart.js          # Démarrage auto Windows (registre) / Linux (XDG)
│   │   ├── store.js              # Paramètres + jeton chiffré
│   │   ├── updater.js            # Mises à jour automatiques
│   │   ├── logger.js             # Journaux de diagnostic (rotation)
│   │   └── smoke.js              # Auto-test de l'application compilée (CI)
│   ├── src/preload/preload.js    # Pont sécurisé vers l'interface
│   ├── src/renderer/             # Interface (HTML/CSS/JS)
│   ├── test/                     # Tests de la logique client
│   └── build/                    # Icônes d'installation
├── docs/ORACLE-CLOUD.md          # Guide d'hébergement gratuit
└── .github/workflows/build.yml   # Tests + compilation + auto-test Windows/Linux + Releases
```

## 3. Installer le serveur

Il faut une machine joignable depuis Internet, avec un nom qui pointe vers son IP. Seul le serveur ouvre les ports 80 et 443 : les postes clients n'ouvrent rien.

### Option recommandée : Oracle Cloud gratuit

Suivez **[docs/ORACLE-CLOUD.md](docs/ORACLE-CLOUD.md)** : compte gratuit, machine virtuelle, nom gratuit DuckDNS, puis une seule commande.

### Sur n'importe quel VPS Ubuntu/Debian

```bash
git clone <votre-dépôt> claudesync && cd claudesync
sudo bash server/deploy/install.sh mon-serveur.duckdns.org
```

Le script installe Docker, ouvre le pare-feu, génère un secret aléatoire, démarre le serveur avec HTTPS, vérifie qu'il répond, puis propose de créer les comptes. Relancez-le après un `git pull` pour mettre à jour le serveur.

### Sans Docker (Node.js ≥ 22.13)

```bash
cd claudesync/server
npm install --omit=dev
cp .env.example .env && nano .env          # JWT_SECRET obligatoire (32 caractères minimum)
npm run user -- add anthony "Anthony"
npm start                                   # ou deploy/claudesync.service (systemd)
```

Placez ensuite un reverse proxy HTTPS devant le port 3000. Sans HTTPS, l'application refuse de se connecter (sauf adresse locale).

### Gestion des comptes et sauvegardes

Avec Docker, précédez chaque commande de `docker compose exec server` (dans `server/deploy/`).

```bash
npm run user -- list
npm run user -- add lucas "Lucas"
npm run user -- passwd anthony     # change le mot de passe et coupe immédiatement ses connexions
npm run user -- delete lucas
npm run user -- backup             # copie cohérente de la base, même serveur allumé
```

### Réglages (`server/.env`)

| Variable | Défaut | Rôle |
|---|---|---|
| `DISCONNECT_GRACE_SECONDS` | 120 | Libération automatique si le détenteur est déconnecté depuis plus longtemps (et perte de place dans la file) |
| `RESERVATION_SECONDS` | 60 | Réservation pour le premier de la file quand Claude est libéré |
| `MAX_SESSION_MINUTES` | 0 | Durée maximale d'une session (0 = illimitée) |
| `RETENTION_DAYS` | 365 | Conservation de l'historique (et donc du compteur d'utilisation) et du journal d'audit |
| `ACTIONS_PER_10S` | 15 | Limite anti-spam par connexion |
| `TOKEN_TTL` | 30d | Durée de validité de la connexion sur un poste |

## 4. Application de bureau

### Développement

Prérequis : Node.js 22 ou plus récent.

```bash
cd claudesync/desktop
npm install
npm start          # Electron se télécharge au premier lancement
npm test           # tests de la logique client
npm run smoke      # auto-test de l'application sur votre machine
```

Pour tester en local, lancez le serveur avec `npm run dev` dans `server/`, puis utilisez `http://localhost:3000` comme adresse.

### Compiler les installateurs

**Le plus simple : GitHub.** Poussez le projet sur un dépôt GitHub. À chaque envoi, le workflow :
1. lance les tests du serveur (unitaires + intégration réseau) et du client ;
2. compile les 5 formats sur une machine Windows et une machine Linux ;
3. **démarre l'application compilée sur chacune**, la connecte à un vrai serveur de test et vérifie : interface, pont sécurisé, barre système, notifications, démarrage automatique, trousseau, connexion, prise et libération de Claude. Le résultat s'affiche dans le résumé de l'exécution ;
4. met les installateurs à disposition dans *Actions → Artifacts*.

Pour publier une version : `git tag v1.4.0 && git push --tags`. Une *Release* est créée, et les applications déjà installées se mettent à jour automatiquement.

**En local :**

| Cible | Commande | À lancer sur | Fichiers produits dans `desktop/dist/` |
|---|---|---|---|
| Windows | `npm run dist:win` | Windows 10/11 | `ClaudeSync-Setup-1.4.0.exe`, `ClaudeSync-1.4.0-x64.msi` |
| Linux | `npm run dist:linux` | Linux (Ubuntu conseillé, `sudo apt install rpm`) | `.AppImage`, `.deb`, `.rpm` |

Pour que des versions compilées en local se mettent à jour, remplacez `VOTRE_COMPTE_GITHUB` dans `desktop/package.json` (`build.publish.owner`) par votre compte GitHub. La CI le fait automatiquement.

### Installation selon le système

| Système | Fichier | Commande |
|---|---|---|
| Windows 10/11 | `.exe` (recommandé) ou `.msi` | Double-clic. Comme l'exécutable n'est pas signé, SmartScreen peut afficher « Informations complémentaires → Exécuter quand même ». |
| Ubuntu / Debian | `.deb` | `sudo apt install ./ClaudeSync-*.deb` |
| Fedora | `.rpm` | `sudo dnf install ./ClaudeSync-*.rpm` |
| Arch Linux (et toutes distributions) | `.AppImage` | `chmod +x ClaudeSync-*.AppImage && ./ClaudeSync-*.AppImage` |

### Mises à jour automatiques

| Format | Comportement |
|---|---|
| `.exe` (Windows), `.AppImage` (Linux) | Téléchargement en arrière-plan, installation au redémarrage ou via le bouton « Redémarrer et installer » |
| `.msi`, `.deb`, `.rpm` | L'application signale la nouvelle version, à installer avec le nouveau paquet |

## 5. Fonctionnalités et compatibilité

| Fonction | Windows 10/11 | Linux | Implémentation |
|---|---|---|---|
| Verrouillage dans l'application | ✅ | ✅ | `view.js` : boutons et « Ouvrir claude.ai » désactivés pour les non-détenteurs, y compris dans le menu de la barre système |
| File d'attente et réservation | ✅ | ✅ | côté serveur (`sessionManager.js`) |
| Notifications | ✅ | ✅ (libnotify / D-Bus) | `Notification` d'Electron |
| Barre système | ✅ | ✅ KDE, XFCE, Cinnamon, MATE, Ubuntu · ⚠️ GNOME « pur » (Fedora, Arch) : extension *AppIndicator* requise | `tray.js` |
| Démarrage automatique | ✅ (registre `Run`) | ✅ (`~/.config/autostart`) | `autostart.js` |
| Mémorisation sécurisée de la connexion | ✅ DPAPI | ✅ libsecret/KWallet (sinon reconnexion à chaque lancement) | `store.js` |
| Libération auto. après coupure | ✅ | ✅ | côté serveur (`tick()`) |
| Mises à jour automatiques | ✅ `.exe` | ✅ `.AppImage` | `updater.js` |
| Logo coloré dans la barre des tâches | ✅ (icône + pastille) | ✅ KDE, XFCE, Cinnamon, MATE · ⚠️ GNOME : seule l'icône de la barre système change | `view.js` (`computeTone`) + `main.js` |
| Barre de titre intégrée (ou celle du système) | ✅ | ✅ | `main.js` + `index.html` |
| Journaux de diagnostic | ✅ `%APPDATA%\ClaudeSync\logs` | ✅ `~/.config/ClaudeSync/logs` | `logger.js` |

Toutes ces fonctions sont vérifiées automatiquement par l'auto-test de la CI sur Windows et Linux (9 contrôles, plus le parcours connexion → prise → libération), sauf les notifications et le trousseau sous Linux : la machine de CI n'a pas de bureau, ces deux contrôles y sont donc seulement informatifs.

### Notes Linux

- **GNOME sans extension** (Fedora, Arch avec GNOME) : installez *AppIndicator and KStatusNotifierItem Support* (`gnome-shell-extension-appindicator`), sinon l'icône de la barre système n'apparaît pas.
- **AppImage sur Ubuntu 24.04 et plus** : si l'application ne démarre pas à cause du *sandbox* (restriction AppArmor), utilisez le `.deb`, qui configure ce qu'il faut. En dernier recours, lancez l'AppImage avec `--no-sandbox`.
- Pour l'AppImage, le démarrage automatique pointe vers l'emplacement du fichier au moment où vous l'activez. Si vous déplacez le fichier, désactivez puis réactivez l'option.

## 6. Sécurité

- Tout passe en HTTPS/WSS. Le client **refuse le HTTP non chiffré** sauf pour une adresse locale (tests).
- Mots de passe hachés avec scrypt. Hash factice pour les comptes inexistants (pas de fuite d'information par le temps de réponse).
- Anti force brute : 10 essais par 15 minutes, par IP et par identifiant. Anti-spam : 15 actions par 10 s et par connexion.
- Changer un mot de passe ou supprimer un compte coupe **immédiatement** l'accès : le jeton est revérifié à chaque action.
- Journal d'audit (connexions, échecs, prises, cessions…) consultable dans l'application, purgé automatiquement après 365 jours (réglable).
- Sous Linux sans trousseau sécurisé, le jeton n'est pas mémorisé (pas de chiffrement factice).
- Electron : `contextIsolation`, `sandbox`, pas de `nodeIntegration`, CSP stricte, permissions refusées, navigation, `webview` et nouvelles fenêtres bloquées, origine des appels IPC vérifiée. Aucun `innerHTML` avec des données du serveur.
- **Aucune interaction avec Claude** : pas d'injection, pas de lecture de cookies ou de fichiers, pas de contournement. L'application ouvre simplement `https://claude.ai` dans le navigateur par défaut.

## 7. Faire évoluer le projet

Pour ajouter une action (par exemple « prolonger ma session ») :

1. Ajoutez l'événement dans `shared/protocol.js`. Si l'état diffusé change de forme, incrémentez `PROTOCOL_VERSION` : les anciens clients recevront un message clair les invitant à se mettre à jour.
2. Ajoutez la méthode dans `server/src/sessionManager.js`, avec un test dans `server/test/`.
3. Branchez-la dans `server/src/socket.js` (une ligne `handle(...)`).
4. Côté client, ajoutez le cas dans `runAction()` (`desktop/src/main/main.js`), la règle dans `view.js` (avec un test), puis le bouton dans l'interface.

Pistes :
- **Plusieurs ressources** (d'autres outils à partager) : un `SessionManager` par ressource, une room Socket.IO par ressource.
- **Statistiques avancées** : les tables `sessions` et `events` contiennent tout (`/api/history`, `/api/events`, `/api/stats`).

### À propos du compteur d'utilisation

Il mesure le **temps** pendant lequel chaque membre a détenu l'accès, et le nombre de sessions. Il ne compte pas les **tokens** : claude.ai ne communique pas cette information (la page Paramètres > Utilisation de Claude n'affiche qu'un pourcentage de limite), et ClaudeSync ne lit aucune donnée de Claude.
- **Signature de code** (supprime l'alerte SmartScreen) : certificat Authenticode à configurer dans `build.win`.

## 8. Tests

| Suite | Commande | Contenu |
|---|---|---|
| Serveur, unitaires | `cd server && npm test` | 15 scénarios (dont le calcul du compteur d'utilisation) : verrou, file, transfert, refus, réservations, expiration, auto-libération, membres hors ligne, durée max, redémarrage, audit, purge, suppression de compte, compteur |
| Serveur, intégration | (même commande, après `npm install`) | Vrai serveur + 2 clients réseau : authentification, version incompatible, clics simultanés, demande et cession, auto-libération, anti-spam, API |
| Client | `cd desktop && npm test` | Validation des adresses, règles de verrouillage, file, réservation, couleur du logo |
| Application réelle | CI GitHub (ou `npm run smoke`) | Application compilée lancée sur Windows et Linux et connectée à un serveur |
