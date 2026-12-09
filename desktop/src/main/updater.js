'use strict';
const { EventEmitter } = require('node:events');
const { app } = require('electron');
const log = require('./logger');

/**
 * Mises à jour automatiques depuis les Releases GitHub (electron-updater).
 *  - Windows (installateur .exe) et Linux (.AppImage) : téléchargement en arrière-plan,
 *    installation au prochain redémarrage ou sur demande.
 *  - .msi, .deb, .rpm : l'application signale la nouvelle version ; l'installation se fait
 *    avec le nouveau paquet (gestionnaire de paquets / nouvel installateur).
 *
 * Événements : 'status' ({ state, version?, percent?, message? })
 *   state ∈ idle | disabled | checking | available | downloading | ready | latest | error
 */
class Updater extends EventEmitter {
  constructor() {
    super();
    this.status = { state: 'idle' };
    this.autoUpdater = null;

    if (!app.isPackaged) return this._set({ state: 'disabled', message: 'Mode développement' });
    // electron-builder écrit resources/app-update.yml avec le dépôt GitHub utilisé à la compilation.
    const cfg = readUpdateConfig();
    if (!cfg || cfg.includes('VOTRE_COMPTE_GITHUB')) {
      return this._set({ state: 'disabled', message: 'Dépôt de mises à jour non configuré' });
    }

    try {
      ({ autoUpdater: this.autoUpdater } = require('electron-updater'));
    } catch (e) {
      log.warn('[update] electron-updater indisponible', e.message);
      return this._set({ state: 'disabled', message: 'Module de mise à jour absent' });
    }

    // Installation automatique uniquement pour les formats qui la supportent sans droits admin.
    this.canInstall = process.platform === 'win32' ? !isMsiInstall() : !!process.env.APPIMAGE;
    const au = this.autoUpdater;
    au.logger = { info: (m) => log.info('[update]', m), warn: (m) => log.warn('[update]', m), error: (m) => log.error('[update]', m), debug() {} };
    au.autoDownload = this.canInstall;
    au.autoInstallOnAppQuit = this.canInstall;

    au.on('checking-for-update', () => this._set({ state: 'checking' }));
    au.on('update-not-available', () => this._set({ state: 'latest' }));
    au.on('update-available', (info) =>
      this._set({ state: this.canInstall ? 'downloading' : 'available', version: info.version, percent: 0 })
    );
    au.on('download-progress', (p) => this._set({ ...this.status, state: 'downloading', percent: Math.round(p.percent) }));
    au.on('update-downloaded', (info) => this._set({ state: 'ready', version: info.version }));
    au.on('error', (err) => this._set({ state: 'error', message: String(err?.message || err).slice(0, 200) }));
  }

  get enabled() {
    return !!this.autoUpdater;
  }

  start() {
    if (!this.enabled) return;
    setTimeout(() => this.check(), 15_000); // laisse l'application démarrer tranquillement
    setInterval(() => this.check(), 6 * 3600 * 1000).unref();
  }

  async check() {
    if (!this.enabled) return this.status;
    try {
      await this.autoUpdater.checkForUpdates();
    } catch (e) {
      this._set({ state: 'error', message: String(e?.message || e).slice(0, 200) });
    }
    return this.status;
  }

  installNow() {
    if (this.status.state === 'ready') this.autoUpdater.quitAndInstall(false, true);
  }

  _set(status) {
    this.status = status;
    if (status.state === 'error') log.warn('[update] erreur :', status.message);
    this.emit('status', status);
  }
}

function readUpdateConfig() {
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    return fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8');
  } catch {
    return null;
  }
}

/** Détection d'une installation MSI (dossier Program Files sans désinstalleur NSIS). */
function isMsiInstall() {
  try {
    const path = require('node:path');
    const fs = require('node:fs');
    return !fs.existsSync(path.join(path.dirname(process.execPath), 'Uninstall ClaudeSync.exe'));
  } catch {
    return false;
  }
}

module.exports = { Updater };
