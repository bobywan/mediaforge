// Construit un exécutable autonome (Node SEA) pour la plateforme courante.
// Prérequis : `npm run bundle` (produit dist/bundle.cjs). Utilisé par `npm run package:sea`.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const bundle = path.join(root, 'dist', 'bundle.cjs');
const blob = path.join(root, 'sea-prep.blob');
const configPath = path.join(root, 'sea-config.json');

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const outFile = path.join(root, 'bin', isWin ? 'mediaforge.exe' : 'mediaforge');

if (!existsSync(bundle)) {
  throw new Error('dist/bundle.cjs introuvable : lance `npm run bundle` d\'abord.');
}

writeFileSync(
  configPath,
  JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true }, null, 2),
);
execFileSync(process.execPath, ['--experimental-sea-config', configPath], { stdio: 'inherit' });

mkdirSync(path.dirname(outFile), { recursive: true });
copyFileSync(process.execPath, outFile);
chmodSync(outFile, 0o755);

if (isMac) execFileSync('codesign', ['--remove-signature', outFile], { stdio: 'inherit' });

const postject = path.join(root, 'node_modules', '.bin', isWin ? 'postject.cmd' : 'postject');
const args = [
  outFile,
  'NODE_SEA_BLOB',
  blob,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
];
if (isMac) args.push('--macho-segment-name', 'NODE_SEA');
execFileSync(postject, args, { stdio: 'inherit', shell: isWin });

if (isMac) execFileSync('codesign', ['--sign', '-', outFile], { stdio: 'inherit' });

console.log(`\nExécutable créé : ${path.relative(root, outFile)}`);
console.log('L\'interface web est lue depuis ./public (ou PUBLIC_DIR) : place ce dossier à côté de l\'exécutable.');
