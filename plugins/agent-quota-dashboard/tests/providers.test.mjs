import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

import * as registry from '../miniapp/node/providers/index.mjs';

const fast = { id: 'fast', name: 'Fast', async read() { return { id: 'fast', status: 'ok', windows: [{ remainingPercent: 42 }] }; } };

test('desktop appearance saves the number of quota rings per row and preserves existing preferences', async (t) => {
  const { writeFile, readFile } = await import('node:fs/promises');
  const { createWidgetSettings } = await import('../miniapp/node/widget-settings.mjs');
  const dataDir = await mkdtemp(join(tmpdir(), 'quota-orb-preferences-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, 'widget-settings.json');
  await writeFile(file, JSON.stringify({ theme: 'light', opacity: 91, compact: true }));
  const settings = createWidgetSettings({ dataDir });
  const server = createServer((request, response) => { void settings.handle(request, response); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await settings.dispose();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/widget-settings';
  const read = async () => (await fetch(url)).json();
  const save = (orbColumns) => fetch(url, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orbColumns }),
  });
  assert.equal((await read()).orbColumns, 4);
  const saved = await save(2);
  assert.equal(saved.status, 200);
  const next = await saved.json();
  assert.deepEqual(
    { orbColumns: next.orbColumns, theme: next.theme, opacity: next.opacity, compact: next.compact },
    { orbColumns: 2, theme: 'light', opacity: 91, compact: true },
  );
  for (const invalid of [0, 9, 1.5, '2']) assert.equal((await save(invalid)).status, 400);
  assert.equal((await read()).orbColumns, 2);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).orbColumns, 2);
});

test('a slow client times out independently and the fast client keeps its result', async () => {
  assert.equal(typeof registry.createProviderReader, 'function');
  assert.equal(registry.PROVIDER_TIMEOUT_MS, 6_000);
  const signals = [];
  const slow = { id: 'slow', name: 'Slow', read(signal) {
    assert.equal(signals.every((previous) => previous.aborted), true);
    signals.push(signal);
    return new Promise(() => {});
  } };
  const read = registry.createProviderReader({ entries: [slow, fast], timeoutMs: 25 });
  const start = Date.now();
  const snapshot = await read();
  assert.ok(Date.now() - start < 1500);
  assert.deepEqual(snapshot.providers.map(({ id, status }) => [id, status]), [['slow', 'error'], ['fast', 'ok']]);
  assert.equal(snapshot.providers[1].windows[0].remainingPercent, 42);
  assert.equal(signals.length, 2);
  assert.equal(signals.every((signal) => signal.aborted), true);
});

test('a failed quota read retries once and a signed-out provider does not retry', async () => {
  let transientCalls = 0;
  let signedOutCalls = 0;
  const read = registry.createProviderReader({
    entries: [
      { id: 'transient', name: 'Transient', async read() {
        if (++transientCalls === 1) throw new Error('transient failure');
        return { status: 'ok', windows: [{ remainingPercent: 62 }] };
      } },
      { id: 'signed-out', name: 'Signed out', async read() {
        signedOutCalls++;
        return { status: 'signed-out', windows: [] };
      } },
    ],
  });
  const { providers } = await read();
  assert.equal(transientCalls, 2);
  assert.equal(signedOutCalls, 1);
  assert.equal(providers[0].windows[0].remainingPercent, 62);
  assert.equal(providers[1].status, 'signed-out');
});

test('the MiniMax card and detail view share one retry and skip it on permanent failures', async (t) => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { readPlanQuota, readQuotaSnapshot } = await import('../miniapp/node/quota-core.mjs');
  const dataDir = await mkdtemp(join(tmpdir(), 'quota-minimax-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, 'auth'));
  await writeFile(join(dataDir, 'auth', 'auth.json'), JSON.stringify({ records: { fixture: { accessToken: 'synthetic' } } }));
  const signals = [];
  let cancelled = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    signals.push(signal);
    if (signals.length === 1) {
      return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 503 });
    }
    if (signals.length === 2) return Response.json({ op_group_id: 'fixture' });
    if (signals.length === 3) return Response.json({ model_remains: [] });
    return new Response(null, { status: signals.length === 4 ? 401 : 404 });
  });
  const card = readPlanQuota(dataDir);
  const detail = readQuotaSnapshot({ dataDir });
  const [cardResult, detailResult] = await Promise.all([card, detail]);
  assert.equal(cardResult.status, 'available');
  assert.deepEqual(detailResult.plan, cardResult);
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(cancelled, 1);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[1], signals[2]);

  assert.equal((await readPlanQuota(dataDir)).reason, 'account-unavailable');
  assert.equal(fetch.mock.callCount(), 4);
  const unavailable = await readPlanQuota(dataDir);
  assert.equal(unavailable.reason, 'quota-request-unavailable');
  assert.equal(fetch.mock.callCount(), 5);
  assert.ok(!Object.hasOwn(unavailable, 'retryable'));
});

