import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { findCli, providerShell, runCapture } from '../provider-cli.mjs';

export function findAntigravity() {
  const portable = findCli('agy', 'antigravity-cli');
  if (portable) return portable;
  if (process.platform === 'win32') {
    const file = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe');
    if (existsSync(file)) return { file, args: [], shell: false };
  }
}

export function geminiWindows(value, now = Date.now()) {
  const data = value?.command?.data ?? value?.data ?? value;
  if (!Array.isArray(data?.groups)) return [];
  return data.groups.flatMap((group, gi) => {
    const name = group.label || group.display_name || group.name || group.id || '';
    return (Array.isArray(group.buckets) ? group.buckets : []).flatMap((bucket, bi) => {
      if (!/gemini/i.test(name) && !/^gemini(?:-|$)/i.test(bucket?.id ?? '')) return [];
      if (bucket?.remaining_fraction === null || !String(bucket?.remaining_fraction ?? '').trim()) return [];
      const remaining = Number(bucket.remaining_fraction);
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) return [];
      const reset = Date.parse(bucket.reset_time);
      const window = typeof bucket.window === 'string' ? bucket.window : '';
      const durationSeconds = /weekly|week|7.d/i.test(window) ? 7 * 86400 :
        /5.h|five.hour/i.test(window) ? 18_000 : undefined;
      return [{
        id: 'gemini-' + gi + '-' + bi,
        label: name + (durationSeconds === 18_000 ? ' · 5 小时' : durationSeconds ? ' · 每周' : window ? ' · ' + window : ''),
        durationSeconds, remainingPercent: remaining * 100,
        resetsInSeconds: Number.isFinite(reset) ? Math.max(0, Math.floor((reset - now) / 1000)) : 0,
      }];
    });
  });
}

export async function readGemini(signal) {
  const provider = providerShell('gemini', 'Gemini', 'Google Antigravity CLI');
  const spec = findAntigravity();
  if (!spec) {
    provider.status = 'not-installed';
    provider.note = '安装并登录 Google Antigravity CLI 后可同步 Gemini 额度。';
    return provider;
  }
  const result = await runCapture(spec, ['usage', '--json'], signal);
  if (result.code === 0) {
    try {
      provider.windows = geminiWindows(JSON.parse(result.stdout.trim()));
      if (provider.windows.length) {
        provider.status = 'ok';
        return provider;
      }
    } catch {
      // Older CLI versions may not produce structured data.
    }
  }
  const loginRequired = /\b(?:not (?:signed|logged) in|unauthenticated|(?:sign[ -]?in|log[ -]?in|authentication) (?:is )?required|(?:please|must) (?:sign|log)[ -]in)\b/i;
  if (loginRequired.test(result.stdout + result.stderr)) provider.status = 'signed-out';
  else if (result.code === 0) provider.status = 'auth-only';
  provider.note = '未读到 Gemini 订阅额度，请用 Antigravity CLI 1.5.22 或更新版本登录个人 Google 账号。';
  return provider;
}
