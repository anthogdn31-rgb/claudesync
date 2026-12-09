'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/db');
const { SessionManager } = require('../src/sessionManager');
const { Availability, ErrorCode, NoticeType, UserStatus } = require('../../shared/protocol');

function setup(opts = {}) {
  const store = new Store(':memory:');
  const a = store.createUser('anthony', 'Anthony', 'x');
  const b = store.createUser('lucas', 'Lucas', 'x');
  const c = store.createUser('eve', 'Eve', 'x');
  let now = 1_000_000;
  const m = new SessionManager({
    store,
    clock: () => now,
    disconnectGraceMs: 120_000,
    reservationMs: 60_000,
    ...opts,
  });
  const notices = [];
  m.on('notice', (userId, n) => notices.push({ userId, type: n.type }));
  m.connect(a, 'sa');
  m.connect(b, 'sb');
  m.connect(c, 'sc');
  return { store, m, a, b, c, notices, advance: (ms) => (now += ms) };
}

const codeOf = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test('acquisition puis refus pour les autres', () => {
  const { m, a, b } = setup();
  assert.equal(m.availability(), Availability.FREE);
  m.acquire(a);
  m.acquire(a); // idempotent
  assert.equal(m.availability(), Availability.BUSY);
  assert.equal(codeOf(() => m.acquire(b)), ErrorCode.BUSY);
  assert.equal(m.snapshot().session.holderName, 'Anthony');
});

test('libération : notification « disponible » pour les autres uniquement', () => {
  const { m, a, b, c, notices } = setup();
  m.acquire(a);
  m.release(a);
  assert.equal(m.availability(), Availability.FREE);
  assert.deepEqual(
    notices.map((n) => [n.userId, n.type]),
    [[b, NoticeType.AVAILABLE], [c, NoticeType.AVAILABLE]]
  );
  assert.equal(codeOf(() => m.release(a)), ErrorCode.NOT_HOLDER);
});

test('demander l\'accès quand Claude est libre est refusé', () => {
  const { m, a } = setup();
  assert.equal(codeOf(() => m.requestAccess(a)), ErrorCode.IS_FREE);
  m.acquire(a);
  assert.equal(codeOf(() => m.requestAccess(a)), ErrorCode.ALREADY_HOLDER);
});

test('demande acceptée = transfert atomique', () => {
  const { m, a, b, notices } = setup();
  m.acquire(a);
  m.requestAccess(b);
  assert.equal(m.availability(), Availability.PENDING);
  assert.deepEqual(notices.at(-1), { userId: a, type: NoticeType.ACCESS_REQUESTED });
  m.respond(a, true);
  assert.equal(m.snapshot().session.holderId, b);
  assert.equal(m.queue.length, 0);
  assert.deepEqual(notices.at(-1), { userId: b, type: NoticeType.REQUEST_ACCEPTED });
});

test('file d\'attente : ordre respecté, positions et tête présentée au détenteur', () => {
  const { m, a, b, c, notices } = setup();
  m.acquire(a);
  m.requestAccess(b);
  m.requestAccess(c);
  m.requestAccess(c); // idempotent
  const s = m.snapshot();
  assert.deepEqual(s.queue.map((q) => [q.name, q.position]), [['Lucas', 1], ['Eve', 2]]);
  assert.equal(s.users.find((u) => u.id === c).status, UserStatus.WAITING);
  assert.ok(notices.some((n) => n.userId === c && n.type === NoticeType.QUEUE_POSITION));

  // Refus : Lucas sort de la file, Eve devient la tête et le détenteur est prévenu
  m.respond(a, false);
  assert.deepEqual(notices.slice(-2), [
    { userId: b, type: NoticeType.REQUEST_DECLINED },
    { userId: a, type: NoticeType.ACCESS_REQUESTED },
  ]);
  assert.deepEqual(m.snapshot().queue.map((q) => q.name), ['Eve']);
});

test('libération avec file => réservation pour le premier, les autres attendent', () => {
  const { m, a, b, c, advance } = setup();
  m.acquire(a);
  m.requestAccess(b);
  m.requestAccess(c);
  m.release(a);
  assert.equal(m.availability(), Availability.PENDING);
  assert.equal(m.reservation.userId, b);
  assert.equal(codeOf(() => m.acquire(c)), ErrorCode.RESERVED);
  assert.equal(codeOf(() => m.acquire(a)), ErrorCode.RESERVED);

  // La réservation de Lucas expire : elle passe à Eve
  advance(61_000);
  m.tick();
  assert.equal(m.reservation.userId, c);
  m.acquire(c);
  assert.equal(m.snapshot().session.holderId, c);
  assert.equal(m.reservation, null);
});

test('renoncer à sa réservation la passe au suivant, sinon Claude redevient libre', () => {
  const { m, a, b, notices } = setup();
  m.acquire(a);
  m.requestAccess(b);
  m.release(a);
  m.cancelRequest(b);
  assert.equal(m.availability(), Availability.FREE);
  assert.ok(notices.some((n) => n.userId === a && n.type === NoticeType.AVAILABLE));
});

