import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runtimeDataDir, sqlitePath } from './quota-core.mjs';

const PAGE_SIZE = 50;
const KEY_LIMIT = 512;
const MAX_DATE = 8_640_000_000_000_000;

// Read whole turns touching the range so starts and completions can be
// reconciled even when they are on opposite sides of the selected boundary.
const TURN_SCOPE = `WITH turns AS MATERIALIZED (
  SELECT session_id, turn_id FROM local_runtime_token_usage
  WHERE ts >= $from AND ts < $to AND turn_id IS NOT NULL
  UNION
  SELECT session_id, turn_id FROM local_runtime_message_rows
  WHERE role = 'assistant' AND created_at_ms >= $from AND created_at_ms < $to
    AND turn_id IS NOT NULL
)`;

const MESSAGE_FIELDS = {
  provider_input: '$.context_usage_telemetry.providerTokens',
  input_tokens: '$.usage.input_tokens',
  output_tokens: '$.usage.output_tokens',
  cache_read: '$.usage.cache_read',
  cache_write: '$.usage.cache_write',
  total_tokens: '$.usage.total_tokens',
  context_window: '$.context_usage.context_window_tokens',
  usage_window: '$.usage.context_window',
  duration_ms: '$.usage.request_duration_ms',
};

function readJsonField(path, types) {
  const list = types.map((type) => "'" + type + "'").join(', ');
  return `CASE WHEN json_type(m.data_json, '${path}') IN (${list})
    THEN json_extract(m.data_json, '${path}') END`;
}

const MESSAGE_SOURCE = `${TURN_SCOPE}, candidate_ids AS MATERIALIZED (
  SELECT DISTINCT m.msg_id
  FROM local_runtime_message_rows m
  LEFT JOIN turns t ON t.session_id = m.session_id AND t.turn_id = m.turn_id
  WHERE m.role = 'assistant' AND m.msg_id IS NOT NULL AND m.msg_id <> ''
    AND ((m.created_at_ms >= $from AND m.created_at_ms < $to) OR t.turn_id IS NOT NULL)
), candidate_rows AS MATERIALIZED (
  SELECT m.id, m.session_id, m.turn_id, m.msg_id, m.created_at_ms, m.data_json
  FROM local_runtime_message_rows m
  LEFT JOIN turns t ON t.session_id = m.session_id AND t.turn_id = m.turn_id
  LEFT JOIN candidate_ids c ON c.msg_id = m.msg_id
  WHERE m.role = 'assistant' AND json_valid(m.data_json)
    AND ((m.created_at_ms >= $from AND m.created_at_ms < $to) OR t.turn_id IS NOT NULL OR c.msg_id IS NOT NULL)
)
SELECT m.id, m.session_id, m.turn_id, m.msg_id, m.created_at_ms AS time, s.title AS session_title,
  coalesce(
    nullif(trim(${readJsonField('$.context_usage_telemetry.model', ['text'])}), ''),
    nullif(trim(${readJsonField('$.model', ['text'])}), '')
  ) AS model,
  ${Object.entries(MESSAGE_FIELDS).map(([key, path]) =>
    readJsonField(path, ['integer', 'real']) + ' AS ' + key).join(',\n  ')}
FROM candidate_rows m
LEFT JOIN local_runtime_sessions s ON s.session_id = m.session_id
ORDER BY m.id`;

const TOKEN_SOURCE = `${TURN_SCOPE}
SELECT u.id, u.session_id, u.turn_id, u.ts AS time, s.title AS session_title,
  u.model, u.input_tokens, u.output_tokens,
  u.cache_read_tokens AS cache_read, u.cache_write_tokens AS cache_write
FROM local_runtime_token_usage u
LEFT JOIN turns t ON t.session_id = u.session_id AND t.turn_id = u.turn_id
LEFT JOIN local_runtime_sessions s ON s.session_id = u.session_id
WHERE (u.ts >= $from AND u.ts < $to) OR t.turn_id IS NOT NULL
ORDER BY u.ts, u.id`;

function readInteger(value, maximum = MAX_DATE) {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number <= maximum ? number : undefined;
}

export function parseCallQuery(query) {
  const from = readInteger(query.get('from'));
  const to = readInteger(query.get('to'));
  if (from === undefined || to === undefined || from >= to) return undefined;
  const session = query.get('session') || null;
  const model = query.get('model') || null;
  if (session?.length > KEY_LIMIT || model?.length > KEY_LIMIT) return undefined;

  let before = null;
  if (query.has('before')) {
    const cursor = /^(\d+):([mu]):(\d+)$/.exec(query.get('before') ?? '');
    if (!cursor) return undefined;
    const time = readInteger(cursor[1]);
    const id = readInteger(cursor[3], Number.MAX_SAFE_INTEGER);
    if (time === undefined || time < from || time >= to || !id) return undefined;
    before = { time, source: cursor[2], id };
  }
  return { from, to, session, model, before, includeOptions: query.get('options') === '1' };
}

function nonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function sessionOf(row) {
  return { id: row.session_id, title: row.session_title?.trim() || null };
}

