'use strict';
/**
 * Gestion des comptes (à lancer sur le serveur) :
 *   npm run user -- add <identifiant> "<Nom affiché>"
 *   npm run user -- passwd <identifiant>
 *   npm run user -- delete <identifiant>
 *   npm run user -- list
 *   npm run user -- backup [fichier]   (copie cohérente de la base)
 * Le mot de passe est demandé de façon masquée (ou via la variable CLAUDESYNC_PASSWORD).
 */
const readline = require('node:readline');
const path = require('node:path');
const { config } = require('./config');
const { Store } = require('./db');
const { hashPassword } = require('./auth');

function askHidden(question) {
  if (process.env.CLAUDESYNC_PASSWORD) return Promise.resolve(process.env.CLAUDESYNC_PASSWORD);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.stdoutMuted = false;
    rl._writeToOutput = function (s) {
      if (rl.stdoutMuted && !s.includes(question)) rl.output.write('*');
      else rl.output.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    rl.stdoutMuted = true;
  });
}

async function askNewPassword() {
  const p1 = await askHidden('Mot de passe : ');
  if (p1.length < 10) throw new Error('Le mot de passe doit contenir au moins 10 caractères.');
  if (!process.env.CLAUDESYNC_PASSWORD) {
    const p2 = await askHidden('Confirmez : ');
    if (p1 !== p2) throw new Error('Les mots de passe ne correspondent pas.');
  }
  return p1;
}

async function main() {
  const [cmd, username, displayName] = process.argv.slice(2);
  const store = new Store(config.dbPath);
  try {
    switch (cmd) {
      case 'add': {
        if (!username || !/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
          throw new Error('Identifiant invalide (3 à 32 caractères : lettres, chiffres, . _ -).');
        }
        if (store.getUserByUsername(username)) throw new Error('Cet identifiant existe déjà.');
        const pwd = await askNewPassword();
        const id = store.createUser(username, displayName || username, hashPassword(pwd));
        console.log(`Utilisateur « ${username} » créé (id ${id}).`);
        break;
      }
      case 'passwd': {
        if (!store.getUserByUsername(username || '')) throw new Error('Utilisateur introuvable.');
        const pwd = await askNewPassword();
        store.setPassword(username, hashPassword(pwd));
        console.log('Mot de passe modifié. Les sessions existantes de cet utilisateur sont déconnectées.');
        break;
      }
      case 'delete': {
        const n = store.deleteUser(username || '');
        console.log(n ? 'Utilisateur supprimé.' : 'Utilisateur introuvable.');
        break;
      }
      case 'list': {
        console.table(store.listUsers());
        break;
      }
      case 'backup': {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
        const dest = path.resolve(username || path.join(path.dirname(config.dbPath), `claudesync-backup-${stamp}.db`));
        store.backup(dest);
        console.log(`Sauvegarde écrite : ${dest}`);
        break;
      }
      default:
        console.log('Commandes : add <id> "<Nom>" | passwd <id> | delete <id> | list | backup [fichier]');
    }
  } finally {
    store.close();
  }
}

main().catch((e) => {
  console.error('Erreur :', e.message);
  process.exit(1);
});
