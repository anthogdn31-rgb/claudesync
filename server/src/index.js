'use strict';
const { config, assertRuntimeConfig } = require('./config');
const { createServer, consoleLogger: log } = require('./app');

assertRuntimeConfig();

const { server, manager, store, stop } = createServer(config);

if (store.listUsers().length === 0) {
  log.warn('[init] Aucun utilisateur. Créez-en avec : npm run user -- add <identifiant> "<Nom affiché>"');
}

// Rechargement des utilisateurs (après ajout via la CLI) sans redémarrer : kill -HUP <pid>
process.on('SIGHUP', () => {
  manager.reloadUsers();
  manager.emit('change');
  log.info('[init] Utilisateurs rechargés.');
});

server.listen(config.port, config.host, () => {
  log.info(`[init] ClaudeSync serveur prêt sur http://${config.host}:${config.port}`);
});

function shutdown() {
  log.info('[init] Arrêt en cours…');
  stop().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => log.error('[process] promesse rejetée', e));
