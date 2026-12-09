'use strict';
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

/**
 * Journal de diagnostic écrit dans un fichier, avec rotation (3 fichiers de 1 Mo).
 *  - Windows : %APPDATA%\ClaudeSync\logs\claudesync.log
 *  - Linux   : ~/.config/ClaudeSync/logs/claudesync.log
 * Aucune donnée sensible n'y est écrite (ni mot de passe, ni jeton).
 */
const MAX_BYTES = 1024 * 1024;
const KEEP = 3;

let dir = null;
let file = null;

function init(userDataDir) {
  dir = path.join(userDataDir, 'logs');
  file = path.join(dir, 'claudesync.log');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    file = null;
  }
}

function rotate() {
  try {
    if (fs.statSync(file).size < MAX_BYTES) return;
  } catch {
    return;
  }
  for (let i = KEEP - 1; i >= 1; i--) {
    const from = i === 1 ? file : `${file}.${i - 1}`;
    try {
      fs.renameSync(from, `${file}.${i}`);
    } catch {
      /* fichier absent */
    }
  }
}

function write(level, args) {
  const line = `${new Date().toISOString()} [${level}] ${util.format(...args)}\n`;
  if (level === 'ERROR') process.stderr.write(line);
  else if (!process.env.CLAUDESYNC_QUIET) process.stdout.write(line);
  if (!file) return;
  try {
    rotate();
    fs.appendFileSync(file, line);
  } catch {
    /* le journal ne doit jamais faire planter l'application */
  }
}

module.exports = {
  init,
  get dir() {
    return dir;
  },
  info: (...a) => write('INFO', a),
  warn: (...a) => write('WARN', a),
  error: (...a) => write('ERROR', a),
};
