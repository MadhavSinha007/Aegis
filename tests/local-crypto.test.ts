import { afterEach, describe, expect, it, vi } from 'vitest';

function stubChromeStorage() {
  const store: Record<string, unknown> = {};
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: store[key] })),
        set: vi.fn(async (obj: Record<string, unknown>) => { Object.assign(store, obj); }),
      },
    },
  });
  return store;
}

/** local-crypto.ts caches its AES key at module scope for the life of the page -- correct in
 *  the real extension (one key per install, one module instance per page load), but it means
 *  a fresh module import (vi.resetModules) is needed per test here so each test starts with NO
 *  cached key and genuinely exercises getKey()'s generate-or-load path against its OWN stub. */
async function freshModule() {
  vi.resetModules();
  return import('../extension/local-crypto');
}

afterEach(() => vi.unstubAllGlobals());

describe('local-crypto (AES-GCM at-rest encryption for USERNAME_1/PASSWORD_1)', () => {
  it('round-trips a plaintext value', async () => {
    stubChromeStorage();
    const { encryptLocal, decryptLocal } = await freshModule();
    const secret = 'tr0ub4dor&3-hunter2-do-not-leak-me';
    const encoded = await encryptLocal(secret);
    expect(await decryptLocal(encoded)).toBe(secret);
  });

  it('the encrypted form never contains the plaintext substring', async () => {
    stubChromeStorage();
    const { encryptLocal } = await freshModule();
    const secret = 'my-super-secret-password-123';
    const encoded = await encryptLocal(secret);
    expect(encoded).not.toContain(secret);
  });

  it('produces a different ciphertext each time (fresh IV), even for the same plaintext', async () => {
    stubChromeStorage();
    const { encryptLocal, decryptLocal } = await freshModule();
    const a = await encryptLocal('same-value');
    const b = await encryptLocal('same-value');
    expect(a).not.toBe(b);
    expect(await decryptLocal(a)).toBe('same-value');
    expect(await decryptLocal(b)).toBe('same-value');
  });

  it('persists the generated key to chrome.storage.local on first use, and reuses it on the next call', async () => {
    const store = stubChromeStorage();
    const { encryptLocal, decryptLocal } = await freshModule();
    const first = await encryptLocal('first');
    expect(typeof store['aegis.cred.key']).toBe('string');
    expect((store['aegis.cred.key'] as string).length).toBeGreaterThan(0);
    // A second value, same module instance -- decrypts fine using the cached key, no re-read.
    const second = await encryptLocal('second');
    expect(await decryptLocal(first)).toBe('first');
    expect(await decryptLocal(second)).toBe('second');
  });

  it('a NEW module instance loads the SAME key back from storage and can decrypt what an earlier instance wrote', async () => {
    const store = stubChromeStorage();
    const mod1 = await freshModule();
    const encoded = await mod1.encryptLocal('carried across a reload');
    vi.stubGlobal('chrome', {
      storage: { local: {
        get: vi.fn(async (key: string) => ({ [key]: store[key] })),
        set: vi.fn(async (obj: Record<string, unknown>) => { Object.assign(store, obj); }),
      } },
    });
    const mod2 = await freshModule();
    expect(await mod2.decryptLocal(encoded)).toBe('carried across a reload');
  });

  it('rejects a tampered ciphertext (GCM authentication failure)', async () => {
    stubChromeStorage();
    const { encryptLocal, decryptLocal } = await freshModule();
    const encoded = await encryptLocal('a value');
    const [iv, cipher] = encoded.split(':');
    const tampered = `${iv}:${cipher.slice(0, -2)}${cipher.slice(-2) === 'AA' ? 'BB' : 'AA'}`;
    await expect(decryptLocal(tampered)).rejects.toThrow();
  });

  it('rejects a malformed (non iv:cipher shaped) payload', async () => {
    stubChromeStorage();
    const { decryptLocal } = await freshModule();
    await expect(decryptLocal('not-a-valid-encoded-value')).rejects.toThrow('Malformed encrypted value');
  });
});
