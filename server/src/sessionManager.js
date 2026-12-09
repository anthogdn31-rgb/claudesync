'use strict';
const { EventEmitter } = require('node:events');
const {
  Availability,
  UserStatus,
  ReleaseReason,
  NoticeType,
  ErrorCode,
} = require('../../shared/protocol');

class SessionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Cœur métier : verrou d'accès, présence, file d'attente, réservations, libérations automatiques.
 *
 * Protection contre les accès simultanés : Node.js exécute chaque événement
 * entièrement avant de passer au suivant, et toutes les méthodes ci-dessous sont
 * synchrones (aucun `await` entre la vérification et la modification).
 * Deux clics « Utiliser Claude » arrivant au même instant sont donc traités l'un
 * après l'autre : le premier obtient le verrou, le second reçoit l'erreur BUSY.
 *
 * Modèle :
 *  - lock        : { holderId, startedAt, sessionId } | null   (persisté en base)
 *  - queue       : [{ userId, joinedAt }]  — ordre d'arrivée, le 1er est présenté au détenteur
 *  - reservation : { userId, expiresAt } | null  — Claude libéré et gardé pour le 1er de la file
 *
 * Événements émis :
 *  - 'change'  () : l'état a changé, il faut diffuser snapshot()
 *  - 'notice'  (userId, notice) : notification ciblée pour un utilisateur
 */
class SessionManager extends EventEmitter {
  constructor({
    store,
    clock = Date.now,
    disconnectGraceMs = 120_000,
    reservationMs = 60_000,
    maxSessionMs = 0,
  }) {
    super();
    this.store = store;
    this.clock = clock;
    this.opts = { disconnectGraceMs, reservationMs, maxSessionMs };
    this.users = new Map();
    this.presence = new Map();
    this.queue = [];
    this.reservation = null;
    this.version = 0;
    this._notices = [];

    this.reloadUsers();

    // Restauration après redémarrage du serveur : le détenteur est considéré
    // hors ligne depuis le démarrage, le délai de grâce s'applique donc normalement.
    this.lock = store.getLock();
    if (this.lock && !this.users.has(this.lock.holderId)) {
      store.closeSession(this.lock.sessionId, this.clock(), ReleaseReason.MANUAL);
      this.lock = null;
    }
  }

  // ------------------------------------------------------------------ utilisateurs
  reloadUsers() {
    const now = this.clock();
    this.users.clear();
    for (const u of this.store.listUsers()) {
      this.users.set(u.id, { id: u.id, username: u.username, displayName: u.displayName });
      if (!this.presence.has(u.id)) {
        this.presence.set(u.id, { sockets: new Set(), offlineSince: now, lastSeen: null });
      }
    }
    // Nettoie les références à des comptes supprimés
    this.queue = this.queue.filter((q) => this.users.has(q.userId));
    if (this.reservation && !this.users.has(this.reservation.userId)) this.reservation = null;
  }

  _name(id) {
    return this.users.get(id)?.displayName ?? 'Inconnu';
  }

  _presence(id) {
    let p = this.presence.get(id);
    if (!p) {
      p = { sockets: new Set(), offlineSince: this.clock(), lastSeen: null };
      this.presence.set(id, p);
    }
    return p;
  }

  isOnline(id) {
    return this._presence(id).sockets.size > 0;
  }

  _queueIndex(userId) {
    return this.queue.findIndex((q) => q.userId === userId);
  }

  _log(userId, type, detail = null) {
    try {
      this.store.logEvent(this.clock(), userId, type, detail);
    } catch {
      /* le journal ne doit jamais bloquer une action */
    }
  }

  // ------------------------------------------------------------------ présence
  connect(userId, socketId) {
    if (!this.users.has(userId)) this.reloadUsers(); // utilisateur ajouté via la CLI
    const p = this._presence(userId);
    p.sockets.add(socketId);
    p.offlineSince = null;
    p.lastSeen = this.clock();
    this._commit();
  }

  disconnect(userId, socketId) {
    const p = this._presence(userId);
    p.sockets.delete(socketId);
    p.lastSeen = this.clock();
    if (p.sockets.size === 0) p.offlineSince = this.clock();
    this._commit();
  }

  // ------------------------------------------------------------------ actions
  acquire(userId) {
    if (this.lock) {
      if (this.lock.holderId === userId) return; // déjà détenteur : idempotent
      throw new SessionError(ErrorCode.BUSY, `Claude est déjà utilisé par ${this._name(this.lock.holderId)}.`);
    }
    if (this.reservation && this.reservation.userId !== userId) {
      throw new SessionError(
        ErrorCode.RESERVED,
        `Claude est réservé quelques instants pour ${this._name(this.reservation.userId)}.`
      );
    }
    this.reservation = null;
    const idx = this._queueIndex(userId);
    if (idx !== -1) this.queue.splice(idx, 1);
    this._open(userId);
    this._log(userId, 'acquire');
    this._commit();
  }

