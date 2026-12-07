// Uses Claude Code's own login and documented status-line data.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { findCli, providerShell, runCapture } from '../provider-cli.mjs';

export const claudeDataDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
export const claudeQuotaFile = () => join(claudeDataDir(), 'mcode-quota-status.json');
export const findClaude = () => findCli('claude', '@anthropic-ai/claude-code');

export function claudeWindows(rates, now = Date.now()) {
  return [
    ['five_hour', '5 小时', 18_000],
    ['seven_day', '每周', 7 * 86400],
  ].flatMap(([id, label, durationSeconds]) => {
    const row = rates?.[id];
    const used = row?.used_percentage;
    const reset = row?.resets_at;
    if (!Number.isFinite(used) || used < 0 || used > 100 || !Number.isFinite(reset) || reset * 1000 <= now) return [];
    return [{
      id, label, durationSeconds, remainingPercent: 100 - used,
      resetsInSeconds: Math.floor((reset * 1000 - now) / 1000),
    }];
  });
}

export async function readClaudeCode(signal) {
  const provider = providerShell('claude-code', 'Claude Code', 'Claude Code 状态栏');
  const spec = findClaude();
  if (!spec) {
    provider.status = 'not-installed';
    provider.note = '安装 Claude Code 后可从这里发起官方网页登录。';
    return provider;
  }

  const result = await runCapture(spec, ['auth', 'status', '--json'], signal);
  let info;
  try { info = JSON.parse(result.stdout.trim()); } catch {}
  if (typeof info?.loggedIn !== 'boolean') {
    provider.note = '读取 Claude Code 登录状态失败。';
    return provider;
  }
  if (!info.loggedIn) {
    provider.status = 'signed-out';
    provider.note = '请通过 Claude Code 的官方网页登录。';
    return provider;
  }
  provider.plan = info.subscriptionType || '';
  provider.status = 'auth-only';
  if (info.authMethod !== 'claude.ai') {
    provider.note = '当前 Claude Code 使用其他登录方式，没有 Claude 个人订阅额度。';
    return provider;
  }
  const now = Date.now();
  try {
    const snapshot = JSON.parse(await readFile(claudeQuotaFile(), 'utf8'));
    if (snapshot.savedAt <= now && now - snapshot.savedAt < 30 * 60_000) {
      provider.windows = claudeWindows(snapshot.rateLimits, now);
      if (provider.windows.length) {
        provider.status = 'ok';
        provider.note = '来自最近的 Claude Code 会话状态栏。';
        return provider;
      }
    }
  } catch {}
  provider.note = '启用额度同步后，Claude Code 下一次会话响应会把额度写入看板。也可在官网查看。';
  return provider;
}
