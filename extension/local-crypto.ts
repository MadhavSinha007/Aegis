/**
 * On-device encryption for the two login-credential fields (USERNAME_1, PASSWORD_1) stored in
 * the "Your details" panel. Every OTHER detail field is stored as plain JSON (unchanged) --
 * this module exists specifically so a login credential is not sitting in chrome.storage.local
 * as plaintext. AES-GCM via WebCrypto; the key is generated once per install and never leaves
 * this device (chrome.storage.local, not synced storage). Nothing here ever crosses a network
 * boundary or reaches the planner -- this is purely at-rest protection for the local vault.
 */

const KEY_STORAGE_KEY = 'aegis.cred.key';
const IV_BYTES = 12; // AES-GCM standard nonce size

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function fromBase64(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

let cachedKey: CryptoKey | undefined;

async function getKey(): Promise<CryptoKey> {
  if (cachedKey) return cachedKey;
  const stored = await chrome.storage.local.get(KEY_STORAGE_KEY);
  const raw = stored?.[KEY_STORAGE_KEY] as string | undefined;
  if (typeof raw === 'string' && raw) {
    try {
      cachedKey = await crypto.subtle.importKey('raw', fromBase64(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
      return cachedKey;
    } catch { /* corrupt/invalid stored key -- fall through and generate a fresh one */ }
  }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const exported = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  await chrome.storage.local.set({ [KEY_STORAGE_KEY]: toBase64(exported) });
  cachedKey = key;
  return key;
}

/** Encrypts `plaintext`, returning `<iv_b64>:<ciphertext_b64>`. A fresh random IV every call. */
export async function encryptLocal(plaintext: string): Promise<string> {
  const key = await getKey();
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext)));
  return `${toBase64(iv)}:${toBase64(cipher)}`;
}

/** Reverses encryptLocal(). Throws on a malformed or tampered payload (GCM auth failure). */
export async function decryptLocal(encoded: string): Promise<string> {
  const [ivPart, cipherPart] = encoded.split(':');
  if (!ivPart || !cipherPart) throw new Error('Malformed encrypted value');
  const key = await getKey();
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(ivPart) }, key, fromBase64(cipherPart));
  return new TextDecoder().decode(plain);
}
