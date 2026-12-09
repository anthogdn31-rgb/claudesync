'use strict';
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

// ---- Hachage des mots de passe (scrypt, intégré à Node, sans dépendance) ----
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

function verifyPassword(password, stored) {
  try {
    const [algo, N, r, p, saltB64, hashB64] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
    });
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// Hash factice : on fait le même travail quand l'utilisateur n'existe pas
// pour ne pas révéler son existence par le temps de réponse.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

// ---- Jetons JWT ----
function signToken(user, secret, ttl) {
  return jwt.sign({ sub: String(user.id), tv: user.token_version, name: user.display_name }, secret, {
    algorithm: 'HS256',
    expiresIn: ttl,
    issuer: 'claudesync',
  });
}

/** Vérifie le jeton et le compare à la base (révocation via token_version). */
function verifyToken(token, secret, store) {
  const payload = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: 'claudesync' });
  const user = store.getUserById(Number(payload.sub));
  if (!user || user.token_version !== payload.tv) throw new Error('Jeton révoqué');
  return { id: user.id, username: user.username, displayName: user.display_name };
}

// ---- Limitation des tentatives de connexion (anti force brute) ----
class LoginLimiter {
  constructor({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }
  _key(ip, username) {
    return `${ip}|${String(username).toLowerCase()}`;
  }
  isBlocked(ip, username) {
    const e = this.hits.get(this._key(ip, username));
    if (!e) return false;
    if (Date.now() - e.first > this.windowMs) {
      this.hits.delete(this._key(ip, username));
      return false;
    }
    return e.count >= this.max;
  }
  fail(ip, username) {
    const k = this._key(ip, username);
    const e = this.hits.get(k);
    if (!e || Date.now() - e.first > this.windowMs) this.hits.set(k, { first: Date.now(), count: 1 });
    else e.count++;
  }
  reset(ip, username) {
    this.hits.delete(this._key(ip, username));
  }
  cleanup() {
    const now = Date.now();
    for (const [k, e] of this.hits) if (now - e.first > this.windowMs) this.hits.delete(k);
  }
}

module.exports = { hashPassword, verifyPassword, DUMMY_HASH, signToken, verifyToken, LoginLimiter };