test('OpenCode and OpenDesign do not wait for a rejected login response body', async (t) => {
  const { readOpenCode } = await import('../miniapp/node/providers/opencode.mjs');
  const { readOpenDesign } = await import('../miniapp/node/providers/opendesign.mjs');
  const keys = ['OPENCODE_API_KEY', 'OPEN_DESIGN_CONTROL_KEY'];
  const previous = keys.map((key) => process.env[key]);
  keys.forEach((key) => { process.env[key] = 'synthetic'; });
  t.after(() => keys.forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key];
    else process.env[key] = previous[i];
  }));
  let cancelled = 0;
  const mock = t.mock.method(globalThis, 'fetch', async () => (
    new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 401 })
  ));
  const read = registry.createProviderReader({
    entries: [
      { id: 'opencode', name: 'OpenCode', read: readOpenCode },
      { id: 'open-design', name: 'OpenDesign', read: readOpenDesign },
    ],
    timeoutMs: 35,
  });
  assert.deepEqual((await read()).providers.map(({ status }) => status), ['signed-out', 'signed-out']);
  assert.equal(mock.mock.callCount(), 2);
  assert.equal(cancelled, 2);
});

test('the quota reader skips permanent HTTP and field errors but retries service failures', async (t) => {
  const { readOpenDesign } = await import('../miniapp/node/providers/opendesign.mjs');
  const key = 'OPEN_DESIGN_CONTROL_KEY';
  const previous = process.env[key];
  process.env[key] = 'synthetic';
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const calls = {};
  t.mock.method(globalThis, 'fetch', async (url) => {
    const host = new URL(url).hostname;
    calls[host] = (calls[host] ?? 0) + 1;
    if (host === 'amr-api.open-design.ai') return new Response(null, { status: 404 });
    if (host === 'transient.test' && calls[host] === 1) return new Response(null, { status: 503 });
    return Response.json(host === 'transient.test' ? { remaining: 67 } : {});
  });
  const read = registry.createProviderReader({
    entries: [{ id: 'open-design', name: 'OpenDesign', read: readOpenDesign }],
    readSettings: async () => ({
      builtins: [],
      custom: ['missing-field', 'transient'].map((id) => ({
        id, name: id, url: `https://${id}.test/quota`, valuePath: 'remaining', valueType: 'remaining',
      })),
    }),
  });
  const { providers } = await read();
  assert.deepEqual(providers.map(({ status }) => status), ['error', 'error', 'ok']);
  assert.equal(providers[2].windows[0].remainingPercent, 67);
  assert.deepEqual(calls, { 'amr-api.open-design.ai': 1, 'missing-field.test': 1, 'transient.test': 2 });
  assert.ok(providers.every((provider) => !Object.hasOwn(provider, 'retryable')));
});

