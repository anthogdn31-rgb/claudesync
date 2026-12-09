'use strict';
const { Server } = require('socket.io');
const { Events, ErrorCode, PROTOCOL_VERSION } = require('../../shared/protocol');
const { verifyToken } = require('./auth');

/**
 * Couche temps réel : traduit les événements Socket.IO en appels au SessionManager
 * et diffuse l'état à tous les clients connectés.
 */
function attachSocket(httpServer, { manager, store, config, logger = console }) {
  const io = new Server(httpServer, {
    // Battements de cœur : une coupure réseau est détectée en ~30 s maximum.
    pingInterval: 10_000,
    pingTimeout: 20_000,
    // Les clients Electron se connectent depuis le processus principal (Node) :
    // pas de navigateur, donc pas de CORS à ouvrir.
    cors: { origin: false },
    maxHttpBufferSize: 16 * 1024,
  });

  // Authentification à la connexion
  io.use((socket, next) => {
    try {
      const { token, protocol } = socket.handshake.auth || {};
      if (protocol !== PROTOCOL_VERSION) {
        const err = new Error('Version du client incompatible, mettez à jour l\'application.');
        err.data = { code: ErrorCode.PROTOCOL_MISMATCH, serverProtocol: PROTOCOL_VERSION };
        return next(err);
      }
      socket.data.user = verifyToken(String(token || ''), config.jwtSecret, store);
      next();
    } catch {
      const err = new Error('Authentification refusée');
      err.data = { code: ErrorCode.UNAUTHORIZED };
      next(err);
    }
  });

  manager.on('change', () => io.emit(Events.STATE, manager.snapshot()));
  manager.on('notice', (userId, notice) => io.to(`user:${userId}`).emit(Events.NOTICE, notice));

  io.on('connection', (socket) => {
    const user = socket.data.user;
    logger.info(`[socket] ${user.username} connecté (${socket.id})`);
    socket.join(`user:${user.id}`);
    manager.connect(user.id, socket.id); // diffuse aussi l'état à tous

    // Anti-spam : fenêtre glissante de 10 s par connexion.
    let windowStart = Date.now();
    let count = 0;
    const allowed = () => {
      const now = Date.now();
      if (now - windowStart > 10_000) {
        windowStart = now;
        count = 0;
      }
      return ++count <= config.actionsPer10s;
    };

    /** Enveloppe chaque action : erreurs métier renvoyées proprement via l'accusé de réception. */
    const handle = (event, fn) => {
      socket.on(event, (payload, ack) => {
        if (typeof payload === 'function') {
          ack = payload;
          payload = undefined;
        }
        const reply = typeof ack === 'function' ? ack : () => {};
        // Le jeton est revérifié à chaque action : un mot de passe changé ou un compte
        // supprimé coupe immédiatement l'accès, même sur une connexion déjà ouverte.
        try {
          verifyToken(String(socket.handshake.auth?.token || ''), config.jwtSecret, store);
        } catch {
          reply({ ok: false, code: ErrorCode.UNAUTHORIZED, message: 'Session expirée.' });
          return socket.disconnect(true);
        }
        if (!allowed()) {
          return reply({ ok: false, code: ErrorCode.RATE_LIMITED, message: 'Trop d\'actions, patientez quelques secondes.' });
        }
        try {
          fn(payload && typeof payload === 'object' ? payload : {});
          reply({ ok: true });
        } catch (e) {
          if (!e.code) logger.error('[socket] erreur interne', e);
          reply({ ok: false, code: e.code || ErrorCode.INTERNAL, message: e.code ? e.message : 'Erreur interne du serveur.' });
        }
      });
    };

    handle(Events.ACQUIRE, () => manager.acquire(user.id));
    handle(Events.RELEASE, () => manager.release(user.id));
    handle(Events.REQUEST_ACCESS, () => manager.requestAccess(user.id));
    handle(Events.CANCEL_REQUEST, () => manager.cancelRequest(user.id));
    handle(Events.RESPOND_REQUEST, (p) => manager.respond(user.id, p.accept === true));

    socket.on('disconnect', (reason) => {
      logger.info(`[socket] ${user.username} déconnecté (${reason})`);
      manager.disconnect(user.id, socket.id);
    });
  });

  return io;
}

module.exports = { attachSocket };
