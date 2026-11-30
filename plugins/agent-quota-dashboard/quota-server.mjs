// A stdio MCP server with no dependencies: one JSON-RPC message per line on stdin and stdout.
//
// It gives the in-app extension the same quota snapshot the Mini App dashboard
// shows, so both surfaces always agree. The account access token is read here
// and never leaves this process.

import { createInterface } from 'node:readline';

import { readProviderQuotas } from './miniapp/node/provider-quota.mjs';
import { readQuotaSnapshot } from './miniapp/node/quota-core.mjs';

const TOOLS = [
  {
    name: 'account_quota',
    description:
      'Read the MiniMax Code Token Plan windows, Codex rate limits, ' +
      'the OpenCode Go allowance and OpenDesign Design Plan windows.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agent_quota',
    description:
      'Read the quota and token usage of every local Agent: live Token Plan quota windows, ' +
      'per-Agent model and limits, and the tokens each Agent consumed.',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function summarize(days) {
  const snapshot = await readQuotaSnapshot({ days });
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

/**
 * The client quotas are read from local CLIs, so they are cached for close to a
 * minute: every conversation of this plugin shares this one process.
 */
const PROVIDER_TTL_MS = 55_000;
let cachedProviders = undefined;

async function providerSummary() {
  const now = Date.now();
  if (cachedProviders && now - cachedProviders.at < PROVIDER_TTL_MS) {
    return cachedProviders.value;
  }
  const snapshot = await readProviderQuotas();
  const value = {
    generatedAt: snapshot.generatedAt,
    providers: snapshot.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      status: provider.status,
      plan: provider.plan,
      note: provider.note,
      source: provider.source,
      windows: provider.windows.map((window) => ({
        id: window.id,
        label: window.label,
        remainingPercent: window.remainingPercent,
        resetsInSeconds: window.resetsInSeconds,
        unlimited: window.unlimited ?? false,
        unknown: window.unknown ?? false,
      })),
    })),
  };
  cachedProviders = { at: now, value };
  return value;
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
    const summary = await providerSummary();
    return {
      content: [{ type: 'text', text: JSON.stringify(summary) }],
    };
  }
  if (method === 'tools/call' && params?.name === 'agent_quota') {
    const days = Number(params?.arguments?.days);
    const summary = await summarize(Number.isFinite(days) && days > 0 ? days : 30);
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