test('provider settings persist, skip disabled providers and refresh a running reader', async (t) => {
  assert.equal(typeof registry.createProviderReader, 'function');
  const { createProviderSettings } = await import('../miniapp/node/provider-settings.mjs');
  const dataDir = await mkdtemp(join(tmpdir(), 'quota-provider-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings = createProviderSettings(dataDir, [fast]);
  let attempts = 0;
  const second = { id: 'second', name: 'Second', async read() { attempts++; return { id: 'second', status: 'ok', windows: [] }; } };
  const fullSettings = createProviderSettings(dataDir, [fast, second]);
  const read = registry.createProviderReader({ entries: [fast, second], readSettings: fullSettings.read });
  assert.equal((await read()).providers.length, 2);
  await fullSettings.write({
    builtins: [{ id: 'fast', enabled: true, showInBar: false }, { id: 'second', enabled: false, showInBar: true }],
    custom: [],
  });
  const snapshot = await read();
  assert.deepEqual(snapshot.providers.map(({ id, showInBar }) => [id, showInBar]), [['fast', false]]);
  assert.equal(attempts, 1);
  assert.equal((await settings.read()).builtins[0].showInBar, false);
});

test('a custom HTTP provider reads a mapped percentage and zero stays zero', async (t) => {
  assert.equal(typeof registry.createProviderReader, 'function');
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ limits: [{ used: '100', reset: 420 }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const read = registry.createProviderReader({
    entries: [],
    readSettings: async () => ({
      builtins: [],
      custom: [{
        id: 'custom-sample', enabled: true, showInBar: true, name: 'Sample',
        url: 'http://127.0.0.1:' + server.address().port,
        valuePath: 'limits.0.used', valueType: 'used', resetPath: 'limits.0.reset', label: 'Weekly',
      }],
    }),
  });
  const [provider] = (await read()).providers;
  assert.equal(provider.status, 'ok');
  assert.equal(provider.windows[0].remainingPercent, 0);
  assert.equal(provider.windows[0].resetsInSeconds, 420);
});
test('partial reads return ready quotas before another provider finishes', async () => {
  let finishSlow;
  const slow = {
    id: 'slow', name: 'Slow',
    read() { return new Promise((resolve) => { finishSlow = resolve; }); },
  };
  const read = registry.createProviderReader({ entries: [slow, fast], timeoutMs: 1_000 });
  let snapshot = await read({ partial: true });
  while (!snapshot.providers.length && snapshot.pending) {
    snapshot = await read({ partial: true, after: snapshot.revision });
  }
  try {
    assert.deepEqual(snapshot.providers.map((provider) => provider.id), ['fast']);
    assert.equal(snapshot.pending, 1);
  } finally {
    finishSlow({ status: 'ok', windows: [] });
  }
  const final = await read({ partial: true, after: snapshot.revision });
  assert.deepEqual(final.providers.map((provider) => provider.id), ['slow', 'fast']);
  assert.equal(final.pending, 0);
});
test('the dashboard and MCP show fast data while a custom source is still pending', { timeout: 8_000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { mkdir } = await import('node:fs/promises');
  const { createInterface } = await import('node:readline');
  const { fileURLToPath } = await import('node:url');
  const { start } = await import('../miniapp/node/server.mjs');
  const id = 'miniapp-f8fea820-cada-44d7-bb35-b722688a455d';
  const root = await mkdtemp(join(tmpdir(), 'quota-surfaces-test-'));
  const dataDir = join(root, 'v2', 'plugin-data', 'liveboards', id);
  await mkdir(join(root, 'v2', 'sqlite'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const pluginRoot = fileURLToPath(new URL('..', import.meta.url));

  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  const mock = createServer(async (request, response) => {
    if (request.url === '/slow') await slow;
    response.end(JSON.stringify({ percent: 71 }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => { releaseSlow(); mock.closeAllConnections(); return new Promise((r) => mock.close(r)); });

  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const port = portProbe.address().port;
  await new Promise((r) => portProbe.close(r));
  const app = await start({
    pluginRoot, dataDir, listen: { host: '127.0.0.1', port },
    signal: new AbortController().signal, logger: { info() {} },
  });
  t.after(() => app.dispose());
  const base = 'http://127.0.0.1:' + port;
  assert.match(await (await fetch(base + '/dashboard')).text(), /id="provider-settings"/);

  const endpoint = base + '/api/provider-settings';
  const settings = await (await fetch(endpoint)).json();
  settings.builtins.forEach((provider) => { provider.enabled = false; });
  const mockBase = 'http://127.0.0.1:' + mock.address().port;
  settings.custom = ['slow', 'fast'].map((name) => ({
    id: 'custom-' + name, name, url: mockBase + '/' + name,
    valuePath: 'percent', valueType: 'remaining', showInBar: name === 'fast',
  }));
  const saved = await fetch(endpoint, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual((await (await fetch(endpoint)).json()).custom.map(({ id, showInBar }) => [id, showInBar]), [
    ['custom-slow', false], ['custom-fast', true],
  ]);

  const child = spawn(process.execPath, [join(pluginRoot, 'quota-server.mjs')], {
    env: { ...process.env, MINIS_MAX_DATA_DIR: root }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  await once(child, 'spawn');
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  let seq = 0;
  const mcp = async (args) => {
    const reply = once(lines, 'line');
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: 'account_quota', arguments: args },
    }) + '\n');
    const [line] = await reply;
    const response = JSON.parse(line);
    assert.equal(response.id, seq);
    assert.equal(response.error, undefined);
    return JSON.parse(response.result.content[0].text);
  };
  const http = (after) => fetch(base + '/api/providers?partial=1' + (after === undefined ? '' : '&after=' + after))
    .then((response) => response.json());
  const mcpPartial = (after) => mcp({ partial: true, after });
  async function first(read) {
    let snapshot = await read();
    while (snapshot.pending && !snapshot.providers.length) snapshot = await read(snapshot.revision);
    assert.equal(snapshot.pending, 1);
    assert.deepEqual(snapshot.configuredProviders, [
      { id: 'custom-slow', showInBar: false },
      { id: 'custom-fast', showInBar: true },
    ]);
    assert.deepEqual(snapshot.providers.map(({ id, showInBar, windows }) => [id, showInBar, windows[0].remainingPercent]),
      [['custom-fast', true, 71]]);
    return snapshot;
  }
  const [webFirst, mcpFirst] = await Promise.all([first(http), first(mcpPartial)]);
  releaseSlow();
  for (const snapshot of await Promise.all([http(webFirst.revision), mcpPartial(mcpFirst.revision)])) {
    assert.equal(snapshot.pending, 0);
    assert.deepEqual(snapshot.providers.map(({ id }) => id), ['custom-slow', 'custom-fast']);
  }
});
test('new subscription providers are opt-in and older preferences keep their selections', async (t) => {
  const { createProviderSettings } = await import('../miniapp/node/provider-settings.mjs');
  const dataDir = await mkdtemp(join(tmpdir(), 'quota-catalog-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings = createProviderSettings(dataDir, registry.PROVIDERS);
  const initial = await settings.read();
  assert.deepEqual(initial.builtins.filter((row) => !row.selected).map((row) => row.id), [
    'zhipu', 'kimi', 'gemini', 'claude-code',
  ]);
  await settings.write({ builtins: [{ id: 'minimax-code', enabled: false, showInBar: false }], custom: [] });
  const migrated = await settings.read();
  assert.deepEqual(migrated.builtins.filter((row) => row.selected).map((row) => [row.id, row.enabled]),
    [['minimax-code', false], ['codex', true], ['opencode', true], ['open-design', true]]);
  const kimi = migrated.builtins.find((row) => row.id === 'kimi');
  kimi.selected = true;
  kimi.enabled = true;
  await settings.write(migrated);
  assert.equal((await settings.read()).builtins.find((row) => row.id === 'kimi').selected, true);

  let called = false;
  const read = registry.createProviderReader({
    entries: [{ id: 'optional', name: 'Optional', selectedByDefault: false, read() { called = true; } }],
  });
  assert.deepEqual((await read()).providers, []);
  assert.equal(called, false);
});
test('saved order can move or remove MiniMax and mixes built-in and custom providers', async (t) => {
  const { createProviderSettings } = await import('../miniapp/node/provider-settings.mjs');
  const dataDir = await mkdtemp(join(tmpdir(), 'quota-order-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const specs = [...['minimax-code', 'fast', 'another'].map((id) => ({ ...fast, id, name: id }))];
  const settings = createProviderSettings(dataDir, specs);
  const saved = await settings.write({
    builtins: [],
    custom: [{ id: 'custom-example', name: 'Example', url: 'http://127.0.0.1:1', valuePath: 'percent', valueType: 'remaining' }],
    order: ['another', 'unknown', 'custom-example', 'minimax-code', 'fast', 'another'],
  });
  assert.deepEqual(saved.order, ['another', 'custom-example', 'minimax-code', 'fast']);
  const read = registry.createProviderReader({ entries: specs, readSettings: settings.read, timeoutMs: 100 });
  assert.deepEqual((await read()).providers.map(({ id }) => id), saved.order);
  saved.builtins.find(({ id }) => id === 'minimax-code').selected = false;
  await settings.write(saved);
  assert.deepEqual((await read()).providers.map(({ id }) => id), ['another', 'custom-example', 'fast']);
});

test('a refresh keeps existing results in place until the provider and its retry finish', { timeout: 1000 }, async () => {
  let resolveFast;
  const slowFailures = [];
  let started;
  const retryStarted = new Promise((resolve) => { started = resolve; });
  let rounds = 0;
  const read = registry.createProviderReader({ entries: [
    {
      id: 'slow', name: 'Slow',
      read: () => rounds === 0
        ? { status: 'ok', windows: [{ remainingPercent: 73 }] }
        : new Promise((_resolve, reject) => {
          slowFailures.push(reject);
          if (slowFailures.length === 2) started();
        }),
    },
    {
      id: 'fast', name: 'Fast',
      read: () => rounds === 0
        ? { status: 'ok', windows: [{ remainingPercent: 42 }] }
        : new Promise((resolve) => { resolveFast = resolve; }),
    },
  ] });
  await read();
  rounds++;
  const summarize = (snapshot) => snapshot.providers.map((item) => [item.id, item.status, item.windows[0]?.remainingPercent]);
  const initial = await read({ partial: true, refresh: true });
  try {
    assert.deepEqual(summarize(initial), [['slow', 'ok', 73], ['fast', 'ok', 42]]);
    resolveFast({ status: 'ok', windows: [{ remainingPercent: 32 }] });
    assert.deepEqual(summarize(await read({ partial: true, after: initial.revision })),
      [['slow', 'ok', 73], ['fast', 'ok', 32]]);
    slowFailures[0](new Error('fixture'));
    await retryStarted;
    assert.deepEqual(summarize(await read({ partial: true })), [['slow', 'ok', 73], ['fast', 'ok', 32]]);
  } finally {
    resolveFast?.({ status: 'ok', windows: [{ remainingPercent: 32 }] });
    slowFailures.at(-1)?.(new Error('fixture'));
  }
  assert.deepEqual(summarize(await read()), [['slow', 'error', undefined], ['fast', 'ok', 32]]);
});

test('subscription adapters preserve zero remaining and use the correct quota windows', async () => {
  const { claudeWindows } = await import('../miniapp/node/providers/claude-code.mjs');
  const { zhipuWindows } = await import('../miniapp/node/providers/zhipu.mjs');
  const { kimiWindows } = await import('../miniapp/node/providers/kimi.mjs');
  const { geminiWindows } = await import('../miniapp/node/providers/gemini.mjs');
  const now = Date.parse('2026-12-06T15:00:00Z');
  const resetIso = '2026-12-06T16:00:00Z';
  const reset = Date.parse(resetIso);
  const fields = (rows) => rows.map(({ durationSeconds, remainingPercent, resetsInSeconds }) =>
    [durationSeconds, remainingPercent, resetsInSeconds]);
  assert.deepEqual(fields(zhipuWindows({ data: { limits: [
    { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 100, nextResetTime: reset },
    { type: 'CREDIT_LIMIT', unit: 6, number: 1, currentValue: 25, usage: 100, nextResetTime: reset },
  ] } }, now)), [[18000, 0, 3600], [604800, 75, 3600]]);
  assert.deepEqual(fields(kimiWindows({ kind: 'ok', quota: { usages: {
    limit5h: { usedRatio: 1, resetAt: resetIso }, monthCode: { usedRatio: 0.25, resetAt: resetIso },
  } } }, now)), [[18000, 0, 3600], [2592000, 75, 3600]]);
  assert.deepEqual(fields(geminiWindows({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: resetIso }] },
    { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0.9 }] },
  ] } } }, now)), [[604800, 0, 3600]]);
  assert.deepEqual(fields(claudeWindows({
    five_hour: { used_percentage: 100, resets_at: reset / 1000 },
    seven_day: { used_percentage: 50, resets_at: now / 1000 },
  }, now)), [[18000, 0, 3600]]);
});

test('Claude statusline cache keeps only the subscription quota fields', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'quota-claude-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../miniapp/node/claude-statusline.mjs', import.meta.url))], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8',
    input: JSON.stringify({
      session_id: 'must-not-be-cached',
      rate_limits: { five_hour: { used_percentage: 37, resets_at: reset }, spend_limit: { used_usd: 2 } },
    }),
  });
  assert.equal(result.status, 0);
  const cache = JSON.parse(await readFile(join(dir, 'mcode-quota-status.json'), 'utf8'));
  assert.deepEqual(cache.rateLimits, { five_hour: { used_percentage: 37, resets_at: reset } });
  assert.deepEqual(Object.keys(cache), ['savedAt', 'rateLimits']);
});

