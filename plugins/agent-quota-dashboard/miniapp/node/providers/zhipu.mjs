import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { credentialText, readCredentials } from './credentials.mjs';
import { providerShell } from '../provider-cli.mjs';
import { isRetryableQuotaHttpStatus } from '../quota-request.mjs';

const DOMESTIC = 'https://open.bigmodel.cn';
const INTERNATIONAL = 'https://api.z.ai';

function credential() {
  const stored = readCredentials().zhipu;
  if (process.env.ZHIPU_API_KEY || credentialText(stored, 'apiKey')) {
    return [DOMESTIC, process.env.ZHIPU_API_KEY || credentialText(stored, 'apiKey')];
  }
  if (process.env.ZAI_API_KEY) return [INTERNATIONAL, process.env.ZAI_API_KEY];
  let settings;
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).env;
  } catch {
    settings = {};
  }
  const origin = process.env.ANTHROPIC_BASE_URL || settings?.ANTHROPIC_BASE_URL;
  const token = process.env.ANTHROPIC_AUTH_TOKEN || settings?.ANTHROPIC_AUTH_TOKEN;
  if (token && typeof origin === 'string') {
    for (const host of [DOMESTIC, INTERNATIONAL]) {
      if (origin === host || origin.startsWith(host + '/')) return [host, token];
    }
  }
}

export function zhipuWindows(value, now = Date.now()) {
  const limits = value?.data?.limits ?? value?.limits;
  if (!Array.isArray(limits)) return [];
  return limits.flatMap((row, index) => {
    if (!['TOKENS_LIMIT', 'CREDIT_LIMIT', 'TIME_LIMIT'].includes(row?.type)) return [];
    const percentage = Number(typeof row.percentage === 'string' && row.percentage.trim()
      ? row.percentage : typeof row.percentage === 'number' ? row.percentage : NaN);
    const total = Number(row.usage);
    const used = Number.isFinite(percentage) ? percentage :
      total > 0 && row.currentValue != null ? 100 * Number(row.currentValue) / total : NaN;
    if (!Number.isFinite(used) || used < 0) return [];
    const unit = { 3: 3600, 6: 7 * 86400 }[row.unit];
    const durationSeconds = unit && Number(row.number) > 0
      ? unit * Number(row.number)
      : row.type === 'TIME_LIMIT' ? 30 * 86400 : undefined;
    const label = durationSeconds === 18_000 ? '5 小时' :
      durationSeconds === 7 * 86400 ? '每周' :
      durationSeconds === 30 * 86400 ? '每月' : '订阅额度';
    const reset = Number(row.nextResetTime);
    return [{
      id: row.type + '-' + index, label: row.type === 'TIME_LIMIT' ? 'MCP · ' + label : label,
      durationSeconds,
      remainingPercent: Math.max(0, 100 - used),
      resetsInSeconds: reset > 0 ? Math.max(0, Math.floor((reset - now) / 1000)) : 0,
    }];
  });
}

export async function readZhipu(signal) {
  const provider = providerShell('zhipu', '智谱 GLM', 'GLM Coding Plan');
  const auth = credential();
  if (!auth) {
    provider.status = 'signed-out';
    provider.note = '可登录官网查看用量。自动同步需要本机已配置 Coding Plan 密钥。';
    return provider;
  }
  try {
    const [host, token] = auth;
    const response = await fetch(host + '/api/monitor/usage/quota/limit', {
      headers: { authorization: token, accept: 'application/json' }, redirect: 'error', signal,
    });
    if (response.ok) {
      provider.windows = zhipuWindows(await response.json());
      provider.status = provider.windows.length ? 'ok' : 'auth-only';
      if (!provider.windows.length) provider.note = '接口未返回个人订阅额度，请打开官网查看。';
    } else {
      void response.body?.cancel().catch(() => {});
      provider.status = [401, 403].includes(response.status) ? 'signed-out' : 'error';
      provider.note = 'GLM 用量接口返回 HTTP ' + response.status;
      provider.retryable = isRetryableQuotaHttpStatus(response.status);
    }
  } catch {
    provider.note = 'GLM 用量暂时无法读取。';
  }
  return provider;
}
