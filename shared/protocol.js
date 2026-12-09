'use strict';
/**
 * Protocole commun client <-> serveur.
 * Ce fichier est la seule source de vérité pour les noms d'événements,
 * les statuts et les codes d'erreur. Il est utilisé tel quel par le serveur
 * et copié dans desktop/src/shared/ avant chaque lancement/compilation du client.
 *
 * Pour ajouter une fonctionnalité : ajouter l'événement ici, le gérer dans
 * server/src/socket.js, puis l'exposer dans desktop/src/main/main.js (runAction).
 *
 * Toute modification incompatible de l'état diffusé doit incrémenter PROTOCOL_VERSION :
 * le serveur refuse alors les anciens clients avec un message clair.
 */

const PROTOCOL_VERSION = 2;

const Events = Object.freeze({
  // client -> serveur (avec accusé de réception)
  ACQUIRE: 'session:acquire',
  RELEASE: 'session:release',
  REQUEST_ACCESS: 'access:request', // rejoindre la file d'attente
  CANCEL_REQUEST: 'access:cancel', // quitter la file (ou renoncer à sa réservation)
  RESPOND_REQUEST: 'access:respond', // { accept: boolean } — réponse du détenteur au 1er de la file

  // serveur -> client
  STATE: 'state', // instantané complet de l'état
  NOTICE: 'notice', // notification ciblée { type, title, body }
});

/** Disponibilité globale de Claude (couleur de l'indicateur). */
const Availability = Object.freeze({
  FREE: 'free', // vert
  BUSY: 'busy', // rouge
  PENDING: 'pending', // orange : file d'attente non vide ou réservation en cours
});

/** Statut individuel d'un utilisateur. */
const UserStatus = Object.freeze({
  USING: 'using',
  WAITING: 'waiting', // dans la file ou bénéficiaire d'une réservation
  ONLINE: 'online',
  OFFLINE: 'offline',
});

const ReleaseReason = Object.freeze({
  MANUAL: 'manual',
  TRANSFER: 'transfer',
  DISCONNECT: 'disconnect',
  MAX_DURATION: 'max_duration',
});

const NoticeType = Object.freeze({
  AVAILABLE: 'available',
  ACCESS_REQUESTED: 'access_requested',
  REQUEST_ACCEPTED: 'request_accepted',
  REQUEST_DECLINED: 'request_declined',
  REQUEST_EXPIRED: 'request_expired',
  RESERVED: 'reserved',
  AUTO_RELEASED: 'auto_released',
  QUEUE_POSITION: 'queue_position',
});

const ErrorCode = Object.freeze({
  BUSY: 'BUSY',
  RESERVED: 'RESERVED',
  NOT_HOLDER: 'NOT_HOLDER',
  ALREADY_HOLDER: 'ALREADY_HOLDER',
  IS_FREE: 'IS_FREE',
  NO_REQUEST: 'NO_REQUEST',
  RATE_LIMITED: 'RATE_LIMITED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
  INTERNAL: 'INTERNAL',
});

module.exports = {
  PROTOCOL_VERSION,
  Events,
  Availability,
  UserStatus,
  ReleaseReason,
  NoticeType,
  ErrorCode,
};
