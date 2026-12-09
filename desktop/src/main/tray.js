'use strict';
const path = require('node:path');
const { Tray, Menu, nativeImage } = require('electron');

const ASSETS = path.join(__dirname, '..', 'assets');
const TONES = ['brand', 'green', 'red', 'blue', 'grey'];

/**
 * Icône dans la barre système (zone de notification Windows, zone d'état Linux).
 * La couleur de l'icône est personnelle (voir computeTone dans view.js) :
 * vert / rouge / bleu / gris, et logo d'origine quand personne n'est connecté.
 *
 * Note Linux : GNOME n'affiche les icônes de la barre système qu'avec l'extension
 * « AppIndicator and KStatusNotifierItem Support » (installée par défaut sur Ubuntu).
 * KDE, XFCE, Cinnamon, MATE les affichent nativement.
 */
class AppTray {
  constructor({ onToggleWindow, onAction, onQuit }) {
    this.onToggleWindow = onToggleWindow;
    this.onAction = onAction;
    this.onQuit = onQuit;
    this.icons = {};
    for (const name of TONES) {
      this.icons[name] = nativeImage.createFromPath(path.join(ASSETS, `tray-${name}.png`));
    }
    this.tray = new Tray(this.icons.brand);
    this.tray.setToolTip('ClaudeSync');
    // Sous Linux, le clic simple n'est pas toujours transmis : le menu reste l'accès principal.
    this.tray.on('click', () => this.onToggleWindow());
    this.update({ tone: 'brand', label: 'Non connecté', actions: {} });
  }

  /**
   * @param {{tone: 'brand'|'green'|'red'|'blue'|'grey', label: string,
   *          actions: {acquire?:boolean, release?:boolean, request?:boolean, cancel?:boolean, openClaude?:boolean}}} view
   */
  update({ tone, label, actions }) {
    if (tone !== this.tone) {
      this.tone = tone;
      this.tray.setImage(this.icons[tone] || this.icons.brand);
    }
    this.tray.setToolTip(`ClaudeSync — ${label}`);
    const items = [
      { label, enabled: false },
      { type: 'separator' },
      { label: 'Ouvrir ClaudeSync', click: () => this.onToggleWindow(true) },
      { type: 'separator' },
      { label: 'Utiliser Claude', enabled: !!actions.acquire, click: () => this.onAction('acquire') },
      { label: 'Libérer Claude', enabled: !!actions.release, click: () => this.onAction('release') },
    ];
    if (actions.cancel) {
      items.push({ label: 'Annuler ma demande', click: () => this.onAction('cancel') });
    } else {
      items.push({ label: "Demander l'accès", enabled: !!actions.request, click: () => this.onAction('request') });
    }
    items.push(
      { label: 'Ouvrir claude.ai', enabled: !!actions.openClaude, click: () => this.onAction('openClaude') },
      { type: 'separator' },
      { label: 'Quitter', click: () => this.onQuit() }
    );
    this.tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  destroy() {
    this.tray.destroy();
  }
}

module.exports = { AppTray, TONES };
