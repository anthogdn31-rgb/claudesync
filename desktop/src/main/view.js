'use strict';
const { Availability } = require('../shared/protocol');

/**
 * Calcule ce que l'utilisateur peut faire à partir de l'état serveur.
 * Utilisé à la fois par la barre système et par l'interface : une seule règle.
 * C'est ici qu'est appliqué le verrouillage côté application.
 */
function computeView(state, meId, connStatus) {
  const connected = connStatus === 'connected';
  if (!state || !meId) {
    return { indicator: 'offline', tone: 'grey', label: 'Non connecté', actions: {}, flags: {} };
  }
  const session = state.session;
  const queue = state.queue || [];
  const reservation = state.reservation;
  const isHolder = !!session && session.holderId === meId;
  const myEntry = queue.find((q) => q.userId === meId) || null;
  const reservedForMe = !!reservation && reservation.userId === meId;
  const reservedForOther = !!reservation && !reservedForMe;
  const head = queue[0] || null;
  const incomingRequest = isHolder && !!head;

  const actions = {
    acquire: connected && !session && !reservedForOther,
    release: connected && isHolder,
    request: connected && !isHolder && !myEntry && !reservedForMe && (!!session || reservedForOther),
    cancel: connected && (!!myEntry || reservedForMe),
    respond: connected && incomingRequest,
    openClaude: isHolder, // verrouillage : seul le détenteur peut ouvrir Claude depuis l'application
  };

  let label;
  if (!connected) label = 'Hors ligne';
  else if (isHolder) label = incomingRequest ? `${head.name} demande l'accès` : 'Vous utilisez Claude';
  else if (reservedForMe) label = 'Claude vous est réservé';
  else if (myEntry && reservedForOther) label = `En attente après ${reservation.name}`;
  else if (myEntry) label = myEntry.position === 1 ? 'Demande envoyée' : `File d'attente : position ${myEntry.position}`;
  else if (reservedForOther) label = `Réservé pour ${reservation.name}`;
  else if (session) label = `Utilisé par ${session.holderName}`;
  else label = 'Claude est disponible';

  return {
    indicator: connected ? state.availability || Availability.FREE : 'offline',
    tone: computeTone({ connected, isHolder, incomingRequest, myEntry, reservedForMe, reservedForOther, session }),
    label,
    actions,
    flags: {
      isHolder,
      myRequest: !!myEntry,
      myPosition: myEntry?.position ?? null,
      reservedForMe,
      reservedForOther,
      incomingRequest,
      queueLength: queue.length,
      locked: (!!session && !isHolder) || reservedForOther,
    },
  };
}

/**
 * Couleur PERSONNELLE de l'icône (barre des tâches et barre système) :
 *  - vert  : Claude est libre, ou c'est moi qui l'utilise (ou il m'est réservé)
 *  - rouge : quelqu'un d'autre l'utilise
 *  - bleu  : une demande d'accès me concerne (je l'ai envoyée, ou je la reçois)
 *  - gris  : pas de connexion au serveur
 */
function computeTone({ connected, isHolder, incomingRequest, myEntry, reservedForMe, reservedForOther, session }) {
  if (!connected) return 'grey';
  if (isHolder) return incomingRequest ? 'blue' : 'green';
  if (myEntry) return 'blue';
  if (reservedForMe) return 'green';
  if (session || reservedForOther) return 'red';
  return 'green';
}

module.exports = { computeView, computeTone };