function displayModel(model) {
  return model?.trim().replace(/^minimax\//i, '') || null;
}

function projectCall(row) {
  const freshInput = nonNegative(row.input_tokens);
  const cacheRead = nonNegative(row.cache_read);
  const inputFromUsage = freshInput === null ? null
    : freshInput + (cacheRead ?? 0) + (nonNegative(row.cache_write) ?? 0);
  return {
    time: row.time,
    session: sessionOf(row),
    model: displayModel(row.model),
    inputContextTokens: nonNegative(row.provider_input) ?? inputFromUsage,
    contextWindowTokens: nonNegative(row.context_window) || nonNegative(row.usage_window) || null,
    cacheReadTokens: cacheRead,
    outputTokens: nonNegative(row.output_tokens),
    durationMs: nonNegative(row.duration_ms),
  };
}

function messageIdentity(row) {
  return JSON.stringify([row.msg_id, row.model, ...Object.keys(MESSAGE_FIELDS).map((key) => row[key])]);
}

function countersKey(row) {
  if (!row.turn_id || nonNegative(row.input_tokens) === null || nonNegative(row.output_tokens) === null) return null;
  return JSON.stringify([row.session_id, row.turn_id, row.input_tokens, row.output_tokens, row.cache_read ?? 0]);
}

function modelsAgree(usage, message) {
  if (!usage.model || !message.model) return true;
  const source = usage.model.toLowerCase();
  const recorded = message.model.toLowerCase();
  return source === recorded || source.endsWith('/' + recorded);
}

function pairUsage(messages, usageByCounters) {
  const candidates = messages.map((message) => ({
    message,
    options: (usageByCounters.get(countersKey(message)) ?? []).filter((usage) =>
      usage.time <= message.time && modelsAgree(usage, message) &&
      (message.cache_write === null || message.cache_write === usage.cache_write)),
  })).filter((entry) => entry.options.length).sort((left, right) => left.options.length - right.options.length);
  const owners = new Map();

  function assign(entry, visited) {
    const free = entry.options.find((usage) => !owners.has(usage) && !visited.has(usage));
    if (free) {
      owners.set(free, entry);
      return true;
    }
    // An earlier match can move to a different compatible record when a
    // later message has fewer choices. Each search visits a usage row once.
    for (const usage of entry.options) {
      if (visited.has(usage)) continue;
      visited.add(usage);
      if (assign(owners.get(usage), visited)) {
        owners.set(usage, entry);
        return true;
      }
    }
    return false;
  }

  for (const entry of candidates) assign(entry, new Set());
  return new Map(Array.from(owners, ([usage, { message }]) => [message, usage]));
}

function recordedCalls(db, range) {
  const usageByCounters = new Map();
  const usages = db.prepare(TOKEN_SOURCE).all(range);
  for (const row of usages) {
    const key = countersKey(row);
    if (!key) continue;
    if (!usageByCounters.has(key)) usageByCounters.set(key, []);
    usageByCounters.get(key).push(row);
  }

  const messages = db.prepare(MESSAGE_SOURCE).all(range).filter((row) => [
    row.provider_input, row.input_tokens, row.output_tokens, row.cache_read,
    row.cache_write, row.total_tokens, row.duration_ms,
  ].some((value) => nonNegative(value) !== null));

  // Request time is in the ledger. Message history records completion.
  // Reconcile before removing copied history so each independent ledger
  // request can keep its own message metadata.
  const pairs = pairUsage(messages, usageByCounters);
  const matchedUsage = new Set(pairs.values());
  const messagesSeen = new Set(Array.from(pairs.keys()).filter((row) => row.msg_id).map(messageIdentity));
  const records = [];
  for (const row of messages) {
    const ledger = pairs.get(row);
    if (!ledger && row.msg_id) {
      const identity = messageIdentity(row);
      if (messagesSeen.has(identity)) continue;
      messagesSeen.add(identity);
    }
    records.push(ledger
      ? { ...row, source: 'u', id: ledger.id, time: ledger.time,
          model: row.model ?? ledger.model, cache_read: row.cache_read ?? ledger.cache_read,
          cache_write: row.cache_write ?? ledger.cache_write }
      : { ...row, source: 'm' });
  }

  for (const ledger of usages) {
    if (!matchedUsage.has(ledger)) records.push({ ...ledger, source: 'u' });
  }
  return records.filter((row) => row.time >= range.from && row.time < range.to);
}


function filterOptions(records) {
  const sessions = new Map();
  const models = new Set();
  for (const row of records) {
    if (row.session_id && row.session_id.length <= KEY_LIMIT) sessions.set(row.session_id, sessionOf(row));
    const model = displayModel(row.model);
    if (model && model.length <= KEY_LIMIT) models.add(model);
  }
  return {
    sessions: Array.from(sessions.values()).sort((a, b) =>
      (a.title ?? a.id).localeCompare(b.title ?? b.id, 'zh-CN') || a.id.localeCompare(b.id)),
    models: Array.from(models).sort((a, b) => a.localeCompare(b)),
  };
}

function callOrder(left, right) {
  return right.time - left.time || right.source.localeCompare(left.source) || right.id - left.id;
}

export function readCallDetails({ from, to, session, model, before, includeOptions }, dataDir = runtimeDataDir()) {
  const file = sqlitePath(dataDir);
  if (!existsSync(file)) {
    return { rows: [], nextCursor: null, sourceAvailable: false, ...(includeOptions && { options: { sessions: [], models: [] } }) };
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 350');
    const records = recordedCalls(db, { from, to });
    const page = records.filter((row) =>
      (!session || row.session_id === session) && (!model || displayModel(row.model) === model)
      && (!before || callOrder(row, before) > 0))
      .sort(callOrder);
    const last = page[PAGE_SIZE - 1];
    return {
      rows: page.slice(0, PAGE_SIZE).map(projectCall),
      nextCursor: page.length > PAGE_SIZE ? last.time + ':' + last.source + ':' + last.id : null,
      sourceAvailable: true,
      ...(includeOptions && { options: filterOptions(records) }),
    };
  } finally {
    db.close();
  }
}
