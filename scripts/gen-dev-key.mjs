/**
 * Generate the pinned dev signing key for the unpacked extension.
 *
 * Chrome normally assigns an unpacked extension a FRESH random ID every time it's loaded
 * (or reloaded) unless the manifest carries a fixed "key" (its public key, base64 DER). This
 * key makes the ID stable across every load/rebuild, which is what lets the standalone chat
 * window's "Connect to extension" call chrome.runtime.connect(EXTENSION_ID, ...) via
 * externally_connectable with no manual setup step.
 *
 * Run once:  node scripts/gen-dev-key.mjs
 * Then rebuild (npm run build) and restart the backend. The key lives at
 * .dev-keys/extension-dev-key.pem -- gitignored, dev-only, never committed.
 */
import { generateKeyPairSync, createHash } from 'node:crypto';
import { mkdir, writeFile, stat } from 'node:fs/promises';

const KEY_PATH = '.dev-keys/extension-dev-key.pem';

try {
  await stat(KEY_PATH);
  console.log(`${KEY_PATH} already exists -- leaving it in place (delete it first to regenerate).`);
  process.exit(0);
} catch { /* doesn't exist yet -- generate one */ }

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'der' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

await mkdir('.dev-keys', { recursive: true });
await writeFile(KEY_PATH, privateKey);

const hash = createHash('sha256').update(publicKey).digest();
const id = [...hash.subarray(0, 16)].map(b => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 0xf))).join('');
await writeFile('.dev-keys/extension-id.txt', id);

console.log(`Wrote ${KEY_PATH}`);
console.log(`Extension ID will be: ${id}`);
console.log('Rebuild (npm run build) and restart the backend to pick it up.');
