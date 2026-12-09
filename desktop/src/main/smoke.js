'use strict';
/**
 * Auto-test de l'application réelle (utilisé par la CI sur Windows et Linux) :
 *   ClaudeSync --smoke-test
 *
 * Vérifie, dans l'application compilée elle-même : fenêtre + interface, pont preload,
 * barre système, notifications, démarrage automatique, trousseau, et — si un serveur
 * est fourni — le parcours complet connexion → prise → libération.
 *
 * Variables d'environnement :
 *   CLAUDESYNC_SMOKE_REPORT  chemin du rapport JSON à écrire
 *   CLAUDESYNC_SMOKE_SERVER  (optionnel) URL d'un serveur de test
 *   CLAUDESYNC_SMOKE_USER / CLAUDESYNC_SMOKE_PASS  identifiants de test
 */
const fs = require('node:fs');
const { app, Notification, safeStorage } = require('electron');
const log = require('./logger');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn, timeout = 15_000, step = 100) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}

async function run(ctx) {
  const results = [];
  const check = async (name, fn, { optional = false } = {}) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail ?? null });
      log.info(`[smoke] OK   ${name}${detail != null ? ` (${JSON.stringify(detail)})` : ''}`);
    } catch (e) {
      results.push({ name, ok: optional, optional, error: e.message });
      log[optional ? 'warn' : 'error'](`[smoke] ${optional ? 'WARN' : 'FAIL'} ${name} : ${e.message}`);
    }
  };
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  const js = (code) => ctx.win.webContents.executeJavaScript(code, true);

  const watchdog = setTimeout(() => finish(results, 'délai global dépassé'), 120_000);

  await check('interface chargée', async () => {
    if (ctx.win.webContents.isLoading()) {
      await new Promise((r) => ctx.win.webContents.once('did-finish-load', r));
    }
    assert(await waitUntil(() => js("document.readyState === 'complete'")), 'page non chargée');
  });

  await check('pont preload sécurisé', async () => {
    assert((await js("typeof window.claudeSync?.get === 'function'")) === true, 'API absente');
    assert((await js("typeof window.require === 'undefined' && typeof window.process === 'undefined'")) === true, 'Node exposé à la page');
  });

  await check("écran de connexion affiché", async () => {
    assert(await waitUntil(() => js("!document.getElementById('view-login').classList.contains('hidden')")), 'écran invisible');
  });

  await check('barre de titre et contrôles de fenêtre', async () => {
    const shown = await js("getComputedStyle(document.getElementById('titlebar')).display !== 'none'");
    const native = ctx.settings.get('nativeFrame');
    assert(shown === !native, 'barre de titre incohérente avec le réglage');
    assert((await js("typeof window.claudeSync.windowControl === 'function'")) === true, 'contrôles absents');
    return { custom: !native };
  });

  await check('barre système', async () => {
    assert(ctx.tray?.tray && !ctx.tray.tray.isDestroyed(), 'icône absente');
    for (const tone of ['green', 'red', 'blue', 'grey', 'brand']) {
      ctx.tray.update({ tone, label: tone, actions: {} });
    }
    return { bounds: ctx.tray.tray.getBounds?.() ?? null };
  });

  await check('icône colorée de la barre des tâches', async () => {
    const { nativeImage } = require('electron');
    const path = require('node:path');
    for (const tone of ['brand', 'green', 'red', 'blue', 'grey']) {
      const img = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', `icon-${tone}.png`));
      assert(!img.isEmpty(), `icône ${tone} introuvable`);
    }
    ctx.win.setIcon(nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon-green.png')));
    if (process.platform === 'win32') {
      ctx.win.setOverlayIcon(nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'overlay-red.png')), 'test');
      ctx.win.setOverlayIcon(null, '');
    }
  });

  await check('notifications', async () => {
    const supported = Notification.isSupported();
    if (supported) ctx.notify('ClaudeSync', 'Auto-test des notifications', true);
    return { supported };
  }, { optional: process.platform === 'linux' }); // pas de serveur de notifications sur une CI Linux sans bureau

  await check('démarrage automatique', async () => {
    const before = ctx.autostart.isEnabled();
    assert(ctx.autostart.setEnabled(true) === true, 'activation impossible');
    assert(ctx.autostart.setEnabled(false) === false, 'désactivation impossible');
    if (before) ctx.autostart.setEnabled(true);
    return { restored: before };
  });

  await check('trousseau système', async () => {
    const available = safeStorage.isEncryptionAvailable();
    if (available) {
      const back = safeStorage.decryptString(safeStorage.encryptString('test'));
      assert(back === 'test', 'chiffrement incohérent');
    }
    return { available, backend: ctx.settings.keyringBackend(), persist: ctx.settings.canPersistToken() };
  }, { optional: process.platform === 'linux' });

  const server = process.env.CLAUDESYNC_SMOKE_SERVER;
  if (server) {
    await check('connexion au serveur', async () => {
      await ctx.doLogin(server, process.env.CLAUDESYNC_SMOKE_USER, process.env.CLAUDESYNC_SMOKE_PASS);
      assert(await waitUntil(() => ctx.conn.status === 'connected' && ctx.conn.state), 'pas de connexion temps réel');
    });
    await check('tableau de bord affiché', async () => {
      assert(await waitUntil(() => js("!document.getElementById('view-main').classList.contains('hidden')")), 'tableau de bord invisible');
      assert(await waitUntil(() => js("document.getElementById('hero').dataset.state === 'free'")), 'indicateur non vert');
    });
    await check('prise de Claude', async () => {
      await ctx.runAction('acquire');
      assert(await waitUntil(() => ctx.currentView().actions.release), 'session non obtenue');
      assert(
        await waitUntil(() => js("document.getElementById('hero-title').textContent === 'Vous utilisez Claude'")),
        "l'interface n'affiche pas la session"
      );
    });
    await check('libération de Claude', async () => {
      await ctx.runAction('release');
      assert(await waitUntil(() => ctx.currentView().actions.acquire), 'session non libérée');
    });
    await check('déconnexion', async () => {
      await ctx.logout(false);
      assert(await waitUntil(() => js("!document.getElementById('view-login').classList.contains('hidden')")), "retour à l'écran de connexion absent");
    });
  }

  clearTimeout(watchdog);
  finish(results);
}

function finish(results, fatal) {
  const failed = results.filter((r) => !r.ok);
  const report = {
    ok: !fatal && failed.length === 0,
    fatal: fatal || null,
    platform: process.platform,
    electron: process.versions.electron,
    version: app.getVersion(),
    results,
  };
  const out = process.env.CLAUDESYNC_SMOKE_REPORT;
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
  log.info(`[smoke] terminé : ${report.ok ? 'SUCCÈS' : 'ÉCHEC'} (${results.length - failed.length}/${results.length})`);
  app.exit(report.ok ? 0 : 1);
}

module.exports = { run };
