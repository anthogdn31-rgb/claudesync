'use strict';
const http = require('node:http');
const express = require('express');
const { Store } = require('./db');
const { SessionManager } = require('./sessionManager');
const { attachSocket } = require('./socket');
const { verifyPassword, DUMMY_HASH, signToken, verifyToken, LoginLimiter } = require('./auth');
const { PROTOCOL_VERSION } = require('../../shared/protocol');

/** Journal console horodaté (lisible avec `docker compose logs`). */
const consoleLogger = {
  info: (...a) => console.log(new Date().toISOString(), ...a),
  warn: (...a) => console.warn(new Date().toISOString(), ...a),
  error: (...a) => console.error(new Date().toISOString(), ...a),
};

/**
 * Construit le serveur complet (HTTP + Socket.IO + tâches de fond) sans le démarrer.
 * Séparé de index.js pour être utilisable dans les tests d'intégration.
 */
function createServer(config, { store = new Store(config.dbPath), logger = consoleLogger, tickMs = 2000 } = {}) {
  const manager = new SessionManager({ store, ...config });
  const limiter = new LoginLimiter();

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  app.use(express.json({ limit: '4kb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.get('/health', (req, res) => res.json({ ok: true, protocol: PROTOCOL_VERSION, time: Date.now() }));

  app.post('/api/auth/login', (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!username || !password) return res.status(400).json({ error: 'Identifiant et mot de passe requis.' });
    if (limiter.isBlocked(req.ip, username)) {
      return res.status(429).json({ error: 'Trop de tentatives. Réessayez dans 15 minutes.' });
    }
    const user = store.getUserByUsername(username);
    const valid = verifyPassword(password, user ? user.password_hash : DUMMY_HASH) && !!user;
    if (!valid) {
      limiter.fail(req.ip, username);
      store.logEvent(Date.now(), user?.id ?? null, 'login_failed', { ip: req.ip, username: username.slice(0, 32) });
      logger.warn(`[auth] échec de connexion pour « ${username.slice(0, 32)} » depuis ${req.ip}`);
      return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
    }
    limiter.reset(req.ip, username);
    store.logEvent(Date.now(), user.id, 'login', { ip: req.ip });
    res.json({
      token: signToken(user, config.jwtSecret, config.tokenTtl),
      user: { id: user.id, username: user.username, displayName: user.display_name },
    });
  });

  /** Middleware pour les routes REST protégées. */
  function requireAuth(req, res, next) {
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    try {
      req.user = verifyToken(m ? m[1] : '', config.jwtSecret, store);
      next();
    } catch {
      res.status(401).json({ error: 'Non authentifié.' });
    }
  }

  app.get('/api/me', requireAuth, (req, res) => res.json({ user: req.user }));
  app.get('/api/state', requireAuth, (req, res) => res.json(manager.snapshot()));
  app.get('/api/history', requireAuth, (req, res) => res.json({ sessions: store.history(50) }));
  app.get('/api/events', requireAuth, (req, res) => res.json({ events: store.events(100) }));

  // Compteur d'utilisation par membre. ?since=<horodatage ms> (0 = depuis le début).
  app.get('/api/stats', requireAuth, (req, res) => {
    const now = Date.now();
    let since = Number(req.query.since);
    if (!Number.isFinite(since) || since < 0) since = 0;
    since = Math.min(since, now);
    const users = store.usageStats(since, now);
    res.json({
      since,
      generatedAt: now,
      totalMs: users.reduce((a, u) => a + u.ms, 0),
      totalSessions: users.reduce((a, u) => a + u.sessions, 0),
      users,
    });
  });

  app.use((req, res) => res.status(404).json({ error: 'Introuvable.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    // JSON invalide ou corps trop gros : réponse propre au lieu d'une page d'erreur
    res.status(err.status || 400).json({ error: 'Requête invalide.' });
  });

  const server = http.createServer(app);
  const io = attachSocket(server, { manager, store, config, logger });

  // Surveillance : libérations automatiques et expirations des réservations.
  const timer = setInterval(() => {
    try {
      manager.tick();
    } catch (e) {
      logger.error('[tick]', e);
    }
  }, tickMs);

  // Entretien : purge de l'historique ancien et des compteurs anti force brute.
  const purge = () => {
    try {
      store.purge(config.retentionDays);
      limiter.cleanup();
    } catch (e) {
      logger.error('[purge]', e);
    }
  };
  purge();
  const purgeTimer = setInterval(purge, 6 * 3600 * 1000);

  function stop() {
    clearInterval(timer);
    clearInterval(purgeTimer);
    return new Promise((resolve) => {
      io.close(() => {
        store.close();
        resolve();
      });
    });
  }

  return { app, server, io, manager, store, stop };
}

module.exports = { createServer, consoleLogger };
