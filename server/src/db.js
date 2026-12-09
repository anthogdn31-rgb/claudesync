'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT    NOT NULL,
  password_hash TEXT    NOT NULL,
  token_version INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

-- Une seule ligne : l'état courant du verrou (survit aux redémarrages).
CREATE TABLE IF NOT EXISTS lock_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  holder_id  INTEGER REFERENCES users(id),
  started_at INTEGER,
  session_id INTEGER
);
INSERT OR IGNORE INTO lock_state (id, holder_id, started_at, session_id) VALUES (1, NULL, NULL, NULL);

-- Historique des sessions (statistiques, évolutions futures).
CREATE TABLE IF NOT EXISTS sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  end_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at DESC);

-- Journal d'audit : connexions, prises, libérations, demandes...
CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  user_id INTEGER,
  type    TEXT    NOT NULL,
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_at ON events(at DESC);
`;

/**
 * Couche d'accès aux données. Toute la SQL est ici : pour passer à PostgreSQL
 * plus tard, il suffit de réécrire cette classe avec les mêmes méthodes.
 */
class Store {
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  // ---- utilisateurs ----
  listUsers() {
    return this.db
      .prepare('SELECT id, username, display_name AS displayName FROM users ORDER BY id')
      .all();
  }
  getUserByUsername(username) {
    return this.db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  }
  getUserById(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  }
  createUser(username, displayName, passwordHash) {
    const r = this.db
      .prepare('INSERT INTO users (username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(username, displayName, passwordHash, Date.now());
    return Number(r.lastInsertRowid);
  }
  setPassword(username, passwordHash) {
    // token_version + 1 => tous les jetons existants deviennent invalides.
    return this.db
      .prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE username = ?')
      .run(passwordHash, username).changes;
  }
  deleteUser(username) {
    const user = this.getUserByUsername(username);
    if (!user) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE lock_state SET holder_id = NULL, started_at = NULL, session_id = NULL WHERE holder_id = ?')
        .run(user.id);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      this.db.prepare('UPDATE events SET user_id = NULL WHERE user_id = ?').run(user.id);
      const n = this.db.prepare('DELETE FROM users WHERE id = ?').run(user.id).changes;
      this.db.exec('COMMIT');
      return n;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---- verrou ----
  getLock() {
    const row = this.db.prepare('SELECT holder_id, started_at, session_id FROM lock_state WHERE id = 1').get();
    return row && row.holder_id != null
      ? { holderId: row.holder_id, startedAt: row.started_at, sessionId: row.session_id }
      : null;
  }

  /** Ouvre une session et pose le verrou dans une transaction. */
  openSession(userId, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = this.db
        .prepare('INSERT INTO sessions (user_id, started_at) VALUES (?, ?)')
        .run(userId, now);
      const sessionId = Number(r.lastInsertRowid);
      this.db
        .prepare('UPDATE lock_state SET holder_id = ?, started_at = ?, session_id = ? WHERE id = 1')
        .run(userId, now, sessionId);
      this.db.exec('COMMIT');
      return sessionId;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Ferme la session courante et libère le verrou. */
  closeSession(sessionId, now, reason) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (sessionId != null) {
        this.db
          .prepare('UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL')
          .run(now, reason, sessionId);
      }
      this.db
        .prepare('UPDATE lock_state SET holder_id = NULL, started_at = NULL, session_id = NULL WHERE id = 1')
        .run();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Compteur d'utilisation : temps et nombre de sessions par membre sur une période.
   * Seule la partie de chaque session comprise dans [since, now] est comptée,
   * et une session en cours est comptée jusqu'à maintenant.
   */
  usageStats(since, now) {
    return this.db
      .prepare(
        `SELECT u.id, u.username, u.display_name AS displayName,
                COUNT(s.id) AS sessions,
                COALESCE(SUM(MIN(COALESCE(s.ended_at, ?2), ?2) - MAX(s.started_at, ?1)), 0) AS ms
         FROM users u
         LEFT JOIN sessions s
           ON s.user_id = u.id AND s.started_at < ?2 AND COALESCE(s.ended_at, ?2) > ?1
         GROUP BY u.id
         ORDER BY ms DESC, u.id`
      )
      .all(since, now)
      .map((r) => ({ ...r, sessions: Number(r.sessions), ms: Math.max(0, Number(r.ms)) }));
  }

  history(limit = 20) {
    return this.db
      .prepare(
        `SELECT s.id, u.display_name AS user, s.started_at AS startedAt, s.ended_at AS endedAt, s.end_reason AS endReason
         FROM sessions s JOIN users u ON u.id = s.user_id
         ORDER BY s.started_at DESC LIMIT ?`
      )
      .all(limit);
  }

  // ---- journal d'audit ----
  logEvent(at, userId, type, detail = null) {
    this.db
      .prepare('INSERT INTO events (at, user_id, type, detail) VALUES (?, ?, ?, ?)')
      .run(at, userId ?? null, type, detail == null ? null : JSON.stringify(detail));
  }

  events(limit = 50) {
    return this.db
      .prepare(
        `SELECT e.id, e.at, e.type, e.detail, u.display_name AS user
         FROM events e LEFT JOIN users u ON u.id = e.user_id
         ORDER BY e.at DESC, e.id DESC LIMIT ?`
      )
      .all(limit)
      .map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  /** Supprime l'historique plus ancien que `days` jours (RGPD : conservation limitée). */
  purge(days, now = Date.now()) {
    const limit = now - days * 86_400_000;
    this.db.prepare('DELETE FROM events WHERE at < ?').run(limit);
    this.db.prepare('DELETE FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?').run(limit);
  }

  /** Copie cohérente de la base (même pendant que le serveur tourne). */
  backup(destination) {
    this.db.prepare('VACUUM INTO ?').run(destination);
  }

  close() {
    this.db.close();
  }
}

module.exports = { Store };
