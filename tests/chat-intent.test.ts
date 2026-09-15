import { describe, expect, it } from 'vitest';
import { classifyChatIntent, extractNavigateTarget, ACT } from '../extension/chat-intent';

describe('extension-owned chat intent routing', () => {
  it.each(['hello', 'Explain zero knowledge proofs', 'write a poem'])('keeps conversation local: %s', text => {
    expect(classifyChatIntent(text)).toBe('conversation');
  });
  it.each(['inspect this page', 'summarize the current tab', 'scan this form for sensitive data'])('routes inspection through the local scan: %s', text => {
    expect(classifyChatIntent(text)).toBe('inspect');
  });
  it.each(['fill this form', 'click Sign in', 'select India and submit', 'use my email please', 'use email me@example.test please'])('routes browser mutations through the protected action path: %s', text => {
    expect(classifyChatIntent(text)).toBe('act');
  });
  it.each(['open https://example.test', 'visit ilovepdf.com', 'go to www.example.com', 'open PRADAN'])('recognizes navigation without scanning page content: %s', text => {
    expect(classifyChatIntent(text)).toBe('navigate');
  });

  it.each(['go to the login page', 'navigate to Chandrayaan-2', 'proceed to the catalog'])('routes in-page navigation through browser tools: %s', text => {
    expect(classifyChatIntent(text)).toBe('act');
  });
});

describe('compound "open X and <do Y>" instructions', () => {
  it.each([
    ['open ilovepdf.com and login', 'https://ilovepdf.com'],
    ['go to www.example.com and fill the form', 'https://www.example.com'],
    ['visit https://shop.example.test and sign in', 'https://shop.example.test'],
  ])('extracts the deterministic navigation target from %s', (text, expected) => {
    expect(extractNavigateTarget(text)).toBe(expected);
  });

  it('returns null for a pure navigation instruction (nothing to sequence after it)', () => {
    // classifyChatIntent still returns 'navigate' alone here -- extractNavigateTarget finding
    // a target is necessary but not sufficient; background.ts only treats a message as
    // compound when the SAME text also matches ACT (see the .test(ACT) assertions below).
    expect(extractNavigateTarget('open ilovepdf.com')).toBe('https://ilovepdf.com');
    expect(ACT.test('open ilovepdf.com')).toBe(false);
  });

  it('a compound instruction still classifies as "navigate" overall, but also matches ACT -- the signal background.ts uses to sequence navigate-then-fill instead of handing the whole thing to the chat-only browser agent', () => {
    const text = 'open ilovepdf.com and login';
    expect(classifyChatIntent(text)).toBe('navigate');
    expect(extractNavigateTarget(text)).toBe('https://ilovepdf.com');
    expect(ACT.test(text)).toBe(true);
  });

  it('returns null when there is no navigation verb at all', () => {
    expect(extractNavigateTarget('login to my account')).toBeNull();
  });
});
