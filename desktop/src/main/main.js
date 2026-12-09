'use strict';
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, shell, Notification, nativeImage, screen, session: electronSession } = require('electron');
const { Events, NoticeType } = require('../shared/protocol');
const log = require('./logger');

const APP_ID = 'fr.claudesync.app';
const CLAUDE_URL = 'https://claude.ai';
const ASSETS = path.join(__dirname, '..', 'assets');
const launchedHidden = process.argv.includes('--hidden');
const smokeMode = process.argv.includes('--smoke-test');

// Le mode auto-test (CI) travaille dans un dossier temporaire pour ne jamais toucher aux vrais réglages.
if (smokeMode) app.setPath('userData', path.join(os.tmpdir(), `claudesync-smoke-${process.pid}`));
log.init(app.getPath('userData'));
log.info(`[app] démarrage v${app.getVersion()} — ${process.platform} ${os.release()} — Electron ${process.versions.electron}`);

process.on('uncaughtException', (e) => log.error('[app] exception non gérée', e));
process.on('unhandledRejection', (e) => log.error('[app] promesse rejetée', e));

// Chargés après l'initialisation du journal
const { SettingsStore } = require('./store');
const { Connection } = require('./connection');
const { AppTray } = require('./tray');
const { computeView } = require('./view');
const { Updater } = require('./updater');
const autostart = require('./autostart');

let win = null;
let tray = null;
let settings = null;
let conn = null;
let updater = null;
let auth = null; // { user, serverUrl }
let customFrame = true; // barre de titre dessinée par l'application (fixée au démarrage)
let quitting = false;
let releasedOnQuit = false;
const liveNotifications = new Set(); // évite que Windows ne perde les notifications (ramasse-miettes)

// ------------------------------------------------------------------ instance unique
if (!smokeMode && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID); // requis pour les notifications Windows
  app.whenReady().then(init).catch((e) => {
    log.error('[app] échec du démarrage', e);
    app.exit(1);
  });
}

// ------------------------------------------------------------------ initialisation
function init() {
  settings = new SettingsStore();
  settings.set({ autoStart: autostart.isEnabled() }); // aligne le réglage sur l'état réel du système
  conn = new Connection();
  updater = new Updater();

  tray = new AppTray({
    onToggleWindow: (forceShow) => (forceShow || !win?.isVisible() ? showWindow() : win.hide()),
    onAction: (name) => runAction(name).catch((e) => notify('ClaudeSync', e.message, true)),
    onQuit: () => app.quit(),
  });

  conn.on('status', pushUpdate);
  conn.on('state', pushUpdate);
  conn.on('notice', onNotice);
  conn.on('unauthorized', () => {
    logout(false);
    sendToRenderer('app:toast', { kind: 'error', message: 'Session expirée : reconnectez-vous.' });
    showWindow();
  });
  updater.on('status', (s) => {
    sendToRenderer('app:update-status', s);
    if (s.state === 'ready') notify('Mise à jour prête', `La version ${s.version} sera installée au prochain redémarrage.`);
    if (s.state === 'available') notify('Nouvelle version disponible', `ClaudeSync ${s.version} est disponible.`);
  });

  hardenSecurity();
  registerIpc();
  createWindow();

  // Reprise automatique de la session ClaudeSync enregistrée
  const token = settings.loadToken();
  const user = settings.get('user');
  const serverUrl = settings.get('serverUrl');
  if (!smokeMode && token && user && serverUrl) {
    auth = { user, serverUrl };
    try {
      conn.connect(serverUrl, token);
    } catch (e) {
      log.error('[app] reprise de session impossible', e.message);
      auth = null;
    }
  }
  pushUpdate();

  if (smokeMode) {
    require('./smoke').run({ win, tray, conn, settings, autostart, notify, doLogin, logout, runAction, currentView });
  } else {
    updater.start();
  }
}

/** Restaure la taille/position si l'écran correspondant existe toujours. */
function restoredBounds() {
  const b = settings.get('windowBounds');
  if (!b) return {};
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x >= a.x - 50 && b.y >= a.y - 50 && b.x < a.x + a.width - 100 && b.y < a.y + a.height - 100;
  });
  return visible ? b : { width: b.width, height: b.height };
}