  release(userId) {
    if (!this.lock || this.lock.holderId !== userId) {
      throw new SessionError(ErrorCode.NOT_HOLDER, "Vous n'avez pas de session active.");
    }
    this._close(ReleaseReason.MANUAL);
    this._commit();
  }

  /** Rejoint la file d'attente. */
  requestAccess(userId) {
    if (this.lock?.holderId === userId) {
      throw new SessionError(ErrorCode.ALREADY_HOLDER, 'Vous utilisez déjà Claude.');
    }
    if (this.reservation?.userId === userId) {
      throw new SessionError(ErrorCode.IS_FREE, 'Claude vous est réservé : utilisez-le directement.');
    }
    if (!this.lock && !this.reservation) {
      throw new SessionError(ErrorCode.IS_FREE, 'Claude est libre : utilisez-le directement.');
    }
    if (this._queueIndex(userId) !== -1) return; // déjà dans la file : idempotent

    this.queue.push({ userId, joinedAt: this.clock() });
    const position = this.queue.length;
    this._log(userId, 'request', { position });
    if (position === 1 && this.lock) {
      this._notify(this.lock.holderId, NoticeType.ACCESS_REQUESTED, "Demande d'accès", `${this._name(userId)} souhaite utiliser Claude.`);
    }
    if (position > 1) {
      this._notify(userId, NoticeType.QUEUE_POSITION, "File d'attente", `Vous êtes en position ${position}.`);
    }
    this._commit();
  }

  /** Quitte la file d'attente, ou renonce à une réservation. */
  cancelRequest(userId) {
    if (this.reservation?.userId === userId) {
      this.reservation = null;
      this._log(userId, 'cancel', { reserved: true });
      this._advance([userId]);
      this._commit();
      return;
    }
    const idx = this._queueIndex(userId);
    if (idx === -1) throw new SessionError(ErrorCode.NO_REQUEST, 'Aucune demande en cours.');
    this.queue.splice(idx, 1);
    this._log(userId, 'cancel');
    if (idx === 0) this._announceHead();
    this._commit();
  }

  /** Réponse du détenteur à la première personne de la file. */
  respond(userId, accept) {
    if (!this.lock || this.lock.holderId !== userId) {
      throw new SessionError(ErrorCode.NOT_HOLDER, "Vous n'avez pas de session active.");
    }
    const head = this.queue[0];
    if (!head) throw new SessionError(ErrorCode.NO_REQUEST, 'Aucune demande en attente.');
    this.queue.shift();
    if (accept) {
      // Transfert direct et atomique : personne d'autre ne peut s'intercaler.
      this.store.closeSession(this.lock.sessionId, this.clock(), ReleaseReason.TRANSFER);
      this.lock = null;
      this._open(head.userId);
      this._log(userId, 'transfer', { to: head.userId });
      this._notify(head.userId, NoticeType.REQUEST_ACCEPTED, 'Accès accordé', `${this._name(userId)} vous a cédé Claude.`);
    } else {
      this._log(userId, 'decline', { requester: head.userId });
      this._notify(head.userId, NoticeType.REQUEST_DECLINED, 'Demande refusée', `${this._name(userId)} utilise encore Claude.`);
    }
    this._announceHead();
    this._commit();
  }

  /** Appelé périodiquement : libérations automatiques, réservations expirées, membres partis. */
  tick() {
    const now = this.clock();
    let changed = false;

    if (this.lock) {
      const holder = this.lock.holderId;
      const p = this._presence(holder);
      const offlineFor = p.sockets.size === 0 && p.offlineSince != null ? now - p.offlineSince : 0;
      if (offlineFor >= this.opts.disconnectGraceMs) {
        this._notify(holder, NoticeType.AUTO_RELEASED, 'Session libérée', 'Votre session a été libérée après une déconnexion prolongée.');
        this._close(ReleaseReason.DISCONNECT);
        changed = true;
      } else if (this.opts.maxSessionMs > 0 && now - this.lock.startedAt >= this.opts.maxSessionMs) {
        this._notify(holder, NoticeType.AUTO_RELEASED, 'Session libérée', 'La durée maximale de session est atteinte.');
        this._close(ReleaseReason.MAX_DURATION);
        changed = true;
      }
    }

    // Les membres de la file hors ligne trop longtemps perdent leur place.
    const before = this.queue.length;
    const headBefore = this.queue[0]?.userId;
    this.queue = this.queue.filter((q) => {
      const p = this._presence(q.userId);
      const gone = p.sockets.size === 0 && p.offlineSince != null && now - p.offlineSince >= this.opts.disconnectGraceMs;
      if (gone) this._log(q.userId, 'dequeued_offline');
      return !gone;
    });
    if (this.queue.length !== before) {
      changed = true;
      if (this.queue[0]?.userId !== headBefore) this._announceHead();
    }

    if (this.reservation && now >= this.reservation.expiresAt) {
      const expired = this.reservation.userId;
      this.reservation = null;
      this._log(expired, 'reservation_expired');
      this._notify(expired, NoticeType.REQUEST_EXPIRED, 'Réservation expirée', "Claude ne vous est plus réservé.");
      this._advance([expired]);
      changed = true;
    }

    if (changed) this._commit();
  }

