import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { start } from '../miniapp/node/server.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'quota-call-details-'));
  const sqlite = join(root, 'v2', 'sqlite');
  await mkdir(sqlite, { recursive: true });
  const db = new DatabaseSync(join(sqlite, 'runtime-state.sqlite'));
  db.exec(`
    CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE local_runtime_message_rows (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, msg_id TEXT, role TEXT,
      turn_id TEXT, created_at_ms INTEGER, data_json TEXT
    );
    CREATE TABLE local_runtime_token_usage (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT, ts INTEGER, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER
    );
    INSERT INTO local_runtime_sessions VALUES ('one', '会话一'), ('two', '会话二');
  `);
  const insert = db.prepare(`
    INSERT INTO local_runtime_message_rows (session_id, msg_id, role, turn_id, created_at_ms, data_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const write = (session, id, ts, data, role = 'assistant', turn = null) =>
    insert.run(session, id, role, turn, ts, typeof data === 'string' ? data : JSON.stringify(data));
  const addUsage = db.prepare(`
    INSERT INTO local_runtime_token_usage
      (session_id, turn_id, ts, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const writeUsage = (...values) => addUsage.run(...values);
  const oldRoot = process.env.MINIS_MAX_DATA_DIR;
  process.env.MINIS_MAX_DATA_DIR = root;
  t.after(() => {
    db.close();
    if (oldRoot === undefined) delete process.env.MINIS_MAX_DATA_DIR;
    else process.env.MINIS_MAX_DATA_DIR = oldRoot;
  });
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const service = await start({
    pluginRoot: fileURLToPath(new URL('..', import.meta.url)),
    dataDir: join(root, 'plugin-data'),
    listen: { host: '127.0.0.1', port },
    signal: new AbortController().signal,
    logger: { info() {} },
  });
  t.after(async () => {
    await service.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', () => assert.fail('Call details must never fetch an external service'));
  const get = (filters = {}) => originalFetch(
    'http://127.0.0.1:' + port + '/api/calls?' + new URLSearchParams({ from: 10, to: 1000, ...filters }),
  );
  return { get, write, writeUsage };
}

const flash = {
  context_usage_telemetry: { model: 'MiniMax-M3.1-Flash', providerTokens: 12500 },
  context_usage: { context_window_tokens: 200000 },
  usage: { input_tokens: 2500, output_tokens: 612, cache_read: 10000, request_duration_ms: 4201 },
  msg_content: '正文不应返回',
  authorization: 'fixture-private-value',
};

test('reads one row per recorded call and only returns local usage fields', async (t) => {
  const { get, write } = await fixture(t);
  write('one', 'call-a', 100, flash);
  write('one', 'call-b', 100, {
    context_usage_telemetry: { model: 'MiniMax-M4' },
    usage: { input_tokens: 100, cache_read: 200, cache_write: 50, context_window: 180000, output_tokens: 0 },
  });
  write('two', 'call-a', 120, flash);
  write('two', 'call-c', 80, { usage: { output_tokens: 5, request_duration_ms: 0 } });
  write('two', 'user-row', 155, flash, 'user');
  write('two', 'bad-json', 150, '{ broken fixture');
  write('two', 'no-usage', 140, { msg_content: 'unavailable' });
  write('two', 'no-counters', 130, { usage: {} });
  write('two', 'outside-range', 1000, flash);

  const response = await get({ options: 1 });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const payload = await response.json();
  assert.deepEqual(payload.rows.map(({ time, session, model }) => [time, session.title, model]), [
    [100, '会话一', 'MiniMax-M4'],
    [100, '会话一', 'MiniMax-M3.1-Flash'],
    [80, '会话二', null],
  ]);
  assert.deepEqual(payload.rows[1], {
    time: 100, session: { id: 'one', title: '会话一' }, model: 'MiniMax-M3.1-Flash',
    inputContextTokens: 12500, contextWindowTokens: 200000, cacheReadTokens: 10000,
    outputTokens: 612, durationMs: 4201,
  });
  assert.equal(payload.rows[0].inputContextTokens, 350);
  assert.equal(payload.rows[0].contextWindowTokens, 180000);
  assert.equal(payload.rows[0].outputTokens, 0);
  assert.equal(payload.rows[2].inputContextTokens, null);
  assert.equal(payload.rows[2].durationMs, 0);
  assert.equal(payload.nextCursor, null);
  assert.deepEqual(payload.options.sessions.sort((a, b) => a.id.localeCompare(b.id)), [{ id: 'one', title: '会话一' }, { id: 'two', title: '会话二' }]);
  assert.deepEqual(payload.options.models, ['MiniMax-M3.1-Flash', 'MiniMax-M4']);
  assert.doesNotMatch(JSON.stringify(payload), /正文不应返回|fixture-private-value/);
});

test('combines time, model and session filters and keeps stable pages at tied timestamps', async (t) => {
  const { get, write } = await fixture(t);
  for (let i = 0; i < 51; i++) write('one', 'call-' + i, 500, {
    ...flash, usage: { ...flash.usage, output_tokens: i },
  });
  write('two', 'other-session', 500, flash);
  write('one', 'other-model', 500, { ...flash, context_usage_telemetry: { model: 'MiniMax-M4' } });
  write('one', 'old-original', 5, flash);
  write('two', 'old-original', 500, flash);

  const filters = { from: 500, to: 501, session: 'one', model: 'MiniMax-M3.1-Flash' };
  const first = await (await get(filters)).json();
  assert.equal(first.rows.length, 50);
  assert.deepEqual(first.rows.map((row) => row.outputTokens), Array.from({ length: 50 }, (_, i) => 50 - i));
  assert.ok(first.nextCursor);
  const next = await (await get({ ...filters, before: first.nextCursor })).json();
  assert.deepEqual(next.rows.map((row) => row.outputTokens), [0]);
  assert.equal(next.nextCursor, null);
  assert.equal((await (await get({ ...filters, from: 501, to: 502 })).json()).rows.length, 0);
  assert.equal((await (await get({ ...filters, session: 'two' })).json()).rows.length, 1);
  assert.equal((await (await get({ ...filters, session: "' OR 1=1 --" })).json()).rows.length, 0);
  assert.equal((await get({ from: 500, to: 499 })).status, 400);
  assert.equal((await get({ before: 'bad' })).status, 400);
  assert.equal((await get({ from: 'Infinity' })).status, 400);
});

test('includes durable usage-only rows and reconciles counters with their recorded call metadata', async (t) => {
  const { get, write, writeUsage } = await fixture(t);
  write('one', 'linked-call', 520, flash, 'assistant', 'turn-one');
  writeUsage('one', 'turn-one', 450, 'minimax/MiniMax-M3.1-Flash', 2500, 612, 10000, 0);
  writeUsage('two', 'turn-only-usage', 480, 'minimax/MiniMax-M4', 100, 20, 200, 50);
  write('two', 'telemetry-only', 470, {
    context_usage_telemetry: { model: 'MiniMax-M4', providerTokens: 90 },
    context_usage: { context_window_tokens: 200000 },
  });
  const payload = await (await get()).json();
  assert.deepEqual(payload.rows.map(({ time, model, inputContextTokens, contextWindowTokens, durationMs }) =>
    [time, model, inputContextTokens, contextWindowTokens, durationMs]), [
    [480, 'MiniMax-M4', 350, null, null],
    [470, 'MiniMax-M4', 90, 200000, null],
    [450, 'MiniMax-M3.1-Flash', 12500, 200000, 4201],
  ]);
  assert.equal((await (await get({ from: 500, to: 530 })).json()).rows.length, 0);
});

test('does not fabricate missing counters or collapse unrelated messages that share an ID', async (t) => {
  const { get, write } = await fixture(t);
  write('one', 'same-id', 100, flash);
  write('two', 'same-id', 120, {
    context_usage_telemetry: { model: 'Different-M4', providerTokens: true },
    context_usage: { context_window_tokens: true },
    usage: { cache_read: 9, output_tokens: false, request_duration_ms: true },
  });
  const { rows } = await (await get()).json();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    time: 120, session: { id: 'two', title: '会话二' }, model: 'Different-M4',
    inputContextTokens: null, contextWindowTokens: null, cacheReadTokens: 9,
    outputTokens: null, durationMs: null,
  });
});


test('resolves constrained usage matches before partial matches in the same turn', async (t) => {
  const { get, write, writeUsage } = await fixture(t);
  const call = (model, duration, cacheWrite) => ({
    context_usage_telemetry: { model },
    usage: {
      input_tokens: 40, output_tokens: 15, cache_read: 30,
      cache_write: cacheWrite, request_duration_ms: duration,
    },
  });
  write('one', 'partial-cache', 150, call('MiniMax-M4', 50), 'assistant', 'same-turn');
  write('one', 'exact-cache', 151, call('MiniMax-M4', 61, 7), 'assistant', 'same-turn');
  writeUsage('one', 'same-turn', 7 + 80, 'minimax/MiniMax-M4', 40, 15, 30, 7);
  writeUsage('one', 'same-turn', 100, 'minimax/MiniMax-M4', 40, 15, 30, 9);
  write('two', 'partial-model', 170, call(undefined, 68, 7), 'assistant', 'second-turn');
  write('two', 'exact-model', 171, call('MiniMax-M4', 72, 7), 'assistant', 'second-turn');
  writeUsage('two', 'second-turn', 120, 'minimax/MiniMax-M4', 40, 15, 30, 7);
  writeUsage('two', 'second-turn', 121, 'minimax/MiniMax-M3.1-Flash', 40, 15, 30, 7);
  const { rows } = await (await get()).json();
  assert.deepEqual(rows.map(({ time, model, durationMs }) => [time, model, durationMs]), [
    [121, 'MiniMax-M3.1-Flash', 68],
    [120, 'MiniMax-M4', 72],
    [100, 'MiniMax-M4', 50],
    [87, 'MiniMax-M4', 61],
  ]);
});

test('keeps independently ledger-backed calls when message signatures match across sessions', async (t) => {
  const { get, write, writeUsage } = await fixture(t);
  write('one', 'shared-id', 200, flash, 'assistant', 'first-turn');
  write('two', 'shared-id', 210, flash, 'assistant', 'second-turn');
  writeUsage('one', 'first-turn', 90, 'minimax/MiniMax-M3.1-Flash', 2500, 612, 10000, 0);
  writeUsage('two', 'second-turn', 91, 'minimax/MiniMax-M3.1-Flash', 2500, 612, 10000, 0);
  const { rows } = await (await get()).json();
  assert.deepEqual(rows.map(({ session, time, durationMs }) => [session.id, time, durationMs]), [
    ['two', 91, 4201],
    ['one', 90, 4201],
  ]);
});


test('never borrows metadata from a message completed before a ledger request started', async (t) => {
  const { get, write, writeUsage } = await fixture(t);
  write('one', 'earlier', 920, flash, 'assistant', 'shared-turn');
  writeUsage('one', 'shared-turn', 940, 'minimax/MiniMax-M3.1-Flash', 2500, 612, 10000, 0);
  const { rows } = await (await get()).json();
  assert.deepEqual(rows.map(({ time, durationMs }) => [time, durationMs]), [[940, null], [920, 4201]]);
});
