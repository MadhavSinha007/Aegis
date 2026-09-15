/** Administrator-owned sensitivity rules. This module is extension-local and never calls a
 * planner. Invalid stored data is ignored and the conservative defaults remain active. */
export type OrgSeverity = 'low' | 'high' | 'critical';
export type OrgMatcher =
  | { type: 'regex'; pattern: string; flags?: 'i' | '' }
  | { type: 'content-type'; pattern: string };
export interface OrgCategory {
  id: string;
  name: string;
  severity: OrgSeverity;
  matcher: OrgMatcher;
}
export interface OrgPolicy { version: 1; categories: OrgCategory[] }

export const ORG_POLICY_KEY = 'aegis.org-policy.v1';
const COORDINATE_PATTERN = String.raw`(?:[-+]?\d{1,2}(?:\.\d{3,})\s*[,;]\s*[-+]?\d{1,3}(?:\.\d{3,})|\d{1,3}\s*°\s*\d{1,2}\s*['′]\s*\d{1,2}(?:\.\d+)?\s*["″]?\s*[NS]\s*[,; ]+\s*\d{1,3}\s*°\s*\d{1,2}\s*['′]\s*\d{1,2}(?:\.\d+)?\s*["″]?\s*[EW])`;

export const DEFAULT_ORG_POLICY: OrgPolicy = Object.freeze({
  version: 1,
  categories: Object.freeze([
    { id: 'coordinates', name: 'Coordinates', severity: 'high',
      matcher: { type: 'regex', pattern: COORDINATE_PATTERN, flags: 'i' } },
    { id: 'images', name: 'Images', severity: 'high',
      matcher: { type: 'content-type', pattern: 'image/' } },
  ]) as unknown as OrgCategory[],
});

const safePattern = (pattern: string): boolean =>
  pattern.length > 0 && pattern.length <= 240 &&
  !/\(\?<[=!]/.test(pattern) &&
  !/(\([^)]*[+*][^)]*\))[+*{]/.test(pattern) &&
  !/\\[1-9]/.test(pattern);

function categoryOf(value: unknown): OrgCategory | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(v.id) ||
      typeof v.name !== 'string' || !v.name.trim() || v.name.length > 80 ||
      !['low', 'high', 'critical'].includes(String(v.severity)) ||
      !v.matcher || typeof v.matcher !== 'object' || Array.isArray(v.matcher)) return null;
  const m = v.matcher as Record<string, unknown>;
  let matcher: OrgMatcher;
  if (m.type === 'regex' && typeof m.pattern === 'string' && safePattern(m.pattern) &&
      (m.flags === undefined || m.flags === '' || m.flags === 'i')) {
    try { new RegExp(m.pattern, String(m.flags || '')); } catch { return null; }
    matcher = { type: 'regex', pattern: m.pattern, ...(m.flags === 'i' ? { flags: 'i' as const } : {}) };
  } else if (m.type === 'content-type' && typeof m.pattern === 'string' &&
             /^[a-z0-9.+-]+\/[a-z0-9.+*-]+$/i.test(m.pattern) && m.pattern.length <= 80) {
    matcher = { type: 'content-type', pattern: m.pattern.toLowerCase() };
  } else return null;
  return { id: v.id, name: v.name.trim(), severity: v.severity as OrgSeverity, matcher };
}

export function normalizeOrgPolicy(value: unknown): OrgPolicy {
  const categories = value && typeof value === 'object' && !Array.isArray(value) &&
    (value as Record<string, unknown>).version === 1 &&
    Array.isArray((value as Record<string, unknown>).categories)
    ? ((value as { categories: unknown[] }).categories).slice(0, 24).map(categoryOf).filter(Boolean) as OrgCategory[]
    : [];
  const byId = new Map(DEFAULT_ORG_POLICY.categories.map(c => [c.id, { ...c, matcher: { ...c.matcher } }]));
  for (const category of categories) byId.set(category.id, category);
  return { version: 1, categories: [...byId.values()] };
}

export function matchOrgText(text: string, policy: OrgPolicy): OrgCategory | null {
  const bounded = String(text).slice(0, 4000);
  for (const category of policy.categories) {
    if (category.matcher.type !== 'regex') continue;
    try {
      if (new RegExp(category.matcher.pattern, category.matcher.flags || '').test(bounded)) return category;
    } catch { /* normalized policies cannot reach this, fail closed if mutated */ }
  }
  return null;
}

export function removedContentPolicy(contentType: string, policy: OrgPolicy):
  { category: string; policy: 'remove'; severity: OrgSeverity } | null {
  const type = String(contentType).toLowerCase().slice(0, 120);
  for (const category of policy.categories) {
    if (category.matcher.type !== 'content-type') continue;
    const pattern = category.matcher.pattern.toLowerCase();
    if (pattern.endsWith('/*') ? type.startsWith(pattern.slice(0, -1)) : type.startsWith(pattern)) {
      return { category: category.id, policy: 'remove', severity: category.severity };
    }
  }
  // Images always retain the conservative default even if stored policy was incomplete.
  return type.startsWith('image/') ? { category: 'images', policy: 'remove', severity: 'high' } : null;
}

export async function loadOrgPolicy(): Promise<OrgPolicy> {
  try { return normalizeOrgPolicy((await chrome.storage.local.get(ORG_POLICY_KEY))?.[ORG_POLICY_KEY]); }
  catch { return normalizeOrgPolicy(null); }
}

export async function saveOrgPolicy(value: unknown): Promise<OrgPolicy> {
  const policy = normalizeOrgPolicy(value);
  await chrome.storage.local.set({ [ORG_POLICY_KEY]: policy });
  return policy;
}
