// Shared storage key/helper for the "Saved details" store (popup Autofill tab writes it;
// background.ts's autofill/chat fallback and extension/mcp-bridge.ts's MCP fill path both read
// it) -- extracted from background.ts so mcp-bridge.ts can reuse extensionProfileEntries()
// without an import cycle. Behavior is unchanged; this is the same code, same key, same
// encryption, just callable from more than one file.
import { decryptLocal } from './local-crypto';

export const PROFILE_STORE_KEY = 'aegis.sidepanel.profile';
export const PROFILE_REFS = new Set(['GIVEN_NAME_1', 'FAMILY_NAME_1', 'NAME_1', 'EMAIL_1', 'TEL_1',
  'ADDRESS_LINE1_1', 'ADDRESS_LINE2_1', 'ADDRESS_LEVEL2_1', 'ADDRESS_LEVEL1_1',
  'POSTAL_CODE_1', 'COUNTRY_NAME_1', 'ORGANIZATION_1', 'COORD_1', 'USERNAME_1', 'PASSWORD_1']);
export const CREDENTIAL_REFS = new Set(['USERNAME_1', 'PASSWORD_1']);

/** Reads + decrypts the shared saved-details store into `[ref, value]` entries. The FALLBACK
 *  every caller (popup autofill, chat's credential handoff, and MCP's execute_approved fill
 *  path) uses whenever it was not handed its own explicit entries. */
export async function extensionProfileEntries(): Promise<Array<[string, string]>> {
  const stored = (await chrome.storage.local.get(PROFILE_STORE_KEY))[PROFILE_STORE_KEY] as Record<string, string> | undefined;
  const entries: Array<[string, string]> = [];
  for (const [ref, value] of Object.entries(stored || {})) {
    if (!PROFILE_REFS.has(ref) || typeof value !== 'string' || !value) continue;
    try { entries.push([ref, CREDENTIAL_REFS.has(ref) ? await decryptLocal(value) : value]); }
    catch { /* corrupt local ciphertext is never sent or used */ }
  }
  return entries;
}
