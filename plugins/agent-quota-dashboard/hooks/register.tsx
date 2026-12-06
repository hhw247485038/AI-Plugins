import type { McpResult, Register, RenderTree } from '@minimax/mcode-plugin-extension';
import { Box, Button, Spinner, Tag, Text } from '@minimax/mcode-plugin-extension/ui';

export { state } from './state';

type Tone = 'success' | 'warning' | 'danger';

type ClientWindow = {
  label: string;
  remainingPercent: number;
  resetsInSeconds: number;
  durationSeconds: number;
  unlimited: boolean;
  unknown: boolean;
};

type Client = {
  id: string;
  name: string;
  status: string;
  plan: string;
  note: string;
  showInBar: boolean;
  windows: ClientWindow[];
};

type ClientSnapshot = {
  revision: number;
  pending: number;
  updatedAt: string;
  clients: Client[];
  configuredProviders?: Array<Pick<Client, 'id' | 'showInBar'>>;
};

type AgentRow = {
  name: string;
  displayName: string;
  model: string;
  turns: number;
  totalTokens: number;
  share: number;
};

type QuotaSnapshot = {
  updatedAt: string;
  windowDays: number;
  totalTokens: number;
  totalTurns: number;
  agents: AgentRow[];
};

/** The JSON text of an MCP answer, empty when the server answered with something else. */
function payloadText(result: McpResult): string {
  return result.content
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message || '额度读取失败';
}

