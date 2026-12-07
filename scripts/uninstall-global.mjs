import { readFileSync, renameSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { globalLayout, configFingerprint } from './install-global.mjs';
import { inventory, rejectSymlinks, receiptName } from './project-install-layout.mjs';

export function uninstallGlobal(home) {
  const { dest, privateDir, parent } = globalLayout(home);
  rejectSymlinks(dest); rejectSymlinks(privateDir);
  const receipt = JSON.parse(readFileSync(join(dest, receiptName)));
  if (receipt.version !== 1 || receipt.dest !== dest || receipt.privateDir !== privateDir ||
      JSON.stringify(inventory(dest)) !== JSON.stringify(receipt.files) ||
      configFingerprint(join(privateDir, 'config.json')) !== receipt.config ||
      (statSync(privateDir).mode & 0o777) !== 0o700) throw Error('Modified installation; refusing uninstall');
  // Preserve private runtime state and credentials in quarantine, never delete them.
  const quarantine = mkdtempSync(join(resolve(parent, '..'), '.agent-team-global-uninstalled-'));
  renameSync(dest, join(quarantine, 'package'));
  try { renameSync(privateDir, join(quarantine, 'private')); }
  catch (e) { renameSync(join(quarantine, 'package'), dest); rmSync(quarantine, { recursive: true }); throw e; }
  return quarantine;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--home') throw Error('Usage: uninstall-global.mjs --home <HOME>');
    console.log(uninstallGlobal(process.argv[3]));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
