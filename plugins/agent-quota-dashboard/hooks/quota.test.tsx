import {
  expect,
  find,
  mount,
  press,
  test,
  waitFor,
} from '@minimax/mcode-plugin-extension/testing';

import { register } from './register';

const CLIENTS = JSON.stringify({
  generatedAt: '2026-01-01T00:00:00.000Z',
  providers: [
    {
      id: 'minimax-code',
      name: 'MiniMax',
      status: 'ok',
      plan: 'Max',
      note: '',
      source: '账号 Token Plan 接口',
      windows: [
        { id: 'interval', label: '5 小时窗口', remainingPercent: 42, resetsInSeconds: 7200, durationSeconds: 18000 },
        { id: 'weekly', label: '每周窗口', remainingPercent: 88, resetsInSeconds: 604800, durationSeconds: 604800 },
      ],
    },
    {
      id: 'codex',
      name: 'Codex',
      status: 'ok',
      plan: 'pro',
      note: '',
      source: 'codex app-server',
      windows: [
        { id: 'codex-primary', label: '主窗口（7 天）', remainingPercent: 96, resetsInSeconds: 500000, durationSeconds: 604800 },
      ],
    },
    {
      // The weekly window has the least left, but the 5-hour limit is the one
      // that refreshes first, so the band must show 95% and not 30%.
      id: 'opencode',
      name: 'OpenCode',
      status: 'ok',
      plan: 'Go',
      note: '',
      source: 'opencode.ai',
      windows: [
        { id: 'rolling', label: '5 小时窗口', remainingPercent: 95, resetsInSeconds: 9000, durationSeconds: 18000 },
        { id: 'weekly', label: '每周窗口', remainingPercent: 30, resetsInSeconds: 500000, durationSeconds: 604800 },
      ],
    },
    {
      // No limit on the window itself: the payload then only says that the
      // shortest limit comes first, so the band must show the first window.
      id: 'open-design',
      name: 'OpenDesign',
      status: 'ok',
      plan: 'go',
      note: '',
      source: 'amr-api.open-design.ai',
      windows: [
        { id: 'policy-a', label: '5 小时窗口', remainingPercent: 100, resetsInSeconds: 11000 },
        { id: 'policy-b', label: '7 天窗口', remainingPercent: 40, resetsInSeconds: 500000 },
      ],
    },
  ],
});

const CLIENTS_SIGNED_OUT = JSON.stringify({
  generatedAt: '2026-01-01T00:00:00.000Z',
  providers: [
    {
      id: 'claude-code',
      name: 'Claude Code',
      status: 'signed-out',
      plan: '',
      note: 'Claude Code 未登录',
      source: 'claude auth status --json',
      windows: [],
    },
  ],
});

const QUOTA = JSON.stringify({
  generatedAt: '2026-01-01T00:00:00.000Z',
  windowDays: 30,
  totals: { totalTokens: 768000000, turns: 420 },
  agents: [
    {
      name: 'mavis',
      displayName: 'Mavis',
      model: 'minimax/MiniMax-M3.1-Flash',
      turns: 300,
      totalTokens: 700000000,
      share: 92,
    },
    {
      name: 'worker',
      displayName: 'Worker',
      model: 'minimax/MiniMax-M3.1-Flash',
      turns: 40,
      totalTokens: 58000000,
      share: 8,
    },
  ],
});

const fakeMcp = async (_server: string, tool: string) => ({
  content: [{ type: 'text', text: tool === 'account_quota' ? CLIENTS : QUOTA }],
});

function statusOf(site: { state(): Readonly<Record<string, unknown>> }): string {
  const clients = site.state().clients as { status?: string } | undefined;
  return clients?.status ?? '';
}

test('the band shows every client quota', async () => {
  const site = await mount({
    register,
    site: 'above-prompt',
    mcp: fakeMcp,
  });

  await waitFor(() => {
    expect(statusOf(site)).toBe('ready');
  });

  expect(find(site, { text: '客户端额度' })).toBeDefined();
  expect(find(site, { label: 'MiniMax 42%' })).toBeDefined();
  expect(find(site, { label: 'Codex 96%' })).toBeDefined();
  expect(find(site, { label: 'OpenCode 95%' })).toBeDefined();
  expect(find(site, { label: 'OpenDesign 100%' })).toBeDefined();
  // The shortest limit is the one worth watching, not the one with the least left.
  expect(find(site, { label: 'OpenCode 30%' })).not.toBeDefined();
  expect(find(site, { label: 'OpenDesign 40%' })).not.toBeDefined();
  expect(find(site, { label: '额度明细' })).toBeDefined();
});

test('the band shows a client that is signed out', async () => {
  const site = await mount({
    register,
    site: 'above-prompt',
    mcp: async () => ({ content: [{ type: 'text', text: CLIENTS_SIGNED_OUT }] }),
  });

  await waitFor(() => {
    expect(statusOf(site)).toBe('ready');
  });

  expect(find(site, { label: 'Claude Code 未登录' })).toBeDefined();
});

test('the band refreshes on a press', async () => {
  const site = await mount({
    register,
    site: 'above-prompt',
    mcp: fakeMcp,
  });

  await waitFor(() => {
    expect(statusOf(site)).toBe('ready');
  });

  await press(site, { label: '刷新' });
  await waitFor(() => {
    expect(statusOf(site)).toBe('ready');
  });
  expect(find(site, { label: 'Codex 96%' })).toBeDefined();
});

