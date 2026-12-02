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
      name: 'MiniMax Code',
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
  expect(find(site, { label: 'MiniMax Code 42%' })).toBeDefined();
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

  expect(find(site, { text: 'MiniMax Code' })).toBeDefined();
  expect(find(site, { text: 'Codex' })).toBeDefined();
  expect(find(site, { text: '5 小时窗口' })).toBeDefined();
  expect(find(site, { text: 'Mavis' })).toBeDefined();
  expect(find(site, { text: 'Worker' })).toBeDefined();
  expect(find(site, { label: '92%' })).toBeDefined();
});
