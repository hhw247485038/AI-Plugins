// Shared helpers for the coding-agent clients that live on this machine.
//
// Every client is read through its own official local interface, so the app
// never stores a credential of its own and never asks the user for a key:
//   - a CLI that prints its own state (codex, claude, opencode)
//   - a local config file the client wrote (OpenDesign's ~/.amr/config.json)
//   - the account API the client itself calls (MiniMax Code Token Plan)

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const IS_WINDOWS = process.platform === 'win32';

/** Directories that may hold a globally installed CLI. */
export function searchDirs() {
  const dirs = [];
  const raw = process.env.PATH ?? process.env.Path ?? '';
  for (const entry of raw.split(delimiter)) {
    if (entry) dirs.push(entry);
  }
  const home = process.env.USERPROFILE ?? homedir();
  if (IS_WINDOWS) {
    if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'npm'));
    dirs.push(join(home, 'AppData', 'Roaming', 'npm'));
    dirs.push(join(home, '.local', 'bin'));
  } else {
    dirs.push(join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), '/usr/local/bin', '/usr/bin');
  }
  return [...new Set(dirs)];
}

/**
 * How to start one CLI: the executable plus the arguments that reach it.
 * Windows npm shims are batch files, so they run through the shell; a native
 * executable or a JavaScript entry point does not need one.
 */
export function launchSpecs(name, packageName) {
  const specs = [];
  const override = process.env[`MINIMAX_AGENT_CLI_${name.toUpperCase().replace(/-/g, '_')}`];
  if (override) specs.push({ file: override, args: [], shell: false });

  for (const dir of searchDirs()) {
    for (const suffix of IS_WINDOWS ? ['.exe', '.cmd', '.bat', ''] : ['', '.js']) {
      const candidate = join(dir, name + suffix);
      if (existsSync(candidate)) {
        specs.push({
          file: candidate,
          args: [],
          shell: IS_WINDOWS && (suffix === '.cmd' || suffix === '.bat' || suffix === ''),
        });
      }
    }
    const entry = join(dir, 'node_modules', packageName, 'bin', name + '.js');
    if (existsSync(entry)) specs.push({ file: process.execPath, args: [entry], shell: false });
  }
  return specs;
}

const specCache = new Map();

export function specsFor(name, packageName) {
  const key = name + '|' + packageName;
  const cached = specCache.get(key);
  if (cached) return cached;
  const found = launchSpecs(name, packageName);
  if (found.length) specCache.set(key, found);
  return found;
}

/** The first installed launcher of a CLI, or undefined when it is not installed. */
export function findCli(name, packageName) {
  const specs = specsFor(name, packageName);
  return specs.length ? specs[0] : undefined;
}

/** Start one CLI. A batch shim runs through the shell; anything else runs directly. */
export function startProcess(spec, args) {
  if (spec.shell) {
    const line = [spec.file, ...args].map((part) => `"${String(part).replace(/"/g, '\\"')}"`).join(' ');
    return spawn(line, { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  return spawn(spec.file, [...spec.args, ...args], {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function stopQuotaProcess(child, cancelled = false) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (IS_WINDOWS && cancelled) {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    // Stop the real CLI as well as a Windows command shim that launched it.
    const stop = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    stop.once('error', () => child.kill());
    stop.once('exit', (code) => {
      if (code !== 0 && child.exitCode === null && child.signalCode === null) child.kill();
    });
    return;
  }
  child.kill();
}

/** Run a command and collect its output. Never throws. */
export function runCapture(spec, args, signal) {
  if (signal.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: true });
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = startProcess(spec, args);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      stopQuotaProcess(child, signal.aborted);
      resolve(result);
    };
    const abort = () => finish({ code: null, stdout, stderr, timedOut: true });
    signal.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => finish({ code: null, stdout, stderr, error: error.message }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}

/**
 * The Codex app server speaks JSON-RPC over stdio: initialize, then the account
 * methods. One short-lived process per query, killed as soon as the answer is in.
 */
export function codexQuery(spec, methods, signal) {
  if (signal.aborted) return Promise.resolve({ ok: false, error: 'codex-timeout' });
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const pending = new Map();
    let nextId = 1;

    const child = startProcess(spec, ['--disable', 'plugins', 'app-server']);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      stopQuotaProcess(child, signal.aborted);
      for (const waiter of pending.values()) waiter(undefined);
      pending.clear();
      resolve(result);
    };
    const abort = () => finish({ ok: false, error: 'codex-timeout', stdout, stderr });
    signal.addEventListener('abort', abort, { once: true });

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
      let index = stdout.indexOf('\n');
      while (index >= 0) {
        const line = stdout.slice(0, index).trim();
        stdout = stdout.slice(index + 1);
        if (line) {
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            message = undefined;
          }
          const waiter = message && pending.get(message.id);
          if (waiter) {
            pending.delete(message.id);
            waiter(message);
          }
        }
        index = stdout.indexOf('\n');
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => finish({ ok: false, error: error.message, stdout, stderr }));
    child.stdin.on('error', () => finish({ ok: false, error: 'codex-closed', stdout, stderr }));
    child.on('close', () => finish({ ok: false, error: 'codex-closed', stdout, stderr }));

    const request = (method, params) =>
      new Promise((resolveRequest) => {
        const id = nextId++;
        if (settled) {
          resolveRequest(undefined);
          return;
        }
        pending.set(id, resolveRequest);
        try {
          child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
          );
        } catch {
          pending.delete(id);
          resolveRequest(undefined);
        }
      });

    const notify = (method, params) => {
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
      } catch {
        // The server is gone; the request below reports the failure.
      }
    };

    (async () => {
      const init = await request('initialize', {
        clientInfo: { name: 'agent-quota-bar', title: 'Agent Quota Bar', version: '1.0.0' },
        capabilities: {},
      });
      if (!init || init.error) {
        finish({ ok: false, error: 'codex-initialize-failed', stdout, stderr });
        return;
      }
      notify('initialized', {});
      const answers = {};
      for (const method of methods) {
        const answer = await request(method, {});
        answers[method] = answer && answer.result ? answer.result : undefined;
        if (!answer || answer.error) break;
      }
      finish({ ok: true, answers, stdout, stderr });
    })();
  });
}

/** The plain shape every provider adapter returns. */
export function providerShell(id, name, source) {
  return {
    id,
    name,
    status: 'error',
    plan: '',
    note: '',
    source,
    windows: [],
    updatedAt: new Date().toISOString(),
  };
}

/** Read a JSON file, returning undefined when it is missing or malformed. */
export function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Seconds until an ISO timestamp, or 0 when it is missing or in the past. */
export function secondsUntil(iso) {
  const stamp = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(stamp)) return 0;
  return Math.max(0, Math.floor((stamp - Date.now()) / 1000));
}

/** A percentage clamped into 0..100. */
export function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(100, number));
}
