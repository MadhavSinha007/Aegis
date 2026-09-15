import { ORIGIN } from './config';

export interface SharedChatTurn { role: 'user' | 'assistant'; content: string }

/** Both interfaces use the local server's RAM-only conversation. */
export async function getSharedChatHistory(): Promise<SharedChatTurn[]> {
  const response = await fetch(`${ORIGIN}/api/conversation`, { cache: 'no-store' });
  if (!response.ok) throw new Error('Cannot load shared conversation');
  return (await response.json()).history;
}

export async function clearSharedChatHistory(): Promise<void> {
  const response = await fetch(`${ORIGIN}/api/conversation`, { method: 'DELETE' });
  if (!response.ok) throw new Error('Cannot clear shared conversation');
}
