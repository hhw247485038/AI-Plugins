// Shared reader for the dashboard and the conversation status bar.

import { providerShell } from '../provider-cli.mjs';
import { PROVIDER_TIMEOUT_MS, readQuotaWithRetry } from '../quota-request.mjs';
import { readClaudeCode } from './claude-code.mjs';
import { readGemini } from './gemini.mjs';
import { readKimi } from './kimi.mjs';
import { readZhipu } from './zhipu.mjs';
import { readCodex } from './codex.mjs';
import { readCustomProvider } from './custom.mjs';
import { readMiniMaxCode } from './minimax-code.mjs';
import { readOpenCode } from './opencode.mjs';
import { readOpenDesign } from './opendesign.mjs';

export const PROVIDERS = [
  { id: 'minimax-code', name: 'MiniMax', read: readMiniMaxCode },
  { id: 'codex', name: 'Codex', read: readCodex },
  { id: 'opencode', name: 'OpenCode', read: readOpenCode },
  { id: 'open-design', name: 'OpenDesign', read: readOpenDesign },
  { id: 'zhipu', name: '智谱 GLM Coding Plan', read: readZhipu, selectedByDefault: false },
  { id: 'kimi', name: 'Kimi Code', read: readKimi, selectedByDefault: false },
  { id: 'gemini', name: 'Gemini（Antigravity）', read: readGemini, selectedByDefault: false },
  { id: 'claude-code', name: 'Claude Code', read: readClaudeCode, selectedByDefault: false },
];

export { PROVIDER_TIMEOUT_MS };

function readSupplier(entry, timeoutMs) {
  // The detailed MiniMax endpoint and the provider card share one pending read.
  if (entry.read === readMiniMaxCode) return readMiniMaxCode();
  return readQuotaWithRetry((signal) => entry.read(signal), {
    timeoutMs,
    shouldRetry: (result) => result.status === 'error' && result.retryable !== false,
    onFailure: (timedOut) => ({
      ...providerShell(entry.id, entry.name, ''),
      note: timedOut ? '读取额度超时' : '额度暂时不可用',
    }),
  });
}

function orderWindows(windows) {
  const duration = (item) => item.durationSeconds > 0 ? item.durationSeconds : Infinity;
  return [...(windows ?? [])].sort((left, right) => duration(left) - duration(right));
}

export function createProviderReader({
  entries = PROVIDERS,
  readSettings = async () => ({ builtins: [], custom: [] }),
  timeoutMs = PROVIDER_TIMEOUT_MS,
  ttlMs = 55_000,
} = {}) {
  let current;
  let revision = 0;

  function start(settings, key) {
    const builtins = new Map(settings.builtins.map((row) => [row.id, row]));
    const configured = [
      ...entries.map((entry) => ({ ...entry, ...builtins.get(entry.id) })),
      ...settings.custom.map((entry) => ({ ...entry, read: (signal) => readCustomProvider(entry, signal) })),
    ].filter((entry) => (entry.selected ?? entry.selectedByDefault ?? true) && entry.enabled !== false);
    const byId = new Map(configured.map((entry) => [entry.id, entry]));
    const order = [...new Set([...(settings.order ?? []), ...byId.keys()])];
    const ordered = order.flatMap((id) => byId.has(id) ? [byId.get(id)] : []);
    const configuredProviders = ordered.map(({ id, showInBar }) => ({ id, showInBar: showInBar !== false }));
    const records = new Map(ordered.map((entry) => {
      const source = JSON.stringify([entry.url, entry.valuePath, entry.valueType, entry.resetPath, entry.label, entry.tokenEnv]);
      const previous = current?.records.get(entry.id);
      const result = previous?.source === source && previous.result
        ? { ...previous.result, name: entry.name, showInBar: entry.showInBar !== false }
        : undefined;
      return [entry.id, { source, result }];
    }));
    const startedAt = Date.now();
    const request = { key, records, startedAt, at: startedAt, pending: ordered.length, revision: ++revision };
    let notify;

    function changed() {
      request.changed = new Promise((resolve) => { notify = resolve; });
    }
    changed();
    request.snapshot = () => ({
      revision: request.revision,
      pending: request.pending,
      generatedAt: new Date(request.at).toISOString(),
      configuredProviders,
      providers: Array.from(records.values(), (record) => record.result).filter(Boolean),
    });
    request.done = Promise.all(ordered.map(async (entry) => {
      const { retryable: _retryable, ...result } = await readSupplier(entry, timeoutMs);
      records.get(entry.id).result = {
        ...result, id: entry.id, name: entry.name,
        showInBar: entry.showInBar !== false, windows: orderWindows(result.windows),
      };
      request.pending--;
      request.revision = ++revision;
      request.at = Date.now();
      notify();
      if (request.pending) changed();
    }));
    return request;
  }

  return async function read({ refresh = false, partial = false, after } = {}) {
    const settings = await readSettings();
    const key = JSON.stringify(settings);
    if (current?.key !== key || (!current.pending && (refresh || (after === undefined && Date.now() - current.startedAt >= ttlMs)))) {
      current = start(settings, key);
    }
    const request = current;
    if (!partial) await request.done;
    else if (request.pending && after === request.revision) await request.changed;
    return request.snapshot();
  };
}