function nowText(): string {
  return new Date().toISOString();
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberOf(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function percentTone(percent: number): Tone | undefined {
  if (!Number.isFinite(percent)) return undefined;
  if (percent <= 15) return 'danger';
  if (percent <= 40) return 'warning';
  return 'success';
}

function formatTokens(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}

function formatReset(seconds: number): string {
  if (!seconds) return '';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours} 小时 ${minutes} 分后重置`;
  if (minutes > 0) return `${minutes} 分钟后重置`;
  return `${seconds} 秒后重置`;
}

/** The client quotas the MCP server returned. */
function parseClients(payload: string): ClientSnapshot | undefined {
  if (!payload) return undefined;
  let raw: any;
  try {
    raw = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;

  if (!Array.isArray(raw.providers)) return undefined;
  const rows = raw.providers;
  return {
    revision: numberOf(raw.revision),
    pending: numberOf(raw.pending),
    updatedAt: textOf(raw.generatedAt),
    configuredProviders: Array.isArray(raw.configuredProviders)
      ? raw.configuredProviders.map((row: any) => ({
          id: textOf(row?.id),
          showInBar: row?.showInBar !== false,
        }))
      : undefined,
    clients: rows.map((row: any) => ({
      id: textOf(row?.id),
      name: textOf(row?.name),
      status: textOf(row?.status),
      plan: textOf(row?.plan),
      note: textOf(row?.note),
      showInBar: row?.showInBar !== false,
      windows: (Array.isArray(row?.windows) ? row.windows : []).map((item: any) => ({
        label: textOf(item?.label),
        remainingPercent: numberOf(item?.remainingPercent),
        resetsInSeconds: numberOf(item?.resetsInSeconds),
        durationSeconds: numberOf(item?.durationSeconds),
        unlimited: item?.unlimited === true,
        unknown: item?.unknown === true,
      })),
    })),
  };
}

/** The local Agent usage the MCP server returned. */
function parseQuota(payload: string): QuotaSnapshot | undefined {
  if (!payload) return undefined;
  let raw: any;
  try {
    raw = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;

  const rows = Array.isArray(raw.agents) ? raw.agents : [];
  return {
    updatedAt: textOf(raw.generatedAt),
    windowDays: numberOf(raw.windowDays) || 30,
    totalTokens: numberOf(raw.totals?.totalTokens),
    totalTurns: numberOf(raw.totals?.turns),
    agents: rows.map((row: any) => ({
      name: textOf(row?.name),
      displayName: textOf(row?.displayName) || textOf(row?.name),
      model: textOf(row?.model),
      turns: numberOf(row?.turns),
      totalTokens: numberOf(row?.totalTokens),
      share: numberOf(row?.share),
    })),
  };
}

/**
 * How long a window lasts. This is the same rule the desktop status bar uses:
 * the shortest limit wins, and a window without a reported limit never beats
 * one that has it.
 */
function windowKey(item: ClientWindow): number[] {
  return item.durationSeconds > 0 ? [0, item.durationSeconds] : [1, 0];
}

function compareKeys(left: number[], right: number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The shortest limit the client has: that window is the one that refreshes
 * first, so its remaining share is the number worth watching.
 */
function headline(client: Client): ClientWindow | undefined {
  let best: ClientWindow | undefined;
  let bestKey: number[] = [];
  for (const item of client.windows) {
    const key = windowKey(item);
    if (!best || compareKeys(key, bestKey) < 0) {
      best = item;
      bestKey = key;
    }
  }
  return best;
}

/** One tag per client: its remaining share, or why it has none. */
function clientTag(client: Client): RenderTree {
  const badge = (label: string, tone?: Tone) => Tag({
    key: `quota-provider-${client.id}`,
    label: `${client.name} ${label}`,
    tone,
  });
  if (client.status === 'ok') {
    const top = headline(client);
    if (top) {
      if (top.unlimited) return badge('不限');
      if (top.unknown) return badge('无法获取额度', 'danger');
      return badge(`${Math.round(top.remainingPercent)}%`, percentTone(top.remainingPercent));
    }
    return badge('无法获取额度', 'danger');
  }
  if (client.status === 'signed-out') return badge('未登录', 'warning');
  if (client.status === 'not-installed') return badge('未安装');
  if (client.status === 'auth-only') return badge('已登录');
  return badge('无法获取额度', 'danger');
}

function mergeClientResults(previous: Client[], snapshot: ClientSnapshot): Client[] {
  if (!snapshot.pending) return snapshot.clients;
  const latest = new Map([...previous, ...snapshot.clients].map((client) => [client.id, client]));
  if (!snapshot.configuredProviders) return [...latest.values()];
  return snapshot.configuredProviders.flatMap(({ id, showInBar }) => {
    const client = latest.get(id);
    return client ? [{ ...client, showInBar }] : [];
  });
}

type SnapshotState = { status: string; reason: string; payload: string; updatedAt: string };

type QuotaArgs = { partial: true; refresh?: boolean; after?: number };
type WriteSnapshot = (value: SnapshotState) => unknown;

async function readClients(
  original: SnapshotState,
  call: (args: QuotaArgs) => Promise<McpResult>,
  write: WriteSnapshot,
  refresh = false,
): Promise<void> {
  if (original.status === 'refreshing') return;
  let payload = original.payload;
  let visibleClients = parseClients(original.payload)?.clients ?? [];
  let after: number | undefined;
  await write({ ...original, status: 'refreshing', reason: '' });

  try {
    for (;;) {
      const result = await call({
        partial: true,
        ...(after === undefined ? { refresh } : { after }),
      });
      const text = payloadText(result);
      if (result.isError) throw new Error(text || '供应商额度读取失败');
      const snapshot = parseClients(text);
      if (!snapshot) throw new Error('供应商额度响应格式错误');
      const pending = snapshot.pending > 0 && snapshot.revision !== after;
      visibleClients = mergeClientResults(visibleClients, snapshot);
      payload = JSON.stringify({
        revision: snapshot.revision,
        pending: pending ? snapshot.pending : 0,
        generatedAt: snapshot.updatedAt,
        providers: visibleClients,
      });
      await write({
        status: pending ? 'refreshing' : 'ready', reason: '', payload, updatedAt: nowText(),
      });
      if (!pending) return;
      after = snapshot.revision;
    }
  } catch (error) {
    await write({ ...original, status: 'error', reason: errorText(error), payload });
  }
}

async function readLocalUsage(call: () => Promise<McpResult>, write: WriteSnapshot): Promise<void> {
  try {
    const result = await call();
    const payload = payloadText(result);
    if (result.isError) throw new Error(payload || '本机用量读取失败');
    await write({ status: 'ready', reason: '', payload, updatedAt: nowText() });
  } catch (error) {
    await write({ status: 'error', reason: errorText(error), payload: '', updatedAt: '' });
  }
}

export const register: Register = (on) => {
  on('session.start', async (ctx) => {
    const read = () => readClients(
      ctx.state.get('clients'),
      (args) => ctx.mcp.call('agent-quota', 'account_quota', args),
      (value) => ctx.state.set('clients', value),
    );
    const load = () => Promise.all([
      read(),
      readLocalUsage(
        () => ctx.mcp.call('agent-quota', 'agent_quota', { localOnly: true }),
        (value) => ctx.state.set('quota', value),
      ),
    ]);
    await load();
    if (ctx.state.get('clients').status === 'error') ctx.clock.after(4000, async () => { await read(); });
    ctx.clock.every(60_000, async () => { await load(); });
  });

  // The band: one line of client quotas, one line of buttons.
  on('ui.render', { site: 'above-prompt' }, async (ctx, e, next) => {
    const clients = ctx.state.get('clients');
    const snapshot = parseClients(clients.payload);

    const bandClients = snapshot?.clients.filter((client) => client.showInBar) ?? [];
    let summary: RenderTree;
    if (!bandClients.length && clients.status === 'refreshing') {
      summary = Spinner({ label: '正在读取客户端额度…' });
    } else if (!snapshot && clients.status === 'error') {
      summary = [
        Tag({ label: '额度读取失败', tone: 'danger' }),
        Text({ size: 'sm', tone: 'secondary', children: '点击刷新重试' }),
      ];
    } else if (bandClients.length) {
      const shown = bandClients.slice(0, 4);
      const hidden = bandClients.length - shown.length;
      summary = [
        Text({ size: 'sm', weight: 'medium', children: '客户端额度' }),
        ...shown.map((client) => clientTag(client)),
        ...(hidden > 0
          ? [Text({ size: 'sm', tone: 'secondary', children: `+${hidden}` })]
          : []),
      ];
    } else {
      summary = [
        Text({ size: 'sm', weight: 'medium', children: '客户端额度' }),
        Text({ size: 'sm', tone: 'secondary', children: snapshot ? '未选择要在对话栏显示的供应商' : '尚未读取' }),
      ];
    }

    return Box({
      key: 'quota-band',
      direction: 'column',
      gap: '1',
      children: [
        Box({
          key: 'quota-band-clients',
          direction: 'row',
          wrap: true,
          gap: '2',
          align: 'center',
          children: summary,
        }),
        Box({
          key: 'quota-band-actions',
          direction: 'row',
          wrap: true,
          gap: '2',
          align: 'center',
          children: [
            Button({
              key: 'quota-refresh',
              label: '刷新',
              icon: 'refresh',
              variant: 'plain',
              onPress: () => readClients(
                ctx.state.get('clients'),
                (args) => ctx.mcp.call('agent-quota', 'account_quota', args),
                (value) => ctx.state.set('clients', value),
                true,
              ),
            }),
            Button({
              key: 'quota-open',
              label: '额度明细',
              icon: 'list',
              onPress: () => ctx.ui.open({ id: 'agent-quota', title: '额度明细', focus: true }),
            }),
          ],
        }),
        await next(),
      ],
    });
  });

  // The pane: the client quotas first, the local Agent usage below.
  on('ui.render', { site: 'pane', id: 'agent-quota' }, async (ctx, e, next) => {
    const clients = ctx.state.get('clients');
    const quota = ctx.state.get('quota');
    const clientSnapshot = parseClients(clients.payload);
    const quotaSnapshot = quota.status === 'ready' ? parseQuota(quota.payload) : undefined;
    const refresh = async () => {
      await Promise.all([
        readClients(
          ctx.state.get('clients'),
          (args) => ctx.mcp.call('agent-quota', 'account_quota', args),
          (value) => ctx.state.set('clients', value),
          true,
        ),
        readLocalUsage(
          () => ctx.mcp.call('agent-quota', 'agent_quota', { localOnly: true }),
          (value) => ctx.state.set('quota', value),
        ),
      ]);
    };


    let body: RenderTree;
    if (!clientSnapshot && clients.status === 'refreshing') {
      body = Spinner({ label: '正在读取客户端额度…' });
    } else if (!clientSnapshot && clients.status === 'error') {
      body = [
        Tag({ label: '读取失败', tone: 'danger' }),
        Text({ size: 'base', children: clients.reason || '额度读取失败' }),
        Button({
          key: 'quota-retry',
          label: '重试',
          icon: 'refresh',
          onPress: refresh,
        }),
      ];
    } else if (!clientSnapshot || !clientSnapshot.clients.length) {
      body = [
        Text({
          size: 'base',
          tone: 'secondary',
          children: '还没有读到客户端额度，点击刷新重新读取。',
        }),
        Button({
          key: 'quota-refresh-empty',
          label: '刷新',
          icon: 'refresh',
          onPress: refresh,
        }),
      ];
    } else {
      body = [
        Box({
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children: [
            Text({ size: 'sm', weight: 'medium', children: '客户端额度' }),
            clientSnapshot.pending > 0 ? Text({ size: 'xs', tone: 'secondary', children: '正在读取其余额度…' }) : undefined,
            ...clientSnapshot.clients.map((client) =>
              Box({
                key: `client-${client.id}`,
                direction: 'column',
                gap: '1',
                padding: '2',
                radius: 'sm',
                hover: { background: 'secondary' },
                children: [
                  Box({
                    direction: 'row',
                    align: 'center',
                    justify: 'between',
                    gap: '2',
                    children: [
                      Text({ size: 'base', weight: 'medium', children: client.name }),
                      client.status === 'ok'
                        ? Tag({ label: client.plan || '可用', tone: 'success' })
                        : client.status === 'auth-only'
                          ? Tag({ label: '已登录' })
                          : Tag({
                              label:
                                client.status === 'signed-out'
                                  ? '未登录'
                                  : client.status === 'not-installed'
                                    ? '未安装'
                                    : '无法获取额度',
                              tone: client.status === 'signed-out' ? 'warning' : 'danger',
                            }),
                    ],
                  }),
                  ...client.windows.map((item) =>
                    Box({
                      key: `window-${client.id}-${item.label}`,
                      direction: 'row',
                      align: 'center',
                      justify: 'between',
                      gap: '2',
                      children: [
                        Text({ size: 'sm', tone: 'secondary', children: item.label }),
                        Box({
                          direction: 'row',
                          gap: '2',
                          align: 'center',
                          children: [
                            Text({
                              size: 'sm',
                              children: formatReset(item.resetsInSeconds) || '—',
                            }),
                            Tag({
                              label: item.unlimited ? '不限' : item.unknown ? '未知' : `${Math.round(item.remainingPercent)}%`,
                              tone: item.unlimited || item.unknown ? undefined : percentTone(item.remainingPercent),
                            }),
                          ],
                        }),
                      ],
                    }),
                  ),
                  client.note && client.status !== 'error'
                    ? Text({ size: 'xs', tone: 'tertiary', children: client.note })
                    : undefined,
                ],
              }),
            ),
          ],
        }),
        Box({
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children: [
            Text({
              size: 'sm',
              weight: 'medium',
              children: quotaSnapshot
                ? `各 Agent 用量（近 ${quotaSnapshot.windowDays} 天）`
                : '各 Agent 用量',
            }),
            quotaSnapshot && quotaSnapshot.agents.length
              ? quotaSnapshot.agents.map((agent) =>
                  Box({
                    key: `agent-${agent.name}`,
                    direction: 'row',
                    align: 'center',
                    justify: 'between',
                    padding: '2',
                    radius: 'sm',
                    hover: { background: 'secondary' },
                    children: [
                      Box({
                        direction: 'column',
                        gap: '1',
                        children: [
                          Text({ size: 'base', weight: 'medium', children: agent.displayName }),
                          Text({
                            size: 'xs',
                            tone: 'secondary',
                            children: agent.model || '未声明模型',
                          }),
                        ],
                      }),
                      Box({
                        direction: 'row',
                        gap: '2',
                        align: 'center',
                        children: [
                          Text({
                            size: 'sm',
                            children: `${formatTokens(agent.totalTokens)} tokens`,
                          }),
                          Tag({ label: `${agent.share}%` }),
                        ],
                      }),
                    ],
                  }),
                )
              : [
                  Text({
                    size: 'base',
                    tone: 'secondary',
                    children: '还没有读到本机用量。',
                  }),
                ],
          ],
        }),
        Box({
          direction: 'row',
          gap: '2',
          children: [
            Button({
              key: 'quota-refresh-pane',
              label: '刷新',
              icon: 'refresh',
              onPress: refresh,
            }),
            Button({
              key: 'quota-close',
              label: '关闭',
              icon: 'close',
              variant: 'plain',
              onPress: () => ctx.ui.close('agent-quota'),
            }),
          ],
        }),
      ];
    }

    return Box({
      direction: 'column',
      gap: '4',
      children: [
        Text({ size: 'lg', weight: 'semibold', children: 'Agent 额度' }),
        Text({
          size: 'sm',
          tone: 'secondary',
          children: '各客户端账户额度与本机 Runtime 的 Agent 用量，每分钟自动刷新。',
        }),
        body,
        await next(),
      ],
    });
  });
};
