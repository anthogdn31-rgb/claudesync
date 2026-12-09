'use strict';
const { EventEmitter } = require('node:events');
const { io } = require('socket.io-client');
const { Events, PROTOCOL_VERSION, ErrorCode } = require('../shared/protocol');
const log = require('./logger');
const { normalizeUrl, isLocalHost } = require('./url');

const ConnStatus = Object.freeze({
  IDLE: 'idle',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  RECONNECTING: 'reconnecting',
  ERROR: 'error',
});

/**
 * Connexion au serveur central, gérée dans le processus principal pour rester
 * active quand la fenêtre est cachée dans la barre système.
 *
 * Événements : 'status' (status, detail), 'state' (snapshot), 'notice' (notice), 'unauthorized'
 */
class Connection extends EventEmitter {
  constructor() {
    super();
    this.socket = null;
    this.status = ConnStatus.IDLE;
    this.statusDetail = '';
    this.state = null;
    this.clockOffset = 0; // heure serveur - heure locale
    this.serverUrl = '';
    this.token = null;
    this._retryTimer = null;
  }

  /** Vérifie qu'un serveur ClaudeSync compatible répond à cette adresse. */
  async probe(serverUrl) {
    const base = normalizeUrl(serverUrl);
    let res;
    try {
      res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(8000) });
    } catch {
      throw new Error("Serveur injoignable. Vérifiez l'adresse et votre connexion Internet.");
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.ok) throw new Error("Cette adresse ne correspond pas à un serveur ClaudeSync.");
    if (body.protocol !== PROTOCOL_VERSION) {
      throw new Error(
        body.protocol > PROTOCOL_VERSION
          ? 'Le serveur est plus récent que cette application : mettez ClaudeSync à jour.'
          : "Le serveur est plus ancien que cette application : mettez le serveur à jour."
      );
    }
    return { serverUrl: base };
  }

  async login(serverUrl, username, password) {
    const { serverUrl: base } = await this.probe(serverUrl);
    let res;
    try {
      res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("Serveur injoignable. Vérifiez l'adresse et votre connexion Internet.");
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Erreur serveur (${res.status}).`);
    return { serverUrl: base, token: body.token, user: body.user };
  }

  async fetchJson(path) {
    const res = await fetch(`${this.serverUrl}${path}`, {
      headers: { Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401) {
      this.emit('unauthorized');
      throw new Error('Session expirée.');
    }
    if (!res.ok) throw new Error(`Erreur serveur (${res.status}).`);
    return res.json();
  }

  connect(serverUrl, token) {
    this.disconnect();
    this.serverUrl = normalizeUrl(serverUrl);
    this.token = token;
    this._setStatus(ConnStatus.CONNECTING);
    log.info(`[conn] connexion à ${this.serverUrl}`);

    const socket = io(this.serverUrl, {
      auth: { token, protocol: PROTOCOL_VERSION },
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10_000,
      randomizationFactor: 0.5,
      timeout: 10_000,
    });
    this.socket = socket;

    socket.on('connect', () => {
      log.info('[conn] connecté');
      this._setStatus(ConnStatus.CONNECTED);
    });

    socket.on('disconnect', (reason) => {
      log.warn(`[conn] déconnecté (${reason})`);
      if (reason === 'io client disconnect') return; // déconnexion volontaire
      this._setStatus(ConnStatus.RECONNECTING, reason);
      // Le serveur a fermé la connexion (redémarrage, ou accès révoqué) : Socket.IO
      // ne se reconnecte pas tout seul dans ce cas, on vérifie puis on relance.
      if (reason === 'io server disconnect') this._recoverAfterServerDisconnect();
    });

    socket.io.on('reconnect_attempt', (n) => {
      if (n === 1 || n % 10 === 0) log.info(`[conn] tentative de reconnexion n°${n}`);
      this._setStatus(ConnStatus.RECONNECTING);
    });

    socket.on('connect_error', (err) => {
      const code = err?.data?.code;
      if (code === ErrorCode.UNAUTHORIZED) {
        log.warn('[conn] jeton refusé par le serveur');
        this.disconnect();
        this.emit('unauthorized');
        return;
      }
      if (code === ErrorCode.PROTOCOL_MISMATCH) {
        const newer = (err.data.serverProtocol || 0) > PROTOCOL_VERSION;
        this._setStatus(
          ConnStatus.ERROR,
          newer ? 'Mettez ClaudeSync à jour pour vous connecter à ce serveur.' : 'Le serveur doit être mis à jour.'
        );
        return;
      }
      if (!socket.active) {
        this._setStatus(ConnStatus.ERROR, err.message);
        this._scheduleRetry(); // refus inattendu : on retente quand même plus tard
      } else {
        this._setStatus(ConnStatus.RECONNECTING, 'Serveur injoignable');
      }
    });

    socket.on(Events.STATE, (snapshot) => {
      this.clockOffset = snapshot.serverTime - Date.now();
      this.state = snapshot;
      this.emit('state', snapshot);
    });
    socket.on(Events.NOTICE, (notice) => this.emit('notice', notice));
  }

  async _recoverAfterServerDisconnect() {
    try {
      await this.fetchJson('/api/me'); // 401 => 'unauthorized' émis par fetchJson
      this._scheduleRetry(1000);
    } catch (e) {
      if (e.message !== 'Session expirée.') this._scheduleRetry();
    }
  }

  _scheduleRetry(delay = 5000) {
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => {
      if (this.socket && !this.socket.connected) this.socket.connect();
    }, delay);
  }

  disconnect() {
    clearTimeout(this._retryTimer);
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.io.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
    this.state = null;
    this._setStatus(ConnStatus.IDLE);
  }

  /** Envoie une action au serveur et attend sa réponse (protégée par un délai). */
  async call(event, payload = {}) {
    if (!this.socket || !this.socket.connected) {
      throw new Error('Pas de connexion au serveur.');
    }
    let reply;
    try {
      reply = await this.socket.timeout(8000).emitWithAck(event, payload);
    } catch {
      throw new Error('Le serveur ne répond pas.');
    }
    if (!reply?.ok) {
      const e = new Error(reply?.message || 'Action refusée.');
      e.code = reply?.code;
      throw e;
    }
    return reply;
  }

  _setStatus(status, detail = '') {
    if (status === this.status && detail === this.statusDetail) return;
    this.status = status;
    this.statusDetail = detail;
    this.emit('status', status, detail);
  }
}

module.exports = { Connection, ConnStatus, normalizeUrl, isLocalHost };
