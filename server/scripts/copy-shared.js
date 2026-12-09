'use strict';
// Rafraîchit la copie du protocole commun (../shared) embarquée dans le serveur.
//
// Le serveur embarque sa propre copie dans src/shared/ pour rester déployable seul
// (Railway, Docker depuis server/, etc.), où le dossier ../shared n'existe pas.
// La source de vérité reste /shared/protocol.js : ce script resynchronise la copie
// quand on travaille depuis le dépôt complet.
const fs = require('node:fs');
const path = require('node:path');

const src = path.join(__dirname, '..', '..', 'shared');
const dest = path.join(__dirname, '..', 'src', 'shared');

if (!fs.existsSync(src)) {
  // Déploiement autonome : seule la copie embarquée est disponible, rien à faire.
  if (require.main === module) console.log('[shared] ../shared absent : copie embarquée conservée.');
  process.exit(0);
}

fs.mkdirSync(dest, { recursive: true });
for (const f of fs.readdirSync(src)) {
  if (f.endsWith('.js')) fs.copyFileSync(path.join(src, f), path.join(dest, f));
}
if (require.main === module) console.log('[shared] protocole copié dans src/shared/');
