// A stdio MCP server with no dependencies: one JSON-RPC message per line on stdin and stdout.
//
// It gives the in-app extension the same quota snapshot the Mini App dashboard
// shows, so both surfaces always agree. The account access token is read here
// and never leaves this process.

import { createInterface } from 'node:readline';
import { join } from 'node:path';

import { PROVIDERS, createProviderReader } from './miniapp/node/provider-quota.mjs';
import { createProviderSettings } from './miniapp/node/provider-settings.mjs';
import { readQuotaSnapshot, runtimeDataDir } from './miniapp/node/quota-core.mjs';

const pluginDataDir = join(runtimeDataDir(), 'v2', 'plugin-data', 'liveboards', 'miniapp-f8fea820-cada-44d7-bb35-b722688a455d');
const settings = createProviderSettings(pluginDataDir, PROVIDERS);
const readProviders = createProviderReader({ readSettings: settings.read });

const TOOLS = [
  {
    name: 'account_quota',
    description:
      'Read quotas for enabled coding-agent clients and custom providers.',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean' }, partial: { type: 'boolean' }, after: { type: 'integer' } } },
  },
  {
    name: 'agent_quota',
    description:
      'Read the quota and token usage of every local Agent: live Token Plan quota windows, ' +
      'per-Agent model and limits, and the tokens each Agent consumed.',
    inputSchema: { type: 'object', properties: { localOnly: { type: 'boolean' } } },
  },
];

async function summarize(days, localOnly) {
  const { builtins } = await settings.read();
  const miniMax = builtins.find((row) => row.id === 'minimax-code');
  const includePlan = !localOnly && miniMax?.selected !== false && miniMax?.enabled !== false;
  const snapshot = await readQuotaSnapshot({ days, includePlan });
  const plan = snapshot.plan ?? { status: 'unavailable', models: [] };
  const general =
    (plan.models ?? []).find((model) => model.name === 'general') ?? (plan.models ?? [])[0];

  const agents = (snapshot.agents ?? []).map((agent) => ({
    name: agent.name,
    displayName: agent.displayName,
    model: agent.model,
    effort: agent.effort,
    turns: agent.turns,
    sessions: agent.sessions,
    totalTokens: agent.totalTokens,
    share: agent.share,
    contextWindow: agent.contextWindow,
    maxOutputTokens: agent.maxOutputTokens,
    lastActiveTs: agent.lastActiveTs,
  }));

  return {
    generatedAt: snapshot.generatedAt,
    windowDays: snapshot.windowDays,
    totals: snapshot.totals,
    plan: {
      status: plan.status,
      tier: plan.tier,
      reason: plan.reason,
      general: general
        ? {
            intervalPercent: general.interval?.remainingPercent,
            weeklyPercent: general.weekly?.remainingPercent,
            intervalResetSeconds: general.intervalResetSeconds,
            weeklyResetSeconds: general.weeklyResetSeconds,
          }
        : undefined,
    },
    agents,
  };
}

async function providerSummary(args) {
  const snapshot = await readProviders({ refresh: args?.refresh === true, partial: args?.partial === true, after: args?.after });
  return {
    revision: snapshot.revision,
    pending: snapshot.pending,
    generatedAt: snapshot.generatedAt,
    configuredProviders: snapshot.configuredProviders,
    providers: snapshot.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      status: provider.status,
      plan: provider.plan,
      note: provider.note,
      source: provider.source,
      showInBar: provider.showInBar,
      windows: provider.windows.map((window) => ({
        id: window.id,
        label: window.label,
        durationSeconds: window.durationSeconds,
        remainingPercent: window.remainingPercent,
        resetsInSeconds: window.resetsInSeconds,
        unlimited: window.unlimited ?? false,
        unknown: window.unknown ?? false,
      })),
    })),
  };
}

async function answer(method, params) {
  if (method === 'initialize') {
    return {
      protocolVersion: params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-quota', version: '1.0.0' },
    };
  }
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'tools/call' && params?.name === 'account_quota') {
    const summary = await providerSummary(params?.arguments);
    return {
      content: [{ type: 'text', text: JSON.stringify(summary) }],
    };
  }
  if (method === 'tools/call' && params?.name === 'agent_quota') {
    const days = Number(params?.arguments?.days);
    const summary = await summarize(Number.isFinite(days) && days > 0 ? days : 30, params?.arguments?.localOnly === true);
    return {
      content: [{ type: 'text', text: JSON.stringify(summary) }],
    };
  }
  if (method === 'tools/call') {
    return {
      content: [{ type: 'text', text: `Unknown tool ${params?.name}` }],
      isError: true,
    };
  }
  return undefined;
}

function write(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

createInterface({ input: process.stdin }).on('line', async (rawLine) => {
  // A byte-order mark or stray whitespace on the first line must not break the handshake.
  const line = rawLine.replace(/^\uFEFF/, '').trim();
  if (!line) return;

  let request;
  try {
    request = JSON.parse(line);
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  const { id, method, params } = request;
  if (id === undefined) return; // a notification, such as notifications/initialized

  let result;
  try {
    result = await answer(method, params);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    write({ jsonrpc: '2.0', id, error: { code: -32603, message } });
    return;
  }

  write(
    result === undefined
      ? { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } }
      : { jsonrpc: '2.0', id, result },
  );
});
