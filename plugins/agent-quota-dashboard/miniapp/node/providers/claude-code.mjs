// Claude Code: the CLI exposes its sign-in state, but not its quota.

import { findCli, providerShell, runCapture } from '../provider-cli.mjs';

const TIMEOUT_MS = 10_000;

export async function readClaudeCode() {
  const provider = providerShell('claude-code', 'Claude Code', 'claude auth status --json');

  const spec = findCli('claude', '@anthropic-ai/claude-code');
  if (!spec) {
    provider.status = 'not-installed';
    provider.note = '未检测到 Claude Code CLI';
    return provider;
  }

  const result = await runCapture(spec, ['auth', 'status', '--json'], TIMEOUT_MS);
  let info;
  if (result.stdout.trim()) {
    try {
      // `claude auth status` exits non-zero while signed out but still prints the state.
      info = JSON.parse(result.stdout);
    } catch {
      info = undefined;
    }
  }

  if (!info) {
    provider.status = 'error';
    provider.note = '读取 Claude Code 登录状态失败';
    return provider;
  }
  if (!info.loggedIn) {
    provider.status = 'signed-out';
    provider.note = 'Claude Code 未登录';
    return provider;
  }
  provider.status = 'auth-only';
  provider.plan = info.authMethod && info.authMethod !== 'none' ? info.authMethod : '';
  provider.note = 'Claude Code 未提供非交互额度接口，额度请在 CLI 内查看';
  return provider;
}
