'use strict';
/**
 * Test d'intégration : vrai serveur HTTP + Socket.IO sur un port aléatoire,
 * deux clients réseau qui se connectent comme le ferait l'application de bureau.
 * Nécessite les dépendances (npm install) : ignoré sinon.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

let io;
let createServer;
try {
  ({ io } = require('socket.io-client'));
  ({ createServer } = require('../src/app'));
} catch {
  test('intégration (ignorée : lancez npm install)', { skip: true }, () => {});
  return;
}

const { Store } = require('../src/db');
const { hashPassword } = require('../src/auth');
const { Events, PROTOCOL_VERSION, ErrorCode, NoticeType } = require('../../shared/protocol');

const silent = { info() {}, warn() {}, error() {} };
const config = {
  jwtSecret: 'test-secret-'.padEnd(48, 'x'),
  tokenTtl: '1h',
  disconnectGraceMs: 1200,
  reservationMs: 1000,
  maxSessionMs: 0,
  retentionDays: 90,
  actionsPer10s: 15,
  trustProxy: false,
};

function waitFor(socket, event, predicate = () => true, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Délai dépassé en attendant « ${event} »`));
    }, timeout);
    function handler(payload) {
      if (predicate(payload)) {
        clearTimeout(t);
        socket.off(event, handler);
        resolve(payload);
      }
    }
    socket.on(event, handler);
  });
}

test('scénario complet entre deux postes', async (t) => {
  const store = new Store(':memory:');
  store.createUser('anthony', 'Anthony', hashPassword('motdepasse-anthony'));
  store.createUser('lucas', 'Lucas', hashPassword('motdepasse-lucas'));
  const srv = createServer(config, { store, logger: silent, tickMs: 100 });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.server.address().port}`;
  const sockets = [];
  t.after(async () => {
    sockets.forEach((s) => s.disconnect());
    await srv.stop();
  });

  const login = async (username, password) => {
    const res = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    return { status: res.status, body: await res.json() };
  };
  const connect = (token, protocol = PROTOCOL_VERSION) => {
    const s = io(url, { auth: { token, protocol }, transports: ['websocket'], reconnection: false });
    sockets.push(s);
    return s;
  };

  await t.test('authentification', async () => {
    assert.equal((await login('anthony', 'mauvais')).status, 401);
    assert.equal((await login('inconnu', 'xxxxxxxxxx')).status, 401);
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.protocol, PROTOCOL_VERSION);
  });

  const A = await login('anthony', 'motdepasse-anthony');
  const B = await login('lucas', 'motdepasse-lucas');
  assert.equal(A.status, 200);

  await t.test('connexions refusées : jeton invalide et ancienne version', async () => {
    const bad = connect('jeton-bidon');
    const e1 = await waitFor(bad, 'connect_error');
    assert.equal(e1.data.code, ErrorCode.UNAUTHORIZED);
    const old = connect(A.body.token, PROTOCOL_VERSION - 1);
    const e2 = await waitFor(old, 'connect_error');
    assert.equal(e2.data.code, ErrorCode.PROTOCOL_MISMATCH);
  });

  const sa = connect(A.body.token);
  const sb = connect(B.body.token);
  await Promise.all([
    waitFor(sa, Events.STATE, (s) => s.users.every((u) => u.online)),
    waitFor(sb, Events.STATE, (s) => s.users.every((u) => u.online)),
  ]);

  const idOf = (sock) => (sock === sa ? A.body.user.id : B.body.user.id);
  let holder;
  let other;
  await t.test('clics simultanés : un seul obtient Claude', async () => {
    const [ra, rb] = await Promise.all([sa.emitWithAck(Events.ACQUIRE, {}), sb.emitWithAck(Events.ACQUIRE, {})]);
    assert.equal([ra, rb].filter((r) => r.ok).length, 1);
    const loser = ra.ok ? rb : ra;
    assert.equal(loser.code, ErrorCode.BUSY);
    [holder, other] = ra.ok ? [sa, sb] : [sb, sa];
  });

  await t.test('demande d\'accès puis cession', async () => {
    const notice = waitFor(holder, Events.NOTICE, (n) => n.type === NoticeType.ACCESS_REQUESTED);
    assert.equal((await other.emitWithAck(Events.REQUEST_ACCESS, {})).ok, true);
    await notice;
    const newHolderId = idOf(other);
    const state = waitFor(other, Events.STATE, (s) => s.session?.holderId === newHolderId);
    const accepted = waitFor(other, Events.NOTICE, (n) => n.type === NoticeType.REQUEST_ACCEPTED);
    assert.equal((await holder.emitWithAck(Events.RESPOND_REQUEST, { accept: true })).ok, true);
    await accepted;
    const s = await state;
    assert.equal(s.queue.length, 0);
    [holder, other] = [other, holder];
    assert.equal((await other.emitWithAck(Events.RELEASE, {})).code, ErrorCode.NOT_HOLDER);
  });

  await t.test('libération automatique quand le détenteur disparaît', async () => {
    const available = waitFor(other, Events.NOTICE, (n) => n.type === NoticeType.AVAILABLE, 6000);
    holder.disconnect();
    await available;
  });

  await t.test('anti-spam', async () => {
    const replies = await Promise.all(Array.from({ length: 25 }, () => other.emitWithAck(Events.RELEASE, {})));
    assert.ok(replies.some((r) => r.code === ErrorCode.RATE_LIMITED));
  });

  await t.test('historique et journal via l\'API', async () => {
    const h = await (await fetch(`${url}/api/events`, { headers: { Authorization: `Bearer ${A.body.token}` } })).json();
    const types = h.events.map((e) => e.type);
    for (const type of ['login', 'login_failed', 'acquire', 'request', 'transfer', 'release']) {
      assert.ok(types.includes(type), `événement ${type} manquant`);
    }
    assert.equal((await fetch(`${url}/api/events`)).status, 401);
    const stats = await (await fetch(`${url}/api/stats?since=0`, { headers: { Authorization: `Bearer ${A.body.token}` } })).json();
    assert.equal(stats.users.length, 2);
    assert.ok(stats.totalSessions >= 2, 'les sessions du scénario sont comptées');
    assert.ok(stats.users.every((u) => u.ms >= 0));
    const bad = await (await fetch(`${url}/api/stats?since=abc`, { headers: { Authorization: `Bearer ${A.body.token}` } })).json();
    assert.equal(bad.since, 0, 'paramètre invalide ramené à 0');
  });
});
