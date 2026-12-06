import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { claudeDataDir, claudeQuotaFile, findClaude } from './providers/claude-code.mjs';
import { findAntigravity } from './providers/gemini.mjs';
import { beginKimiLogin } from './providers/kimi.mjs';

const PORTALS = Object.freeze({
  zhipu: 'https://bigmodel.cn/coding-plan',
  kimi: 'https://www.kimi.com/code/console',
  gemini: 'https://antigravity.google/docs/plans/',
  'claude-code': 'https://claude.ai/settings/usage',
});

function launch(file, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, detached: true, stdio: 'ignore', windowsHide: true });
    child.once('spawn', () => { child.unref(); resolve(); });
    child.once('error', reject);
  });
}

function openBrowser(url) {
  if (process.platform === 'win32') return launch('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
  if (process.platform === 'darwin') return launch('open', [url]);
  return launch('xdg-open', [url]);
}

async function launchOfficial(spec, action, helpUrl, message) {
  if (!spec || process.platform !== 'win32' || spec.args.length) {
    await openBrowser(helpUrl);
    return { message: '已打开官方登录说明。完成后回到看板点刷新。' };
  }
  const argument = action === 'claude' ? " -ArgumentList @('auth','login')" : '';
  const command = 'Start-Process -FilePath $env:MCODE_QUOTA_LOGIN_BINARY' + argument;
  await launch('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    ...process.env, MCODE_QUOTA_LOGIN_BINARY: spec.file,
  });
  return { message };
}

async function configureClaudeStatus(pluginRoot) {
  if (!findClaude()) return { message: '请先安装 Claude Code 并完成登录。' };
  const dir = claudeDataDir();
  const file = join(dir, 'settings.json');
  const readSettings = () => readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const source = await readSettings();
  const settings = source === undefined ? {} : JSON.parse(source);
  if (!settings || Array.isArray(settings) || typeof settings !== 'object') {
    return { message: 'Claude Code 设置文件格式有误，可先通过官网查看额度。' };
  }
  const script = join(pluginRoot, 'miniapp', 'node', 'claude-statusline.mjs');
  if (process.platform === 'win32' && /["%!^&|<>\r\n]/.test(script)) {
    return { message: '当前安装路径无法注册 Claude 状态栏。' };
  }
  const quoted = process.platform === 'win32' ? '"' + script + '"' : "'" + script.replaceAll("'", "'\\''") + "'";
  const command = 'node ' + quoted;
  const message = '额度同步已启用。Claude Code 下一次会话响应后刷新看板。';
  if (settings.statusLine?.command === command) return { message };
  if (settings.statusLine) {
    return { message: '已有 Claude 状态栏设置，可继续打开官网查看额度。' };
  }
  settings.statusLine = { type: 'command', command };
  await mkdir(dir, { recursive: true });
  const temporary = file + '.mcode-quota-' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (await readSettings() !== source) return { message: 'Claude 设置刚刚发生变化，请再试一次。' };
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  return { message };
}

export function createProviderActions(context) {
  let kimiFlow = false;
  return async function run(id, action) {
    if (!Object.hasOwn(PORTALS, id)) return undefined;
    if (action === 'portal' || (id === 'zhipu' && action === 'login')) {
      await openBrowser(PORTALS[id]);
      return { message: id === 'zhipu' ? '已打开智谱官网。同步额度需要本机已配置 Coding Plan 密钥。' : '已打开官方页面。' };
    }
    if (id === 'claude-code' && action === 'statusline') return configureClaudeStatus(context.pluginRoot);
    if (action !== 'login') return undefined;
    if (id === 'claude-code') {
      const spec = findClaude();
      if (spec) await rm(claudeQuotaFile(), { force: true }).catch(() => {});
      return launchOfficial(spec, 'claude', 'https://code.claude.com/docs/en/quickstart', '已启动 Claude Code 官方登录。登录后可启用额度同步。');
    }
    if (id === 'gemini') {
      return launchOfficial(findAntigravity(), 'gemini', 'https://antigravity.google/docs/cli/install/',
        '已启动 Antigravity CLI。首次使用请选择 Google OAuth，完成后刷新额度。');
    }
    if (kimiFlow) return { message: 'Kimi 授权正在进行，请检查已经打开的网页。' };
    kimiFlow = true;
    try {
      const result = await beginKimiLogin(context.signal, openBrowser);
      if (result?.done) {
        const reset = () => { kimiFlow = false; };
        void result.done.then(reset, reset);
      } else {
        kimiFlow = false;
      }
      if (result) return { message: result.message };
      await openBrowser('https://www.kimi.ai/help/kimi-code/cli-getting-started');
      return { message: '已打开 Kimi Code CLI 安装与登录说明。' };
    } catch (error) {
      kimiFlow = false;
      throw error;
    }
  };
}
