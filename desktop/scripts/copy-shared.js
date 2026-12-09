'use strict';
// Copie le protocole commun (../shared) dans l'application avant lancement/compilation,
// pour qu'il soit inclus dans le paquet Electron.
const fs = require('node:fs');
const path = require('node:path');

const src = path.join(__dirname, '..', '..', 'shared');
const dest = path.join(__dirname, '..', 'src', 'shared');
fs.mkdirSync(dest, { recursive: true });
for (const f of fs.readdirSync(src)) {
  if (f.endsWith('.js')) fs.copyFileSync(path.join(src, f), path.join(dest, f));
}
if (require.main === module) console.log("[shared] protocole copié dans src/shared/");
