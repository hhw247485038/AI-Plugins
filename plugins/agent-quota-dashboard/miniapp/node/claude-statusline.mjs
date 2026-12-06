// Invoked by Claude Code. Persist only subscription quota fields from its stdin JSON.
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { claudeQuotaFile, claudeWindows } from './providers/claude-code.mjs';

try {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 1024 * 1024) process.exit(0);
  }
  const snapshot = JSON.parse(input);
  const now = Date.now();
  const windows = claudeWindows(snapshot.rate_limits, now);
  if (windows.length) {
    const rateLimits = Object.fromEntries(windows.map((window) => {
      const { used_percentage, resets_at } = snapshot.rate_limits[window.id];
      return [window.id, { used_percentage, resets_at }];
    }));
    const file = claudeQuotaFile();
    const temporary = file + '.' + randomUUID() + '.tmp';
    await mkdir(dirname(file), { recursive: true });
    try {
      await writeFile(temporary, JSON.stringify({ savedAt: now, rateLimits }), { flag: 'wx', mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
    process.stdout.write(windows.map((window) => window.label + '剩余 ' + Math.round(window.remainingPercent) + '%').join(' · '));
  }
} catch {
  // Missing or expired limits are normal before the first subscribed response.
}
