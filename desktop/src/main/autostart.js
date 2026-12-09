'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');

/**
 * Démarrage automatique avec le système.
 *  - Windows : clé Run du registre utilisateur (API native d'Electron).
 *  - Linux   : fichier ~/.config/autostart/claudesync.desktop (standard XDG,
 *              compris par GNOME, KDE, XFCE, Cinnamon, MATE...).
 */
const LINUX_FILE = path.join(
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
  'autostart',
  'claudesync.desktop'
);

function linuxExecLine() {
  const quote = (s) => `"${String(s).replace(/(["\\`$])/g, '\\$1')}"`;
  // AppImage : le binaire réel est dans un montage temporaire, il faut lancer le fichier .AppImage.
  if (process.env.APPIMAGE) return `${quote(process.env.APPIMAGE)} --hidden`;
  if (!app.isPackaged) return `${quote(process.execPath)} ${quote(app.getAppPath())} --hidden`;
  return `${quote(process.execPath)} --hidden`;
}

function isEnabled() {
  if (process.platform === 'linux') return fs.existsSync(LINUX_FILE);
  return app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin;
}

function setEnabled(enabled) {
  if (process.platform === 'linux') {
    if (enabled) {
      fs.mkdirSync(path.dirname(LINUX_FILE), { recursive: true });
      fs.writeFileSync(
        LINUX_FILE,
        [
          '[Desktop Entry]',
          'Type=Application',
          'Name=ClaudeSync',
          'Comment=Synchronisation de l\'accès à Claude',
          `Exec=${linuxExecLine()}`,
          'Icon=claudesync',
          'Terminal=false',
          'X-GNOME-Autostart-enabled=true',
          'X-GNOME-Autostart-Delay=5',
          '',
        ].join('\n')
      );
    } else if (fs.existsSync(LINUX_FILE)) {
      fs.unlinkSync(LINUX_FILE);
    }
    return isEnabled();
  }

  // Windows (et macOS si un jour le projet y est porté)
  app.setLoginItemSettings({
    openAtLogin: enabled,
    path: process.execPath,
    args: ['--hidden'],
  });
  return isEnabled();
}

module.exports = { isEnabled, setEnabled };