test('Kimi device login opens the official link and polls using the local service', { timeout: 9000 }, async (t) => {
  const { writeFile } = await import('node:fs/promises');
  const { beginKimiLogin } = await import('../miniapp/node/providers/kimi.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'quota-kimi-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'kimi-mock.cjs');
  await writeFile(script, `
    const { createServer } = require('node:http');
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer fixture') {
        res.statusCode = 401;
        return res.end();
      }
      if (req.url === '/api/v1/shutdown' && req.method === 'POST') {
        res.end('{}', () => server.close(() => process.exit()));
        return;
      }
      if (req.url !== '/api/v1/oauth/login') {
        res.statusCode = 404;
        return res.end();
      }
      if (req.method === 'POST') {
        let body = '';
        for await (const part of req) body += part;
        if (body !== '{}') { res.statusCode = 400; return res.end(); }
      }
      const data = req.method === 'POST' ?
        { status: 'pending', flow_id: 'test', expires_in: 30, interval: 1,
          verification_uri_complete: 'https://auth.kimi.com/device?code=fixture' } :
        { status: 'authenticated' };
      res.end(JSON.stringify({ data }));
    });
    function listen() {
      // Avoid ports blocked by fetch even when the OS can bind to them.
      const safePort = 49152 + Math.floor(Math.random() * 16384);
      server.listen(safePort, '127.0.0.1');
    }
    server.on('error', (error) => {
      if (error.code === 'EADDRINUSE') listen();
      else throw error;
    });
    server.once('listening', () => console.log(JSON.stringify({
      origin: 'http://127.0.0.1:' + server.address().port, token: 'fixture',
    })));
    listen();
  `);
  const opened = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const result = await beginKimiLogin(controller.signal, (url) => opened.push(url), {
    file: process.execPath, args: [script], shell: false,
  });
  assert.deepEqual(opened, ['https://auth.kimi.com/device?code=fixture']);
  assert.match(result.message, /Kimi/);
  await result.done;
});

