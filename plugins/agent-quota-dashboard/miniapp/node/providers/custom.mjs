import { providerShell } from '../provider-cli.mjs';
import { isRetryableQuotaHttpStatus } from '../quota-request.mjs';

const MAX_BYTES = 1024 * 1024;

function field(data, path) {
  for (const part of path.split('.')) {
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, part)) return undefined;
    data = data[part];
  }
  if (typeof data === 'number' || (typeof data === 'string' && data.trim())) return Number(data);
  return undefined;
}

async function readJson(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new Error('额度接口返回的数据超过 1 MB');
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

export async function readCustomProvider(entry, signal) {
  const provider = providerShell(entry.id, entry.name, '自定义 JSON 接口');
  const headers = { accept: 'application/json' };
  if (entry.tokenEnv) {
    const token = process.env[entry.tokenEnv];
    if (!token) {
      provider.status = 'signed-out';
      provider.note = '未找到配置的 Bearer Token 环境变量';
      return provider;
    }
    headers.authorization = 'Bearer ' + token;
  }

  let response;
  try {
    response = await fetch(entry.url, { headers, signal, redirect: 'error' });
  } catch {
    provider.note = signal.aborted ? '读取超时，其他供应商仍可显示' : '无法连接自定义额度接口';
    return provider;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    provider.note = '额度接口返回 HTTP ' + response.status;
    if ([401, 403].includes(response.status)) provider.status = 'signed-out';
    provider.retryable = isRetryableQuotaHttpStatus(response.status);
    return provider;
  }

  let value;
  try {
    value = await readJson(response);
  } catch {
    provider.note = '额度接口未返回可读取的 JSON';
    return provider;
  }
  const percent = field(value, entry.valuePath);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    provider.note = '配置的额度字段没有返回 0 到 100 的百分比';
    provider.retryable = false;
    return provider;
  }
  const reset = entry.resetPath ? field(value, entry.resetPath) : undefined;
  provider.status = 'ok';
  provider.windows = [{
    id: 'custom',
    label: entry.label || '剩余额度',
    remainingPercent: entry.valueType === 'used' ? 100 - percent : percent,
    resetsInSeconds: Number.isFinite(reset) ? Math.max(0, Math.floor(reset)) : 0,
  }];
  return provider;
}
