/** Extension-owned routing for a user turn. This is deliberately deterministic: routing a
 * page-aware request never depends on an LLM and therefore cannot disclose page content while
 * asking a model what tool to use. */
export type ChatIntent = 'conversation' | 'inspect' | 'act' | 'navigate';

const NAVIGATE = /\b(open|visit|go\s+to|navigate\s+to|browse\s+to|launch)\b(?:\s+(?:https?:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,}|(?:the\s+)?pradan\b))/i;
// Exported: background.ts also needs this to detect a COMPOUND instruction ("open X and
// login") where the same text matches both NAVIGATE and ACT -- classifyChatIntent below still
// returns a single bucket ('navigate' wins), so the compound case is detected separately
// rather than by changing what this function returns (that would regress the existing
// pure-navigation tests, which correctly expect 'navigate' alone).
export const ACT = /\b(fill|type|enter|select|choose|check|uncheck|click|press|submit|sign\s*in|log\s*in|upload|download|book|buy|add\s+to\s+cart|send|apply)\b|\b(?:go|navigate|proceed|continue)\s+to\s+(?:the\s+)?(?:login|sign.?in|catalog|data|imagery|dataset|download|chandrayaan)\b|\buse\s+(?:(?:my|the|saved)\s+)?(?:email|name|phone|address|coordinate|details?|value)\b/i;
const PAGE_NOUN = /\b(this|current|the)\s+(page|site|website|tab|form)|\bpage\b|\bform\b|\bfields?\b/i;
const INSPECT = /\b(scan|inspect|review|analyse|analyze|summari[sz]e|read|check|find|identify|detect|show|tell)\b/i;
const CONVERSATION = /^\s*(hi|hello|hey|hiya|yo|thanks|thank you|ok|okay)[.!?\s]*$/i;

export function classifyChatIntent(text: string): ChatIntent {
  const value = String(text).trim();
  if (!value || CONVERSATION.test(value)) return 'conversation';
  if (NAVIGATE.test(value)) return 'navigate';
  if (ACT.test(value)) return 'act';
  if (PAGE_NOUN.test(value) && INSPECT.test(value)) return 'inspect';
  return 'conversation';
}

// The single navigation target right after the verb, as its own capture -- used only to
// detect and execute the DETERMINISTIC navigation half of a compound "open X and <do Y>"
// instruction. Deliberately narrow (one bare domain/URL token, no free text) so it never
// mis-extracts a URL from a longer sentence that merely mentions a site in passing.
const NAVIGATE_TARGET = /\b(?:open|visit|go\s+to|navigate\s+to|browse\s+to|launch)\s+(https?:\/\/\S+|www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+\S*|[a-z0-9-]+(?:\.[a-z0-9-]+)+\S*)/i;

export function extractNavigateTarget(text: string): string | null {
  const match = NAVIGATE_TARGET.exec(String(text));
  if (!match) return null;
  const raw = match[1].replace(/[.,;:!?)\]]+$/, '');
  return raw.includes('://') ? raw : `https://${raw}`;
}
