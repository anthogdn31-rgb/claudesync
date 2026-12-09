'use strict';
const path = require('node:path');

// Charge server/.env s'il existe (Node >= 21.7), sinon on garde les variables d'environnement.
try {
  process.loadEnvFile(path.join(__dirname, '..', '.env'));
} catch {
  /* pas de fichier .env : normal en Docker */
}

function int(name, def) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : def;
}

const config = {
  port: int('PORT', 3000),
  host: process.env.HOST || '0.0.0.0',
  dbPath: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'claudesync.db'),
  jwtSecret: process.env.JWT_SECRET || '',
  tokenTtl: process.env.TOKEN_TTL || '30d',
  // Libération automatique si le détenteur est déconnecté depuis plus de N secondes.
  disconnectGraceMs: int('DISCONNECT_GRACE_SECONDS', 120) * 1000,
  // Durée pendant laquelle Claude reste réservé au demandeur après libération.
  reservationMs: int('RESERVATION_SECONDS', 60) * 1000,
  // Durée maximale d'une session (0 = illimitée).
  maxSessionMs: int('MAX_SESSION_MINUTES', 0) * 60 * 1000,
  // Conservation de l'historique et du journal (jours).
  retentionDays: int('RETENTION_DAYS', 365),
  // Limite anti-spam : nombre d'actions autorisées par fenêtre de 10 s et par connexion.
  actionsPer10s: int('ACTIONS_PER_10S', 15),
  trustProxy: process.env.TRUST_PROXY !== 'false',
};

function assertRuntimeConfig() {
  if (!config.jwtSecret || config.jwtSecret.length < 32) {
    console.error(
      '[config] JWT_SECRET manquant ou trop court (32 caractères minimum).\n' +
        "Générez-en un avec : node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\""
    );
    process.exit(1);
  }
}

module.exports = { config, assertRuntimeConfig };
