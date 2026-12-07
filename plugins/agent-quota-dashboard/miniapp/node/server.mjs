// @ts-check
//
// Node entry for the Agent Quota Mini App.
//
// It serves the dashboard, quota snapshots and floating window preferences.
// The account access token stays here:
// it is used for the quota request and never sent to the page.

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { parseCallQuery } from './call-details.mjs';
import { createProviderActions } from './provider-actions.mjs';
import { PROVIDERS, createProviderReader } from './provider-quota.mjs';
import { createProviderSettings, providerSettingsPath, serveProviderSettings } from './provider-settings.mjs';
import { readQuotaSnapshot } from './quota-core.mjs';
import { createWidgetSettings } from './widget-settings.mjs';

/** @typedef {import('./miniapp-api.js').MiniAppContext} MiniAppContext */
/** @typedef {import('./miniapp-api.js').MiniAppLifecycle} MiniAppLifecycle */

/** A snapshot is reused briefly so a page reload does not re-hit the account API. */
const SNAPSHOT_TTL_MS = 15_000;
const snapshotCache = new Map();
const snapshotReads = new Map();

/**
 * @param {MiniAppContext} context
 * @returns {Promise<MiniAppLifecycle>}
 */
export async function start(context) {
  const clientEntry = await readFile(join(context.pluginRoot, 'miniapp/client/index.html'));
  const widgetSettings = createWidgetSettings(context);
  const settings = createProviderSettings(context.dataDir, PROVIDERS);
  const readProviders = createProviderReader({ readSettings: settings.read });
  const runProviderAction = createProviderActions(context);
  const callDetailWorkers = new Set();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://miniapp.local');

    if (request.method === 'GET' && url.pathname === '/dashboard') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(clientEntry);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/calls') {
      void serveCallDetails(response, url.searchParams, callDetailWorkers);
      return;
    }


    if (request.method === 'GET' && url.pathname === '/api/quota') {
      void serveQuota(response, settings);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/providers') {
      const query = url.searchParams;
      void serveProviders(response, readProviders, {
        refresh: query.get('refresh') === '1', partial: query.get('partial') === '1',
        after: query.has('after') ? Number(query.get('after')) : undefined,
      });
      return;
    }

    if (url.pathname === providerSettingsPath && ['GET', 'PUT'].includes(request.method ?? '')) {
      void serveProviderSettings(settings, request, response);
      return;
    }

    const action = /^\/api\/provider-actions\/([a-z-]+)\/([a-z-]+)$/.exec(url.pathname);
    if (request.method === 'POST' && action) {
      void serveProviderAction(request, response, runProviderAction, action[1], action[2]);
      return;
    }

    if (widgetSettings.handles(url.pathname, request.method)) {
      void widgetSettings.handle(request, response);
      return;
    }

    response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: 'not_found' }));
  });

  await listen(server, context.listen.host, context.listen.port);
  context.logger.info('miniapp.runtime.listening');

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    context.signal.removeEventListener('abort', onAbort);
    const stopCallDetails = Array.from(callDetailWorkers, (worker) => worker.terminate());
    await Promise.all([close(server), widgetSettings.dispose(), ...stopCallDetails]);
  };
  const onAbort = () => {
    void dispose();
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  if (context.signal.aborted) await dispose();

  return { dispose };
}

async function serveCallDetails(response, query, workers) {
  function send(status, payload) {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(JSON.stringify(payload));
  }
  const filters = parseCallQuery(query);
  if (!filters) {
    send(400, { error: 'invalid_filters' });
    return;
  }

  try {
    // A wider history search must not delay the other quota and window routes.
    const worker = new Worker(new URL('./call-details-worker.mjs', import.meta.url), { workerData: filters });
    workers.add(worker);
    const cancel = () => { void worker.terminate().catch(() => {}); };
    response.once('close', cancel);
    const result = await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => {
        workers.delete(worker);
        response.off('close', cancel);
        reject(new Error('Call history worker exited before returning data'));
      });
    });
    send(200, result);
  } catch {
    send(503, { error: 'local_usage_unavailable' });
  }
}


async function serveProviderAction(request, response, run, id, action) {
  request.resume();
  function reply(status, body) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  }
  if (request.headers['sec-fetch-site'] === 'cross-site' || request.headers['x-mcode-quota-action'] !== '1') {
    reply(403, { error: '此操作需要从额度看板发起。' });
    return;
  }
  try {
    const result = await run(id, action);
    reply(result ? 200 : 404, result ?? { error: '未找到该操作。' });
  } catch {
    reply(502, { error: '无法启动此供应商操作，请检查官方客户端和网络。' });
  }
}

/**
 * @param {import('node:http').ServerResponse} response
 */
async function serveQuota(response, settings) {
  try {
    const { builtins } = await settings.read();
    const miniMax = builtins.find((entry) => entry.id === 'minimax-code');
    const includePlan = miniMax?.selected !== false && miniMax?.enabled !== false;
    const snapshot = await currentSnapshot(includePlan);
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(JSON.stringify(snapshot));
  } catch (error) {
    response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    response.end(
      JSON.stringify({
        error: 'quota-unavailable',
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

/**
 * @param {import('node:http').ServerResponse} response
 */
async function serveProviders(response, readProviders, options) {
  try {
    const snapshot = await readProviders(options);
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(JSON.stringify(snapshot));
  } catch (error) {
    response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    response.end(
      JSON.stringify({
        error: 'providers-unavailable',
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

/**
 * @returns {Promise<Awaited<ReturnType<typeof readQuotaSnapshot>>>}
 */
async function currentSnapshot(includePlan) {
  const cached = snapshotCache.get(includePlan);
  if (cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) return cached.value;
  if (!snapshotReads.has(includePlan)) {
    const reading = readQuotaSnapshot({ includePlan })
      .then((value) => {
        snapshotCache.set(includePlan, { at: Date.now(), value });
        return value;
      })
      .finally(() => snapshotReads.delete(includePlan));
    snapshotReads.set(includePlan, reading);
  }
  return snapshotReads.get(includePlan);
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
