'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');

const DEFAULTS = {
  serverUrl: '',
  username: '',
  autoStart: false,
  startHidden: true,
  notifications: true,
  closeToTray: true,
  openClaudeOnAcquire: true,
  reduceMotion: false,
  nativeFrame: false, // true = barre de titre du système au lieu de celle de l'application
  user: null,
  trayHintShown: false,
  windowBounds: null, // taille et position de la fenêtre
  encryptedToken: null, // jeton ClaudeSync chiffré (jamais de donnée de Claude)
};

/**
 * Paramètres locaux (JSON dans le dossier de données utilisateur) :
 *  - Windows : %APPDATA%\ClaudeSync\settings.json
 *  - Linux   : ~/.config/ClaudeSync/settings.json
 * Le jeton de session ClaudeSync est chiffré via le trousseau du système
 * (DPAPI sous Windows, libsecret/KWallet sous Linux).
 */
class SettingsStore {
  constructor() {
    this.file = path.join(app.getPath('userData'), 'settings.json');
    this.data = { ...DEFAULTS };
    try {
      Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {
      /* premier lancement */
    }
  }

  get(key) {
    return this.data[key];
  }

  set(patch) {
    Object.assign(this.data, patch);
    this._save();
  }

  publicSettings() {
    const { serverUrl, username, autoStart, startHidden, notifications, closeToTray, openClaudeOnAcquire, reduceMotion, nativeFrame } =
      this.data;
    return { serverUrl, username, autoStart, startHidden, notifications, closeToTray, openClaudeOnAcquire, reduceMotion, nativeFrame };
  }

  /**
   * Le jeton n'est mémorisé que si le chiffrement est réellement assuré par le système.
   * Sous Linux sans trousseau (ni GNOME Keyring, ni KWallet), Electron se rabat sur
   * « basic_text », un chiffrement avec une clé fixe : on refuse alors de mémoriser.
   */
  canPersistToken() {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      if (process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
        const backend = safeStorage.getSelectedStorageBackend();
        if (backend === 'basic_text' || backend === 'unknown') return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  keyringBackend() {
    try {
      if (process.platform === 'win32') return 'DPAPI (Windows)';
      if (typeof safeStorage.getSelectedStorageBackend === 'function') return safeStorage.getSelectedStorageBackend();
    } catch {
      /* ignoré */
    }
    return 'inconnu';
  }

  saveToken(token) {
    if (!token || !this.canPersistToken()) {
      this.set({ encryptedToken: null });
      return false;
    }
    this.set({ encryptedToken: safeStorage.encryptString(token).toString('base64') });
    return true;
  }

  loadToken() {
    const enc = this.data.encryptedToken;
    if (!enc || !this.canPersistToken()) return null;
    try {
      return safeStorage.decryptString(Buffer.from(enc, 'base64'));
    } catch {
      return null;
    }
  }

  clearToken() {
    this.set({ encryptedToken: null });
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('[settings] écriture impossible', e);
    }
  }
}

module.exports = { SettingsStore };