  // ------------------------------------------------------------------ interne
  _open(userId) {
    const now = this.clock();
    const sessionId = this.store.openSession(userId, now);
    this.lock = { holderId: userId, startedAt: now, sessionId };
  }

  _close(reason) {
    const prevHolder = this.lock.holderId;
    this.store.closeSession(this.lock.sessionId, this.clock(), reason);
    this._log(prevHolder, 'release', { reason });
    this.lock = null;
    this._advance([prevHolder]);
  }

  /** Claude vient d'être libéré : réservation pour le 1er de la file, sinon annonce « disponible ». */
  _advance(exceptIds) {
    if (this.lock) return;
    const next = this.queue.shift();
    if (next) {
      this.reservation = { userId: next.userId, expiresAt: this.clock() + this.opts.reservationMs };
      const secs = Math.round(this.opts.reservationMs / 1000);
      this._log(next.userId, 'reserved');
      this._notify(next.userId, NoticeType.RESERVED, 'Claude est disponible', `Claude vous est réservé pendant ${secs} secondes.`);
      for (const [i, q] of this.queue.entries()) {
        this._notify(q.userId, NoticeType.QUEUE_POSITION, "File d'attente", `Vous êtes maintenant en position ${i + 1}.`);
      }
    } else {
      for (const id of this.users.keys()) {
        if (!exceptIds.includes(id)) {
          this._notify(id, NoticeType.AVAILABLE, 'Claude est disponible', "L'accès à Claude est de nouveau libre.");
        }
      }
    }
  }

  /** Présente au détenteur la nouvelle tête de file. */
  _announceHead() {
    const head = this.queue[0];
    if (head && this.lock) {
      this._notify(this.lock.holderId, NoticeType.ACCESS_REQUESTED, "Demande d'accès", `${this._name(head.userId)} souhaite utiliser Claude.`);
    }
  }

  _notify(userId, type, title, body) {
    this._notices.push({ userId, notice: { type, title, body, at: this.clock() } });
  }

  _commit() {
    this.version++;
    this.emit('change');
    const notices = this._notices;
    this._notices = [];
    for (const n of notices) this.emit('notice', n.userId, n.notice);
  }

  availability() {
    if (this.lock) return this.queue.length ? Availability.PENDING : Availability.BUSY;
    if (this.reservation) return Availability.PENDING;
    return Availability.FREE;
  }

  snapshot() {
    const users = [...this.users.values()].map((u) => {
      const p = this._presence(u.id);
      let status = p.sockets.size > 0 ? UserStatus.ONLINE : UserStatus.OFFLINE;
      if (this._queueIndex(u.id) !== -1 || this.reservation?.userId === u.id) status = UserStatus.WAITING;
      if (this.lock?.holderId === u.id) status = UserStatus.USING;
      return {
        id: u.id,
        username: u.username,
        displayName: u.displayName,
        online: p.sockets.size > 0,
        lastSeen: p.lastSeen,
        status,
      };
    });
    return {
      serverTime: this.clock(),
      version: this.version,
      availability: this.availability(),
      session: this.lock
        ? { holderId: this.lock.holderId, holderName: this._name(this.lock.holderId), startedAt: this.lock.startedAt }
        : null,
      queue: this.queue.map((q, i) => ({
        userId: q.userId,
        name: this._name(q.userId),
        joinedAt: q.joinedAt,
        position: i + 1,
      })),
      reservation: this.reservation
        ? { userId: this.reservation.userId, name: this._name(this.reservation.userId), expiresAt: this.reservation.expiresAt }
        : null,
      users,
      settings: { ...this.opts },
    };
  }
}

module.exports = { SessionManager, SessionError };
