export const PROVIDER_TIMEOUT_MS = 6_000;

export function isRetryableQuotaHttpStatus(status) {
  return status === 0 || status === 408 || status === 429 || (status >= 500 && status < 600);
}

async function attempt(read, onFailure, timeoutMs) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((resolve) => {
        timer = setTimeout(() => {
          resolve(onFailure(true));
          controller.abort();
        }, timeoutMs);
      }),
      Promise.resolve().then(() => read(controller.signal)),
    ]);
  } catch {
    return onFailure(false);
  } finally {
    clearTimeout(timer);
  }
}

export async function readQuotaWithRetry(read, { onFailure, shouldRetry, timeoutMs = PROVIDER_TIMEOUT_MS }) {
  const result = await attempt(read, onFailure, timeoutMs);
  return shouldRetry(result) ? attempt(read, onFailure, timeoutMs) : result;
}

export async function fetchQuotaJson(url, key, signal) {
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, status: response.status };
    }
    return { ok: true, status: response.status, body: await response.json() };
  } catch {
    return { ok: false, status: 0 };
  }
}