function createWindow() {
  customFrame = !settings.get('nativeFrame');
  win = new BrowserWindow({
    width: 1240,
    height: 800,
    ...restoredBounds(),
    minWidth: 960,
    minHeight: 640,
    frame: !customFrame,
    show: false,
    title: 'ClaudeSync',
    backgroundColor: '#111214',
    autoHideMenuBar: true,
    icon: path.join(ASSETS, 'icon-brand.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.setMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    // Démarrage avec le système : on reste dans la barre système si l'utilisateur est déjà connecté.
    const stayHidden = launchedHidden && settings.get('startHidden') && auth;
    if (!stayHidden) win.show();
  });

  const saveBounds = () => {
    if (win && !win.isDestroyed() && !win.isMinimized() && !win.isMaximized()) {
      settings.set({ windowBounds: win.getBounds() });
    }
  };
  win.on('resized', saveBounds);
  win.on('moved', saveBounds);

  // État de la fenêtre pour la barre de titre personnalisée (icône agrandir/restaurer, focus)
  const sendWindowState = () =>
    sendToRenderer('app:window-state', { maximized: win.isMaximized(), focused: win.isFocused() });
  for (const ev of ['maximize', 'unmaximize', 'focus', 'blur', 'enter-full-screen', 'leave-full-screen']) {
    win.on(ev, sendWindowState);
  }
  win.webContents.on('did-finish-load', sendWindowState);

  win.webContents.on('render-process-gone', (_e, details) => {
    log.error('[app] interface plantée', details.reason);
    if (details.reason !== 'clean-exit') win.reload();
  });

  win.on('close', (e) => {
    if (!quitting && settings.get('closeToTray')) {
      e.preventDefault();
      win.hide();
      if (!settings.get('trayHintShown')) {
        notify('ClaudeSync reste actif', "L'application continue de fonctionner dans la barre système.");
        settings.set({ trayHintShown: true });
      }
    }
  });
  win.on('closed', () => {
    win = null;
    appliedTone = null; // une nouvelle fenêtre devra recevoir la couleur actuelle
  });
  win.once('ready-to-show', () => pushUpdate());
}

function showWindow() {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

app.on('window-all-closed', () => app.quit());

app.on('before-quit', (e) => {
  quitting = true;
  // Quitter l'application libère proprement la session en cours.
  if (!releasedOnQuit && conn && currentView().actions.release) {
    e.preventDefault();
    releasedOnQuit = true;
    log.info('[app] libération de la session avant de quitter');
    Promise.race([conn.call(Events.RELEASE), new Promise((r) => setTimeout(r, 1500))])
      .catch(() => {})
      .finally(() => app.quit());
  }
});

// ------------------------------------------------------------------ sécurité
function hardenSecurity() {
  // Aucune permission (caméra, micro, géolocalisation...) n'est nécessaire.
  electronSession.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  electronSession.defaultSession.setPermissionCheckHandler(() => false);
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-navigate', (ev) => ev.preventDefault());
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}

// ------------------------------------------------------------------ état et diffusion
function currentView() {
  return computeView(conn?.state, auth?.user?.id, conn?.status);
}

function buildViewModel() {
  return {
    version: app.getVersion(),
    platform: process.platform,
    auth,
    connection: { status: conn.status, detail: conn.statusDetail },
    state: conn.state,
    clockOffset: conn.clockOffset,
    view: currentView(),
    customFrame,
    settings: settings.publicSettings(),
    canPersistToken: settings.canPersistToken(),
    update: updater.status,
  };
}

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function pushUpdate() {
  const vm = buildViewModel();
  const tone = auth ? vm.view.tone : 'brand'; // logo d'origine tant que personne n'est connecté
  tray.update({ ...vm.view, tone });
  applyTaskbarTone(tone, vm.view.label);
  sendToRenderer('app:update', vm);
}

// ------------------------------------------------------------------ icône de la barre des tâches
const TONE_LABELS = { green: 'Claude disponible pour vous', red: 'Claude utilisé par un autre membre', blue: "Demande d'accès en cours", grey: 'Hors ligne' };
const toneImages = {};
let appliedTone = null;

function toneImage(kind, tone) {
  const key = `${kind}-${tone}`;
  if (!toneImages[key]) toneImages[key] = nativeImage.createFromPath(path.join(ASSETS, `${kind}-${tone}.png`));
  return toneImages[key];
}

/**
 * Colore le logo de l'application dans la barre des tâches.
 *  - Windows : icône de la fenêtre + pastille de couleur (fiable même quand l'application est épinglée)
 *  - Linux   : icône de la fenêtre (KDE, XFCE, Cinnamon, MATE… ; GNOME garde l'icône du lanceur)
 */
function applyTaskbarTone(tone, label) {
  if (!win || win.isDestroyed() || tone === appliedTone) return;
  appliedTone = tone;
  try {
    win.setIcon(toneImage('icon', tone));
    if (process.platform === 'win32') {
      if (tone === 'brand') win.setOverlayIcon(null, '');
      else win.setOverlayIcon(toneImage('overlay', tone), TONE_LABELS[tone] || label);
    }
  } catch (e) {
    log.warn('[app] icône de la barre des tâches', e.message);
  }
}

function notify(title, body, force = false) {
  if ((!force && !settings.get('notifications')) || !Notification.isSupported()) return null;
  const n = new Notification({ title, body, icon: path.join(ASSETS, 'icon.png') });
  liveNotifications.add(n);
  n.on('click', () => showWindow());
  n.on('close', () => liveNotifications.delete(n));
  n.on('failed', (_e, err) => log.warn('[notif] échec', err));
  n.show();
  setTimeout(() => liveNotifications.delete(n), 60_000);
  return n;
}

function onNotice(notice) {
  log.info(`[notice] ${notice.type}`);
  notify(notice.title, notice.body);
  sendToRenderer('app:notice', notice);
  // Une demande d'accès doit être vue : on fait clignoter la fenêtre dans la barre des tâches.
  if (notice.type === NoticeType.ACCESS_REQUESTED && win && !win.isFocused()) win.flashFrame(true);
}

// ------------------------------------------------------------------ actions
async function runAction(name, payload = {}) {
  log.info(`[action] ${name}`);
  const view = currentView();
  switch (name) {
    case 'acquire':
      await conn.call(Events.ACQUIRE);
      if (!smokeMode && settings.get('openClaudeOnAcquire') !== false) await shell.openExternal(CLAUDE_URL);
      return;
    case 'release':
      return conn.call(Events.RELEASE);
    case 'request':
      return conn.call(Events.REQUEST_ACCESS);
    case 'cancel':
      return conn.call(Events.CANCEL_REQUEST);
    case 'respond':
      return conn.call(Events.RESPOND_REQUEST, { accept: payload.accept === true });
    case 'openClaude':
      // Verrouillage applicatif : on n'ouvre Claude que pour le détenteur de la session.
      if (!view.actions.openClaude) {
        throw new Error('Claude est verrouillé : un autre utilisateur a une session active.');
      }
      return shell.openExternal(CLAUDE_URL);
    default:
      throw new Error('Action inconnue.');
  }
}

async function doLogin(serverUrl, username, password) {
  const r = await conn.login(String(serverUrl || ''), String(username || '').trim(), String(password || ''));
  auth = { user: r.user, serverUrl: r.serverUrl };
  settings.set({ serverUrl: r.serverUrl, username: r.user.username, user: r.user });
  const persisted = settings.saveToken(r.token);
  conn.connect(r.serverUrl, r.token);
  log.info(`[auth] connecté en tant que ${r.user.username} (jeton mémorisé : ${persisted})`);
  pushUpdate();
  return { persisted };
}

function logout(releaseFirst = true) {
  const doIt = () => {
    conn.disconnect();
    settings.clearToken();
    settings.set({ user: null });
    auth = null;
    log.info('[auth] déconnexion');
    pushUpdate();
  };
  if (releaseFirst && currentView().actions.release) {
    return Promise.race([conn.call(Events.RELEASE), new Promise((r) => setTimeout(r, 1500))])
      .catch(() => {})
      .finally(doIt);
  }
  doIt();
  return Promise.resolve();
}

// ------------------------------------------------------------------ IPC
const SETTING_KEYS = ['startHidden', 'notifications', 'closeToTray', 'openClaudeOnAcquire', 'reduceMotion', 'nativeFrame'];

function registerIpc() {
  /** Enregistre un canal : vérifie l'origine et renvoie { ok, data } ou { ok:false, message }. */
  const handle = (channel, fn) =>
    ipcMain.handle(channel, async (event, ...args) => {
      if (!event.senderFrame || !event.senderFrame.url.startsWith('file://')) {
        return { ok: false, message: 'Origine refusée.' };
      }
      try {
        return { ok: true, data: await fn(...args) };
      } catch (e) {
        if (!e.code) log.warn(`[ipc] ${channel} : ${e.message}`);
        return { ok: false, message: e.message, code: e.code };
      }
    });

  handle('app:get', () => buildViewModel());
  handle('auth:probe', (url) => conn.probe(String(url || '')));
  handle('auth:login', ({ serverUrl, username, password } = {}) => doLogin(serverUrl, username, password));
  handle('auth:logout', () => logout(true));
  handle('action', (name, payload) => runAction(String(name), payload || {}));

  handle('settings:set', (patch = {}) => {
    if (typeof patch.autoStart === 'boolean') {
      settings.set({ autoStart: autostart.setEnabled(patch.autoStart) });
    }
    const clean = {};
    for (const k of SETTING_KEYS) if (typeof patch[k] === 'boolean') clean[k] = patch[k];
    settings.set(clean);
    pushUpdate();
    return settings.publicSettings();
  });

  handle('history:get', () => conn.fetchJson('/api/history'));
  handle('events:get', () => conn.fetchJson('/api/events'));
  handle('stats:get', (since) => {
    const n = Math.max(0, Math.floor(Number(since) || 0));
    return conn.fetchJson(`/api/stats?since=${n}`);
  });

  handle('update:check', () => updater.check());
  handle('update:install', () => updater.installNow());

  handle('diag:get', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    os: `${process.platform} ${os.release()} (${process.arch})`,
    desktop: process.env.XDG_CURRENT_DESKTOP || null,
    keyring: settings.keyringBackend(),
    notifications: Notification.isSupported(),
    autoStart: autostart.isEnabled(),
    logs: log.dir,
  }));
  handle('diag:open-logs', () => shell.openPath(log.dir));

  handle('window:focus-handled', () => win?.flashFrame(false));

  handle('window:control', (action) => {
    if (!win) return;
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') (win.isMaximized() ? win.unmaximize() : win.maximize());
    else if (action === 'close') win.close(); // passe par la réduction dans la barre système si activée
  });

  handle('app:relaunch', () => {
    log.info('[app] redémarrage demandé');
    app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--hidden') });
    app.quit();
  });
}
