'use strict';

/** Adresses où le HTTP non chiffré est toléré (tests en local / réseau domestique). */
function isLocalHost(hostname) {
  return (
    hostname === 'localhost' ||
    /^127\./.test(hostname) ||
    /^10\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
    hostname === '[::1]'
  );
}

/** Normalise l'URL saisie : https:// par défaut, sans chemin ; refuse le HTTP sur Internet. */
function normalizeUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) throw new Error('Adresse du serveur manquante.');
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('Adresse du serveur invalide.');
  }
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) {
    throw new Error('Connexion non chiffrée refusée : utilisez une adresse en https://.');
  }
  return u.origin;
}

module.exports = { normalizeUrl, isLocalHost };
