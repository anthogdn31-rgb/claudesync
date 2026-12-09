'use strict';
// Tests de la logique client, sans Electron : npm test (dans desktop/)
require('../scripts/copy-shared.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeUrl } = require('../src/main/url');
const { computeView } = require('../src/main/view');

test('adresse du serveur : https par défaut, HTTP refusé sur Internet', () => {
  assert.equal(normalizeUrl('claudesync.duckdns.org'), 'https://claudesync.duckdns.org');
  assert.equal(normalizeUrl(' https://exemple.fr/chemin?x=1 '), 'https://exemple.fr');
  assert.equal(normalizeUrl('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeUrl('http://192.168.1.50:3000'), 'http://192.168.1.50:3000');
  assert.throws(() => normalizeUrl('http://exemple.fr'), /non chiffrée/);
  assert.throws(() => normalizeUrl(''), /manquante/);
  assert.throws(() => normalizeUrl('https://'), /invalide/);
});

const base = (over = {}) => ({
  serverTime: 0,
  availability: 'free',
  session: null,
  queue: [],
  reservation: null,
  users: [],
  ...over,
});

test('verrouillage : seul le détenteur peut libérer et ouvrir Claude', () => {
  const s = base({ availability: 'busy', session: { holderId: 1, holderName: 'A', startedAt: 0 } });
  const holder = computeView(s, 1, 'connected');
  const other = computeView(s, 2, 'connected');
  assert.deepEqual(
    Object.keys(holder.actions).filter((k) => holder.actions[k]).sort(),
    ['openClaude', 'release']
  );
  assert.deepEqual(Object.keys(other.actions).filter((k) => other.actions[k]), ['request']);
  assert.equal(other.flags.locked, true);
});

test('hors ligne : aucune action réseau possible', () => {
  const v = computeView(base(), 1, 'reconnecting');
  assert.equal(v.indicator, 'offline');
  assert.equal(Object.values(v.actions).some(Boolean), false);
});

test('réservation : seul le bénéficiaire peut prendre Claude', () => {
  const s = base({ availability: 'pending', reservation: { userId: 2, name: 'B', expiresAt: 1 } });
  assert.equal(computeView(s, 2, 'connected').actions.acquire, true);
  assert.equal(computeView(s, 1, 'connected').actions.acquire, false);
  assert.equal(computeView(s, 1, 'connected').actions.request, true);
});

test('file d\'attente : position et libellés', () => {
  const s = base({
    availability: 'pending',
    session: { holderId: 1, holderName: 'A', startedAt: 0 },
    queue: [
      { userId: 2, name: 'B', joinedAt: 0, position: 1 },
      { userId: 3, name: 'C', joinedAt: 0, position: 2 },
    ],
  });
  assert.equal(computeView(s, 1, 'connected').label, "B demande l'accès");
  assert.equal(computeView(s, 1, 'connected').actions.respond, true);
  const c = computeView(s, 3, 'connected');
  assert.equal(c.flags.myPosition, 2);
  assert.equal(c.actions.cancel, true);
  assert.equal(c.actions.request, false);
});

test('couleur personnelle de l\'icône (barre des tâches / barre système)', () => {
  const tone = (s, me, conn = 'connected') => computeView(s, me, conn).tone;
  const session = { holderId: 1, holderName: 'A', startedAt: 0 };
  const req = [{ userId: 2, name: 'B', joinedAt: 0, position: 1 }];

  // Claude libre : vert pour les deux
  assert.equal(tone(base(), 1), 'green');
  assert.equal(tone(base(), 2), 'green');
  // Claude utilisé par A : vert pour A, rouge pour B
  const busy = base({ availability: 'busy', session });
  assert.equal(tone(busy, 1), 'green');
  assert.equal(tone(busy, 2), 'red');
  // B demande l'accès : bleu pour celui qui envoie (B) et celui qui reçoit (A)
  const pending = base({ availability: 'pending', session, queue: req });
  assert.equal(tone(pending, 1), 'blue');
  assert.equal(tone(pending, 2), 'blue');
  assert.equal(tone(pending, 3), 'red', 'un 3e membre non concerné voit rouge');
  // A a libéré, Claude est réservé à B : B peut l'utiliser (vert), A ne peut pas (rouge)
  const reserved = base({ availability: 'pending', reservation: { userId: 2, name: 'B', expiresAt: 1 } });
  assert.equal(tone(reserved, 2), 'green');
  assert.equal(tone(reserved, 1), 'red');
  // Hors ligne : gris
  assert.equal(tone(busy, 1, 'reconnecting'), 'grey');
});
