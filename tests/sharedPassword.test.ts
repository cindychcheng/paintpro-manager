// Shared-password protection. Runs with the test-only APP_PASSWORD set by `npm test`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import app from '../src/simple-app';
import { db } from '../src/models/database';
import {
  FailureLimiter,
  sharedPasswordAuth,
  resolveAppPassword,
  parseBasicPassword,
  passwordsMatch,
  MIN_PASSWORD_LENGTH
} from '../src/middleware/sharedPassword';

const PASSWORD = process.env.APP_PASSWORD as string;
const basic = (password: string, user = 'anyone') => 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');

let server: Server;
let baseUrl: string;

async function listen(handler: express.Express): Promise<{ server: Server; url: string }> {
  const s = handler.listen(0);
  await new Promise<void>((resolve) => s.once('listening', () => resolve()));
  return { server: s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}

before(async () => {
  assert.ok(PASSWORD && PASSWORD.length >= MIN_PASSWORD_LENGTH, 'run tests with `npm test`');
  await db.ready;
  ({ server, url: baseUrl } = await listen(app));
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

// Every route registered on the app, with params filled in
function registeredRoutes(): { method: string; path: string }[] {
  const routes: { method: string; path: string }[] = [];
  for (const layer of (app as any)._router.stack) {
    if (!layer.route) continue;
    const routePath: string = layer.route.path;
    const concrete = routePath === '*' ? '/some/page' : routePath.replace(/\*/g, 'x').replace(/:[A-Za-z_]+/g, '1');
    for (const method of Object.keys(layer.route.methods)) {
      // fetch cannot send these (the /api/* 404 route registers every method)
      if (['connect', 'trace', 'track'].includes(method)) continue;
      routes.push({ method: method === '_all' ? 'GET' : method.toUpperCase(), path: concrete });
    }
  }
  return routes;
}

test('every registered route except GET /api/health asks for the password', async () => {
  const routes = registeredRoutes();
  assert.ok(routes.length > 30, `expected the app's routes, found ${routes.length}`);
  for (const { method, path: p } of routes) {
    const res = await fetch(`${baseUrl}${p}`, { method });
    if (method === 'GET' && p === '/api/health') {
      assert.equal(res.status, 200, 'health stays open');
    } else {
      assert.equal(res.status, 401, `${method} ${p} must need the password`);
      assert.match(res.headers.get('www-authenticate') || '', /^Basic realm="Estimates and invoices"/);
    }
  }
});

test('the page, a client file, unknown addresses and HEAD requests need the password; health is open', async () => {
  const assetsDir = path.join(__dirname, '../client/dist/assets');
  const asset = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir).find((f) => f.endsWith('.js')) : undefined;
  assert.ok(asset, 'build the client first (npm run build)');
  for (const p of ['/', '/index.html', `/assets/${asset}`, '/no/such/page', '/api/no-such-route', '/uploads/x.png']) {
    assert.equal((await fetch(`${baseUrl}${p}`)).status, 401, `GET ${p}`);
  }
  assert.equal((await fetch(`${baseUrl}/`, { method: 'HEAD' })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/health`, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/health`, { method: 'POST' })).status, 401, 'only GET/HEAD health is open');
});

test('the right password opens everything, whatever the username', async () => {
  for (const user of ['anyone', 'cindy', '']) {
    const res = await fetch(`${baseUrl}/api/estimates`, { headers: { Authorization: basic(PASSWORD, user) } });
    assert.equal(res.status, 200, `username "${user}"`);
  }
  const page = await fetch(`${baseUrl}/`, { headers: { Authorization: basic(PASSWORD) } });
  assert.equal(page.status, 200);
});

test('the removed debug and admin routes are gone (404 with the password)', async () => {
  const auth = { Authorization: basic(PASSWORD) };
  for (const [method, p] of [
    ['GET', '/api/admin/check-persistence'],
    ['DELETE', '/api/admin/cleanup-payments'],
    ['POST', '/api/test-revision/1'],
    ['GET', '/api/debug-revisions/1']
  ]) {
    assert.equal((await fetch(`${baseUrl}${p}`, { method, headers: auth })).status, 404, `${method} ${p}`);
  }
});

test('a wrong password gets 401 and is logged with the address only, never the password or the attempt', async () => {
  const captured: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const capture = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  console.log = console.warn = console.error = capture;
  const attempt = 'wrong-attempt-' + Date.now();
  try {
    const wrong = await fetch(`${baseUrl}/api/estimates`, { headers: { Authorization: basic(attempt) } });
    assert.equal(wrong.status, 401);
    await fetch(`${baseUrl}/api/estimates`, { headers: { Authorization: basic(PASSWORD) } });
  } finally {
    Object.assign(console, original);
  }
  const all = captured.join('\n');
  assert.match(all, /Wrong password from \S+ \(1\/10 distinct in window\)/);
  assert.ok(!all.includes(attempt), 'the attempted password is not logged');
  assert.ok(!all.includes(PASSWORD), 'the real password is not logged');
  assert.ok(!all.includes(basic(attempt)) && !all.toLowerCase().includes('authorization'), 'the header is not logged');
});

// --- Limiter (fresh instances, fake clock) ---

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

test('the same wrong password repeated (a stale tab) never blocks the address', () => {
  const c = clock();
  const limiter = new FailureLimiter({ now: c.now });
  for (let i = 0; i < 1000; i++) {
    const r = limiter.recordFailure('203.0.113.5', 'old-password-123');
    assert.equal(r.distinct, 1);
    assert.equal(r.blocked, false);
  }
  assert.equal(limiter.blockedFor('203.0.113.5'), 0);
});

test('10 distinct wrong passwords block the address for 15 minutes, then it is released', () => {
  const c = clock();
  const limiter = new FailureLimiter({ now: c.now });
  for (let i = 1; i <= 9; i++) assert.equal(limiter.recordFailure('a', `guess-${i}`).blocked, false);
  assert.equal(limiter.recordFailure('a', 'guess-10').blocked, true);
  assert.equal(limiter.blockedFor('a'), 15 * 60 * 1000);
  assert.equal(limiter.blockedFor('b'), 0, 'other addresses are unaffected');
  c.advance(15 * 60 * 1000 - 1);
  assert.ok(limiter.blockedFor('a') > 0);
  c.advance(1);
  assert.equal(limiter.blockedFor('a'), 0);
  assert.equal(limiter.recordFailure('a', 'guess-11').distinct, 1, 'a new window starts after the block');
});

test('distinct failures spread beyond the 15-minute window do not add up', () => {
  const c = clock();
  const limiter = new FailureLimiter({ now: c.now });
  for (let i = 1; i <= 9; i++) limiter.recordFailure('a', `guess-${i}`);
  c.advance(15 * 60 * 1000 + 1);
  const r = limiter.recordFailure('a', 'guess-10');
  assert.equal(r.distinct, 1);
  assert.equal(r.blocked, false);
});

test('the number of tracked addresses is capped', () => {
  const c = clock();
  const limiter = new FailureLimiter({ now: c.now, maxTrackedAddresses: 100 });
  for (let i = 0; i < 1000; i++) limiter.recordFailure(`10.0.${i >> 8}.${i & 255}`, 'x-wrong-password');
  assert.ok(limiter.trackedAddresses <= 100);
});

test('middleware: blocked address gets 429 with Retry-After, even with the right password; no-password requests are not counted', async () => {
  const c = clock();
  const limiter = new FailureLimiter({ now: c.now });
  const mini = express();
  mini.use(sharedPasswordAuth({ password: 'mini-app-password', limiter, log: () => {} }));
  mini.get('/x', (_req, res) => { res.send('ok'); });
  const { server: s, url } = await listen(mini);
  try {
    for (let i = 0; i < 50; i++) assert.equal((await fetch(`${url}/x`)).status, 401);
    for (let i = 0; i < 50; i++) {
      assert.equal((await fetch(`${url}/x`, { headers: { Authorization: basic('stale-old-password') } })).status, 401);
    }
    assert.equal((await fetch(`${url}/x`, { headers: { Authorization: basic('mini-app-password') } })).status, 200, 'no lockout from 100 non-guessing failures');

    for (let i = 1; i <= 10; i++) await fetch(`${url}/x`, { headers: { Authorization: basic(`guess-${i}`) } });
    const blocked = await fetch(`${url}/x`, { headers: { Authorization: basic('mini-app-password') } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), String(15 * 60));

    c.advance(15 * 60 * 1000);
    assert.equal((await fetch(`${url}/x`, { headers: { Authorization: basic('mini-app-password') } })).status, 200);
  } finally {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

// --- Password setting and header parsing ---

test('APP_PASSWORD: required in production (including Railway with no NODE_ENV), at least 12 characters', () => {
  assert.throws(() => resolveAppPassword({ RAILWAY_ENVIRONMENT: 'production' }), /APP_PASSWORD is not set/);
  assert.throws(() => resolveAppPassword({ NODE_ENV: 'production' }), /APP_PASSWORD is not set/);
  assert.throws(() => resolveAppPassword({ RAILWAY_ENVIRONMENT: 'production', APP_PASSWORD: '' }), /APP_PASSWORD is not set/);
  const short = 'abcdefghijk'; // 11
  assert.throws(() => resolveAppPassword({ RAILWAY_ENVIRONMENT: 'production', APP_PASSWORD: short }), (error: Error) => {
    assert.match(error.message, /shorter than 12 characters/);
    assert.ok(!error.message.includes(short), 'the value is never in the message');
    return true;
  });
  assert.throws(() => resolveAppPassword({ APP_PASSWORD: short }), /shorter than 12/, 'too short is refused locally too');
  assert.equal(resolveAppPassword({ RAILWAY_ENVIRONMENT: 'production', APP_PASSWORD: 'abcdefghijkl' }), 'abcdefghijkl');
  assert.equal(resolveAppPassword({}), null, 'local development without a password');
  assert.equal(resolveAppPassword({ NODE_ENV: 'development' }), null);
});

test('on Railway with no APP_PASSWORD the server refuses to start, before opening the database', () => {
  const volume = fs.mkdtempSync(path.join(os.tmpdir(), 'paintpro-nopass-'));
  try {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TS_NODE_TRANSPILE_ONLY: 'true', RAILWAY_ENVIRONMENT: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume, PORT: '0' };
    const run = spawnSync(process.execPath, ['-r', 'ts-node/register', path.join(__dirname, '../src/simple-app.ts')], {
      env, cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 60000
    });
    assert.notEqual(run.status, 0, 'process exits with an error');
    assert.match(run.stderr + run.stdout, /Refusing to start: APP_PASSWORD is not set/);
    assert.deepEqual(fs.readdirSync(volume), [], 'no database file was created or opened');
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
  }
});

test('Basic header parsing: password may contain colons; malformed headers count as no password', () => {
  assert.equal(parseBasicPassword(basic('pa:ss:word')), 'pa:ss:word');
  assert.equal(parseBasicPassword(basic('pw', '')), 'pw');
  assert.equal(parseBasicPassword(undefined), null);
  assert.equal(parseBasicPassword('Bearer abc'), null);
  assert.equal(parseBasicPassword('Basic ' + Buffer.from('no-colon').toString('base64')), null);
  assert.equal(passwordsMatch('same-password', 'same-password'), true);
  assert.equal(passwordsMatch('same-password', 'same-passwore'), false);
});
