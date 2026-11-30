// The registry of coding-agent clients this board reports on.
//
// Each adapter reads one client through that client's own official interface
// and returns the same shape, so a new client is one file plus one entry here.

import { setTimeout as delay } from 'node:timers/promises';
import { readCodex } from './codex.mjs';
import { readMiniMaxCode } from './minimax-code.mjs';
import { readOpenCode } from './opencode.mjs';
import { readOpenDesign } from './opendesign.mjs';

/** Every client the board knows, in the order they are shown. */
export const PROVIDERS = [
  { id: 'minimax-code', name: 'MiniMax Code', read: readMiniMaxCode },
  { id: 'codex', name: 'Codex', read: readCodex },
  { id: 'opencode', name: 'OpenCode', read: readOpenCode },
  { id: 'open-design', name: 'OpenDesign', read: readOpenDesign },
];

const RETRY_DELAYS_MS = [450, 1_250];

async function readOnce(entry) {
  try {
    return await entry.read();
  } catch (error) {
    return {
      id: entry.id,
      name: entry.name,
      status: 'error',
      plan: '',
      note: error instanceof Error ? error.message : String(error),
      source: '',
      windows: [],
      updatedAt: new Date().toISOString(),
    };
  }
}

async function readWithRetry(entry) {
  let result = await readOnce(entry);
  for (const backoff of RETRY_DELAYS_MS) {
    if (result.status !== 'error') break;
    await delay(backoff);
    result = await readOnce(entry);
  }
  return result;
}

/**
 * Every client's account quota. One failing client never hides the others:
 * its own card says what went wrong while the rest still report.
 */
export async function readProviderQuotas() {
  const providers = await Promise.all(PROVIDERS.map(readWithRetry));
  return { generatedAt: new Date().toISOString(), providers };
}