test('rejoindre la file pendant une réservation', () => {
  const { m, a, b, c, advance } = setup();
  m.acquire(a);
  m.requestAccess(b);
  m.release(a); // réservé pour Lucas
  m.requestAccess(c); // Eve attend derrière la réservation
  assert.deepEqual(m.snapshot().queue.map((q) => q.name), ['Eve']);
  advance(61_000);
  m.tick();
  assert.equal(m.reservation.userId, c);
});

test('libération automatique après déconnexion prolongée', () => {
  const { m, a, b, notices, advance } = setup();
  m.acquire(a);
  m.disconnect(a, 'sa');
  advance(60_000);
  m.tick();
  assert.equal(m.availability(), Availability.BUSY, 'encore dans le délai de grâce');
  m.connect(a, 'sa2'); // reconnexion : le compteur repart
  m.disconnect(a, 'sa2');
  advance(119_000);
  m.tick();
  assert.equal(m.availability(), Availability.BUSY);
  advance(2_000);
  m.tick();
  assert.equal(m.availability(), Availability.FREE);
  assert.ok(notices.some((n) => n.userId === b && n.type === NoticeType.AVAILABLE));
  assert.ok(notices.some((n) => n.userId === a && n.type === NoticeType.AUTO_RELEASED));
});

test('un membre de la file hors ligne trop longtemps perd sa place', () => {
  const { m, a, b, c, advance } = setup();
  m.acquire(a);
  m.requestAccess(b);
  m.requestAccess(c);
  m.disconnect(b, 'sb');
  advance(121_000);
  m.tick();
  assert.deepEqual(m.snapshot().queue.map((q) => q.name), ['Eve']);
});

test('durée maximale de session', () => {
  const { m, a, advance } = setup({ maxSessionMs: 3_600_000 });
  m.acquire(a);
  advance(3_600_000);
  m.tick();
  assert.equal(m.availability(), Availability.FREE);
});

test('le verrou survit à un redémarrage du serveur', () => {
  const { store, m, a } = setup();
  m.acquire(a);
  const m2 = new SessionManager({ store });
  assert.equal(m2.snapshot().session.holderId, a);
  assert.equal(store.history().length, 1);
});

test('journal d\'audit et purge', () => {
  const { store, m, a, b } = setup();
  m.acquire(a);
  m.requestAccess(b);
  m.respond(a, true);
  m.release(b);
  const types = store.events(10).map((e) => e.type);
  assert.deepEqual(types.slice(0, 4), ['release', 'transfer', 'request', 'acquire']);
  store.purge(90, Date.now() + 365 * 86_400_000);
  assert.equal(store.events(10).length, 0);
  assert.equal(store.history().length, 0);
});

test('suppression d\'un compte : verrou et file nettoyés', () => {
  const { store, m, a, b } = setup();
  m.acquire(b);
  m.requestAccess(a);
  store.deleteUser('lucas');
  m.reloadUsers();
  const m2 = new SessionManager({ store });
  assert.equal(m2.lock, null);
  assert.deepEqual(m.snapshot().queue.map((q) => q.name), ['Anthony']);
});

test('compteur d\'utilisation : temps par membre, période et session en cours', () => {
  const { store, a, b, c } = setup();
  const H = 3_600_000;
  // Anthony : 1 h terminée hier, Lucas : 30 min aujourd'hui, Eve : session en cours depuis 15 min
  const s1 = store.openSession(a, 0);
  store.closeSession(s1, H, 'manual');
  const s2 = store.openSession(b, 10 * H);
  store.closeSession(s2, 10.5 * H, 'manual');
  store.openSession(c, 11.75 * H);
  const now = 12 * H;

  const all = store.usageStats(0, now);
  const by = Object.fromEntries(all.map((u) => [u.username, u]));
  assert.equal(by.anthony.ms, H);
  assert.equal(by.lucas.ms, 0.5 * H);
  assert.equal(by.eve.ms, 0.25 * H, 'session en cours comptée jusqu\'à maintenant');
  assert.deepEqual(all.map((u) => u.username), ['anthony', 'lucas', 'eve'], 'tri par temps décroissant');

  // Période qui coupe une session : seule la partie incluse compte
  const part = Object.fromEntries(store.usageStats(0.5 * H, now).map((u) => [u.username, u]));
  assert.equal(part.anthony.ms, 0.5 * H);
  assert.equal(part.anthony.sessions, 1);

  // Période sans la session d'Anthony
  const today = Object.fromEntries(store.usageStats(2 * H, now).map((u) => [u.username, u]));
  assert.equal(today.anthony.ms, 0);
  assert.equal(today.anthony.sessions, 0);
  assert.equal(today.lucas.sessions, 1);
});