test('Kimi skips permanent service errors but retries a rate limit once', async (t) => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { readKimi } = await import('../miniapp/node/providers/kimi.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'quota-kimi-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'node_modules', '@moonshot-ai', 'kimi-code', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'kimi.js'), `
    console.log(JSON.stringify({ origin: 'http://127.0.0.1:32100', token: 'fixture' }));
    setInterval(() => {}, 1000);
  `);
  const path = process.env.PATH;
  const override = process.env.MINIMAX_AGENT_CLI_KIMI;
  process.env.PATH = [dir, path].filter(Boolean).join(delimiter);
  delete process.env.MINIMAX_AGENT_CLI_KIMI;
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    if (override !== undefined) process.env.MINIMAX_AGENT_CLI_KIMI = override;
  });
  let status = 404;
  const request = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'http://127.0.0.1:32100/api/v1/oauth/usage');
    return new Response(null, { status });
  });
  const read = registry.createProviderReader({ entries: [{ id: 'kimi', name: 'Kimi', read: readKimi }] });
  const unavailable = (await read()).providers[0];
  assert.equal(unavailable.status, 'error');
  assert.equal(request.mock.callCount(), 1);
  assert.match(unavailable.note, /404/);
  status = 429;
  assert.equal((await read({ refresh: true })).providers[0].status, 'error');
  assert.equal(request.mock.callCount(), 3);
});
