#!/usr/bin/env bash
# =============================================================================
#  Installation automatique du serveur ClaudeSync
#  Pour Ubuntu 22.04/24.04 ou Debian 12 (Oracle Cloud, OVH, tout VPS).
#
#  Usage (depuis le dossier claudesync/) :
#     sudo bash server/deploy/install.sh claudesync-anthony.duckdns.org
#
#  Le script : installe Docker, ouvre les ports 80/443 du pare-feu de la machine,
#  génère la configuration (secret aléatoire), lance le serveur avec HTTPS
#  automatique, puis propose de créer les comptes.
#  Il peut être relancé sans risque (mise à jour du serveur).
# =============================================================================
set -euo pipefail

DOMAIN="${1:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPLOY="$ROOT/server/deploy"

green() { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }
red() { printf '\033[31m%s\033[0m\n' "$*" >&2; }
step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

[[ $EUID -eq 0 ]] || { red "Lancez ce script avec sudo."; exit 1; }
if [[ -z "$DOMAIN" ]]; then
  red "Indiquez le nom de domaine du serveur, par exemple :"
  red "  sudo bash server/deploy/install.sh claudesync-anthony.duckdns.org"
  exit 1
fi
if ! [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; then
  red "Nom de domaine invalide : $DOMAIN"; exit 1
fi

# -----------------------------------------------------------------------------
step "1/6  Vérification du nom de domaine"
PUBLIC_IP="$(curl -4 -fsS --max-time 10 https://api.ipify.org || true)"
DNS_IP="$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}' || true)"
echo "IP publique de cette machine : ${PUBLIC_IP:-inconnue}"
echo "IP associée à $DOMAIN       : ${DNS_IP:-introuvable}"
if [[ -n "$PUBLIC_IP" && "$PUBLIC_IP" != "$DNS_IP" ]]; then
  yellow "Attention : $DOMAIN ne pointe pas (encore) vers cette machine."
  yellow "Le certificat HTTPS ne pourra pas être obtenu tant que ce n'est pas corrigé."
  read -r -p "Continuer quand même ? [o/N] " ans
  [[ "${ans,,}" == "o" ]] || exit 1
fi

# -----------------------------------------------------------------------------
step "2/6  Installation de Docker"
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  green "Docker est déjà installé."
else
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null

# -----------------------------------------------------------------------------
step "3/6  Ouverture des ports 80 et 443 sur cette machine"
# Les images Ubuntu d'Oracle Cloud bloquent tout par défaut avec iptables.
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null && ufw allow 443/tcp >/dev/null && green "Règles ufw ajoutées."
fi
if command -v iptables >/dev/null 2>&1; then
  for port in 80 443; do
    if ! iptables -C INPUT -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null; then
      iptables -I INPUT 1 -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT
    fi
  done
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save >/dev/null 2>&1 && green "Règles iptables enregistrées."
  else
    DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent >/dev/null 2>&1 || true
    netfilter-persistent save >/dev/null 2>&1 || yellow "Pensez à rendre les règles iptables permanentes."
  fi
fi
yellow "Sur Oracle Cloud, ouvrez AUSSI les ports 80 et 443 dans la « Security List » du réseau (voir docs/ORACLE-CLOUD.md)."

# -----------------------------------------------------------------------------
step "4/6  Configuration"
if [[ ! -f "$ROOT/server/.env" ]]; then
  SECRET="$(head -c 48 /dev/urandom | base64 | tr -d '\n/+=' | head -c 64)"
  sed "s|^JWT_SECRET=.*|JWT_SECRET=$SECRET|" "$ROOT/server/.env.example" > "$ROOT/server/.env"
  chmod 600 "$ROOT/server/.env"
  green "server/.env créé avec un secret aléatoire."
else
  green "server/.env existe déjà : conservé."
fi
printf 'DOMAIN=%s\n' "$DOMAIN" > "$DEPLOY/.env"

# -----------------------------------------------------------------------------
step "5/6  Démarrage du serveur (HTTPS automatique)"
cd "$DEPLOY"
docker compose up -d --build
echo -n "Attente du certificat HTTPS"
ok=0
for _ in $(seq 1 40); do
  if curl -fsS --max-time 5 "https://$DOMAIN/health" >/dev/null 2>&1; then ok=1; break; fi
  echo -n "."; sleep 3
done
echo
if [[ $ok -eq 1 ]]; then
  green "Serveur en ligne : https://$DOMAIN"
else
  yellow "Le serveur ne répond pas encore en HTTPS. Vérifiez le DNS et les ports, puis :"
  yellow "  cd $DEPLOY && docker compose logs caddy"
fi

# -----------------------------------------------------------------------------
step "6/6  Comptes utilisateurs"
docker compose exec -T server npm run --silent user -- list || true
while true; do
  read -r -p "Créer un compte maintenant ? [o/N] " ans
  [[ "${ans,,}" == "o" ]] || break
  read -r -p "  Identifiant (ex. anthony) : " login
  read -r -p "  Nom affiché (ex. Anthony) : " name
  docker compose exec server npm run --silent user -- add "$login" "$name" || true
done

green "
Installation terminée.
Dans l'application ClaudeSync, adresse du serveur : $DOMAIN

Commandes utiles (dans $DEPLOY) :
  docker compose logs -f server          # journaux en direct
  docker compose exec server npm run user -- list
  sudo bash $ROOT/server/deploy/install.sh $DOMAIN   # mise à jour après un git pull
"
