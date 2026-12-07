import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { findCli, providerShell, startProcess, stopQuotaProcess } from '../provider-cli.mjs';
import { isRetryableQuotaHttpStatus } from '../quota-request.mjs';

export function findKimi() {
  return findCli('kimi', '@moonshot-ai/kimi-code');
}

async function startKimi(signal, spec = findKimi(), startupSignal = signal) {
  if (!spec) return;
  signal.throwIfAborted();
  const child = startProcess(spec, ['web', '--json', '--host', '127.0.0.1']);
  child.stdin.on('error', () => {});
  child.stdin.end();
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const stopped = new AbortController();
  child.once('error', () => stopped.abort());
  child.once('exit', () => stopped.abort());
  let valid = false;
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.any([startupSignal, stopped.signal]) });
    const info = JSON.parse(line);
    const url = new URL(info.origin);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || typeof info.token !== 'string' || !info.token) {
      throw new Error('Invalid Kimi service startup');
    }
    valid = true;
    async function call(path, method = 'GET', requestSignal = signal, jsonBody) {
      const response = await fetch(url.origin + path, {
        method, signal: requestSignal, redirect: 'error',
        headers: {
          authorization: 'Bearer ' + info.token, accept: 'application/json',
          ...(jsonBody ? { 'content-type': 'application/json' } : {}),
        },
        body: jsonBody ? JSON.stringify(jsonBody) : undefined,
      });
      let body;
      if (response.ok) body = await response.json().catch(() => undefined);
      else void response.body?.cancel().catch(() => {});
      return { status: response.status, data: body?.data ?? body };
    }
    return {
      call,
      stop() {
        stopQuotaProcess(child, true);
      },
      async dispose() {
        if (!signal.aborted) {
          await call('/api/v1/shutdown', 'POST', AbortSignal.any([signal, AbortSignal.timeout(900)])).catch(() => {});
        }
        stopQuotaProcess(child, signal.aborted);
      },
    };
  } finally {
    lines.close();
    child.stdout.resume();
    if (!valid) stopQuotaProcess(child, true);
  }
}

const WINDOWS = [
  ['5h', 'limit5h', 'limit_5h', '5 小时', 18_000],
  ['7d', 'limit7d', 'limit_7d', '每周', 7 * 86400],
  ['month-total', 'monthTotal', 'limit_month_total', '每月总额度', 30 * 86400],
  ['month-code', 'monthCode', 'limit_month_code', '每月编程额度', 30 * 86400],
];

export function kimiWindows(value, now = Date.now()) {
  const payload = value?.data ?? value;
  const usage = payload?.quota?.usages ?? payload?.usages ?? payload;
  const counts = {
    '5h': (Array.isArray(payload?.limits) ? payload.limits : []).find((item) =>
      item.window?.duration === 300 && item.window?.timeUnit === 'TIME_UNIT_MINUTE')?.detail,
    '7d': payload?.usage,
  };
  return WINDOWS.flatMap(([id, camel, snake, label, durationSeconds]) => {
    const row = usage?.[camel] ?? usage?.[snake];
    const count = counts[id];
    const limit = Number(count?.limit);
    const remaining = count?.remaining == null
      ? (count?.used == null ? NaN : limit - Number(count.used))
      : Number(count.remaining);
    const ratio = row?.usedRatio ?? row?.used_ratio;
    const reset = Date.parse(count?.resetTime ?? row?.resetAt ?? row?.reset_time);
    let percent;
    if (limit > 0 && Number.isFinite(remaining)) percent = 100 * remaining / limit;
    else if (typeof ratio === 'number' && ratio >= 0 && ratio <= 1) percent = (1 - ratio) * 100;
    if (percent === undefined) return [];
    return [{
      id, label, durationSeconds, remainingPercent: Math.max(0, Math.min(100, percent)),
      resetsInSeconds: Number.isFinite(reset) ? Math.max(0, Math.floor((reset - now) / 1000)) : 0,
    }];
  });
}

export async function readKimi(signal) {
  const provider = providerShell('kimi', 'Kimi Code', 'Kimi Code 本机服务');
  let server;
  try {
    server = await startKimi(signal);
    if (!server) {
      provider.status = 'not-installed';
      provider.note = '安装 Kimi Code CLI 并完成网页授权后可同步。';
      return provider;
    }
    const result = await server.call('/api/v1/oauth/usage');
    provider.windows = kimiWindows(result.data);
    if (provider.windows.length) provider.status = 'ok';
    else {
      if ([401, 403].some((status) => status === result.status || status === result.data?.status)) {
        provider.status = 'signed-out';
      } else if (result.status === 200) {
        provider.status = 'auth-only';
      } else {
        provider.retryable = isRetryableQuotaHttpStatus(result.status);
        provider.note = 'Kimi 本机用量接口返回 HTTP ' + result.status;
        return provider;
      }
      provider.note = '请先授权 Kimi Code。没有可用数字时可在官网查看。';
    }
  } catch {
    provider.note = '无法读取 Kimi Code 本机用量，请确认 CLI 支持本机服务。';
  } finally {
    // Quota results should return before process cleanup so a late 401/403
    // cannot get replaced by the supplier deadline.
    server?.stop();
  }
  return provider;
}

export async function beginKimiLogin(signal, openBrowser, spec) {
  const startupSignal = AbortSignal.any([signal, AbortSignal.timeout(4500)]);
  const server = await startKimi(signal, spec, startupSignal);
  if (!server) return;
  let polling = false;
  try {
    const { data } = await server.call('/api/v1/oauth/login', 'POST', AbortSignal.any([signal, AbortSignal.timeout(10_000)]), {});
    if (data?.status === 'authenticated') {
      return { message: 'Kimi 已授权。请刷新额度。' };
    }
    if (data?.status !== 'pending' || !data.flow_id) throw new Error('Kimi 未返回授权链接。');
    const verification = new URL(data.verification_uri_complete || data.verification_uri);
    if (verification.protocol !== 'https:' || verification.username || verification.password ||
        !/^(?:[a-z0-9-]+\.)*kimi\.(?:com|ai)$/i.test(verification.hostname)) {
      throw new Error('Kimi 返回的授权域名不受支持。');
    }
    await openBrowser(verification.href);
    polling = true;
    const seconds = Math.min(900, Math.max(10, Number(data.expires_in) || 300));
    const pollSignal = AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]);
    const interval = Math.max(3000, Number(data.interval) * 1000 || 5000);
    const done = (async () => {
      try {
        const path = '/api/v1/oauth/login';
        for (;;) {
          await sleep(interval, undefined, { signal: pollSignal });
          const status = await server.call(path, 'GET', pollSignal);
          if (status.data?.status !== 'pending') break;
        }
      } catch {
        // The authorization can be cancelled or expire in the official client.
      } finally {
        await server.dispose();
      }
    })();
    const userCode = data.verification_uri_complete ? '' : String(data.user_code || '');
    return { done, message: '已打开 Kimi 授权页。完成后请刷新额度。' + (userCode ? ' 网页验证码 ' + userCode : '') };
  } finally {
    if (!polling) await server.dispose();
  }
}
