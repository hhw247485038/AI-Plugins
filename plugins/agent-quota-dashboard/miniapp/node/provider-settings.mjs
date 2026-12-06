import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const providerSettingsPath = '/api/provider-settings';
const MAX_CUSTOM_PROVIDERS = 16;

function preferences(entry) {
  return { enabled: entry?.enabled !== false, showInBar: entry?.showInBar !== false };
}

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit + 1) : '';
}

function fieldPath(value) {
  return value.length <= 160 && /^[\w-]+(?:\.[\w-]+)*$/.test(value);
}

function customProvider(entry) {
  const id = text(entry?.id, 70);
  const name = text(entry?.name, 48);
  const valuePath = text(entry?.valuePath, 160);
  const resetPath = text(entry?.resetPath, 160);
  const label = text(entry?.label, 48);
  const tokenEnv = text(entry?.tokenEnv, 64);
  const address = text(entry?.url, 2048);
  let url;
  try { url = new URL(address); } catch { return undefined; }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    !/^custom-[a-zA-Z0-9-]{1,63}$/.test(id) || !name || name.length > 48 ||
    !fieldPath(valuePath) || (resetPath && !fieldPath(resetPath)) || label.length > 48 ||
    (tokenEnv && !/^[A-Za-z_][A-Za-z_0-9]{0,63}$/.test(tokenEnv)) ||
    address.length > 2048 || url.username || url.password || url.hash ||
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    !['remaining', 'used'].includes(entry.valueType)
  ) return undefined;
  return {
    id, name, url: url.href, valuePath, resetPath, label, tokenEnv,
    valueType: entry.valueType, ...preferences(entry),
  };
}

export function createProviderSettings(dataDir, entries) {
  const file = join(dataDir, 'provider-settings.json');
  let pending = Promise.resolve();

  function normalize(input, strict) {
    if (strict && (!Array.isArray(input?.builtins) || !Array.isArray(input?.custom))) {
      throw new TypeError('配置格式错误');
    }
    const selected = new Map((Array.isArray(input?.builtins) ? input.builtins : []).map((row) => [row?.id, row]));
    const builtins = entries.map(({ id, name, selectedByDefault = true }) => ({
      id, name, selected: typeof selected.get(id)?.selected === 'boolean' ? selected.get(id).selected : selectedByDefault,
      ...preferences(selected.get(id)),
    }));
    const raw = Array.isArray(input?.custom) ? input.custom : [];
    if (strict && raw.length > MAX_CUSTOM_PROVIDERS) throw new TypeError('最多添加 16 个自定义供应商');
    const custom = [];
    const seen = new Set();
    for (const [index, row] of raw.slice(0, MAX_CUSTOM_PROVIDERS).entries()) {
      const item = customProvider(row);
      if (!item || seen.has(item.id)) {
        if (strict) throw new TypeError('自定义供应商 ' + (index + 1) + ' 的名称、接口或字段映射有误');
        continue;
      }
      seen.add(item.id);
      custom.push(item);
    }
    const ids = [...builtins.filter((row) => row.selected).map(({ id }) => id), ...custom.map(({ id }) => id)];
    const allowed = new Set(ids);
    const rawOrder = Array.isArray(input?.order) ? input.order : [];
    const order = [...new Set([...rawOrder, ...ids])].filter((id) => allowed.has(id));
    return { builtins, custom, order };
  }

  return {
    async read() {
      let input;
      try {
        input = JSON.parse(await readFile(file, 'utf8'));
      } catch (error) {
        if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      return normalize(input, false);
    },
    async write(input) {
      const value = normalize(input, true);
      const write = pending.then(async () => {
        await mkdir(dataDir, { recursive: true });
        const temporary = file + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
          await rename(temporary, file);
        } finally {
          await rm(temporary, { force: true }).catch(() => {});
        }
        return value;
      });
      pending = write.catch(() => {});
      return write;
    },
  };
}

function json(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(payload));
}

export async function serveProviderSettings(settings, request, response) {
  try {
    if (request.method === 'GET') {
      json(response, 200, await settings.read());
      return;
    }
    if (request.headers['sec-fetch-site'] === 'cross-site') {
      request.resume();
      json(response, 403, { error: '不允许跨站修改配置' });
      return;
    }
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
      request.resume();
      json(response, 415, { error: '需要 JSON 请求' });
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 64 * 1024) {
        request.resume();
        json(response, 413, { error: '配置太大' });
        return;
      }
      chunks.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    json(response, 200, await settings.write(value));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      json(response, 400, { error: error instanceof SyntaxError ? '配置不是有效的 JSON' : error.message });
    } else {
      json(response, 500, { error: '供应商配置读取或保存失败' });
    }
  }
}