test('the pane lists the clients and the local agents', async () => {
  const site = await mount({
    register,
    site: 'pane',
    id: 'agent-quota',
    mcp: fakeMcp,
  });

  await waitFor(() => {
    expect(statusOf(site)).toBe('ready');
  });

  expect(find(site, { text: 'MiniMax' })).toBeDefined();
  expect(find(site, { text: 'Codex' })).toBeDefined();
  expect(find(site, { text: '5 小时窗口' })).toBeDefined();
  expect(find(site, { text: 'Mavis' })).toBeDefined();
  expect(find(site, { text: 'Worker' })).toBeDefined();
  expect(find(site, { label: '92%' })).toBeDefined();
});
test('the band updates a completed provider while retaining pending results', async () => {
  let releaseSlow: () => void = () => {};
  const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
  let calls = 0;
  const initial = JSON.parse(CLIENTS);
  initial.providers[0].windows[0].remainingPercent = 41;
  const first = JSON.stringify({ ...initial, revision: 1, pending: 1 });
  initial.providers[1].windows[0].remainingPercent = 90;
  const final = JSON.stringify({ ...initial, revision: 2, pending: 0 });

  const site = await mount({
    register,
    site: 'above-prompt',
    mcp: async (_server, tool) => {
      if (tool !== 'account_quota') return { content: [{ type: 'text', text: QUOTA }] };
      calls++;
      if (calls === 3) await slow;
      return { content: [{ type: 'text', text: calls === 2 ? first : final }] };
    },
  });

  await waitFor(() => expect(statusOf(site)).toBe('ready'));
  const pressing = press(site, { label: '刷新' });
  try {
    await waitFor(() => {
      expect(statusOf(site)).toBe('refreshing');
      expect(find(site, { label: 'MiniMax 41%' })).toBeDefined();
      expect(find(site, { label: 'Codex 96%' })).toBeDefined();
    });
  } finally {
    releaseSlow();
    await pressing;
  }
  await waitFor(() => expect(find(site, { label: 'Codex 90%' })).toBeDefined());
});

test('the band keeps the configured provider order even when a later provider has less quota', async () => {
  const payload = JSON.parse(CLIENTS);
  const [minimax, codex, opencode, opendesign] = payload.providers;
  minimax.windows[0].remainingPercent = 98;
  codex.windows[0].remainingPercent = 64;
  payload.providers = [minimax, opendesign, codex, opencode];
  const site = await mount({
    register,
    site: 'above-prompt',
    mcp: async (_server, tool) => ({
      content: [{ type: 'text', text: tool === 'account_quota' ? JSON.stringify(payload) : QUOTA }],
    }),
  });
  await waitFor(() => expect(statusOf(site)).toBe('ready'));
  const tree = JSON.stringify(site.tree());
  const positions = ['MiniMax 98%', 'OpenDesign 100%', 'Codex 64%', 'OpenCode 95%'].map((name) => tree.indexOf(name));
  expect(positions.every((index, i) => index >= 0 && (i === 0 || index > positions[i - 1]))).toBe(true);
});

test('a scheduled refresh keeps existing tags when only one supplier has returned', async () => {
  let release: () => void = () => {};
  const remaining = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const complete = JSON.parse(CLIENTS);
  const configuredProviders = complete.providers.map((provider: { id: string }) => ({ id: provider.id, showInBar: true }));
  complete.providers[1].windows[0].remainingPercent = 90;
  const partial = JSON.stringify({ ...complete, configuredProviders, revision: 11, pending: 3, providers: [complete.providers[1]] });
  complete.providers[0].status = 'error';
  complete.providers[0].windows = [];
  const final = JSON.stringify({ ...complete, configuredProviders, revision: 12, pending: 0 });

  const site = await mount({
    register,
    site: 'above-prompt',
    mcp: async (_server, tool) => {
      if (tool !== 'account_quota') return { content: [{ type: 'text', text: QUOTA }] };
      calls++;
      if (calls === 3) await remaining;
      return { content: [{ type: 'text', text: calls === 1 ? CLIENTS : calls === 2 ? partial : final }] };
    },
  });
  await waitFor(() => expect(statusOf(site)).toBe('ready'));
  const refresh = site.advance(60_000);
  try {
    await waitFor(() => {
      expect(statusOf(site)).toBe('refreshing');
      expect(find(site, { label: 'Codex 90%' })).toBeDefined();
      expect(find(site, { label: 'Codex 90%' })?.node.key).toBe('quota-provider-codex');
      expect(find(site, { label: 'MiniMax 42%' })).toBeDefined();
      expect(find(site, { label: 'OpenCode 95%' })).toBeDefined();
      expect(find(site, { label: 'OpenDesign 100%' })).toBeDefined();
    });
  } finally {
    release();
    await refresh;
  }
  expect(find(site, { label: 'MiniMax 无法获取额度' })).toBeDefined();
  expect(find(site, { label: 'MiniMax 无法获取额度' })?.node.key).toBe('quota-provider-minimax-code');
  expect(find(site, { label: 'MiniMax 42%' })).not.toBeDefined();
});
