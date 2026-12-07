// The OpenCode Go usage endpoint reports allowance windows without the account tier.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { clampPercent, providerShell, secondsUntil } from '../provider-cli.mjs';
import { fetchQuotaJson, isRetryableQuotaHttpStatus } from '../quota-request.mjs';
import { credentialText, readCredentials } from './credentials.mjs';

const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';

/**
 * The Console API key, in the order the client itself would find it:
 * the environment, the local credential file, then the CLI's own auth store.
 */
function readApiKey() {
  const fromEnv = (process.env.OPENCODE_API_KEY ?? process.env.OPENCODE_CONSOLE_API_KEY ?? '').trim();
  if (fromEnv) return fromEnv;

  const stored = credentialText(readCredentials(), 'opencode');
  if (stored) return stored;

  const home = process.env.USERPROFILE ?? homedir();
  const candidates = [
    join(home, '.local', 'share', 'opencode', 'auth.json'),
    join(home, '.config', 'opencode', 'auth.json'),
    join(process.env.APPDATA ?? '', 'opencode', 'auth.json'),
    join(process.env.LOCALAPPDATA ?? '', 'opencode', 'auth.json'),
  ];
  for (const path of candidates) {
    try {
      if (!existsSync(path)) continue;
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      const entry = parsed?.opencode ?? parsed?.['opencode-go'];
      const key = typeof entry?.key === 'string' ? entry.key.trim() : '';
      if (key) return key;
    } catch {
      // A malformed auth file is treated as no credential.
    }
  }
  return '';
}

export async function readOpenCode(signal) {
  const provider = providerShell('opencode', 'OpenCode', 'opencode.ai · inference/go/v1/usage');

  const key = readApiKey();
  if (!key) {
    provider.status = 'signed-out';
    provider.note = '本机没有找到 OpenCode 的 Console API Key';
    return provider;
  }

  const result = await fetchQuotaJson(USAGE_URL, key, signal);
  if (result.status === 401) {
    provider.status = 'signed-out';
    provider.note = 'OpenCode API Key 无效或已过期';
    return provider;
  }
  if (result.status === 403 || result.status === 404) {
    provider.status = 'auth-only';
    provider.note = '该凭据暂无可查询的 OpenCode Go 系列额度';
    return provider;
  }
  if (!result.ok) {
    provider.status = 'error';
    provider.note = '读取 OpenCode 额度失败（网络或服务端错误）';
    provider.retryable = isRetryableQuotaHttpStatus(result.status);
    return provider;
  }

  const usage = result.body?.usage;
  if (!usage || typeof usage !== 'object') {
    provider.status = 'error';
    provider.note = 'OpenCode 额度接口返回了无法识别的结构';
    provider.retryable = false;
    return provider;
  }

  const meters = [
    ['rolling', '5 小时窗口', 5 * 3_600],
    ['weekly', '每周窗口', 7 * 86_400],
    ['monthly', '每月窗口', 30 * 86_400],
  ];
  for (const [key2, label, durationSeconds] of meters) {
    const meter = usage[key2];
    if (!meter || typeof meter !== 'object') continue;
    const used = Number(meter.percent);
    if (!Number.isFinite(used)) continue;
    provider.windows.push({
      id: key2,
      label,
      durationSeconds,
      remainingPercent: clampPercent(100 - used),
      resetsInSeconds: secondsUntil(meter.resetsAt),
      unlimited: false,
      unknown: false,
    });
  }

  provider.status = provider.windows.length ? 'ok' : 'auth-only';
  if (!provider.windows.length) {
    provider.note = 'OpenCode 未返回可用的额度窗口';
  }
  return provider;
}
