// Which database file the app opens. Pure function tests: no database is opened.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveDatabasePath, isProductionEnv } from '../src/models/databasePath';

let volume: string;

before(() => {
  volume = fs.mkdtempSync(path.join(os.tmpdir(), 'paintpro-volume-'));
});

after(() => {
  fs.rmSync(volume, { recursive: true, force: true });
});

test('the Railway volume is used when NODE_ENV is not set (the 2026-12-14 incident)', () => {
  const env = { RAILWAY_ENVIRONMENT: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume };
  assert.equal(resolveDatabasePath(env, '/app'), path.join(volume, 'painting_business.db'));
});

test('the Railway volume is used when NODE_ENV is production', () => {
  const env = { NODE_ENV: 'production', RAILWAY_ENVIRONMENT: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume };
  assert.equal(resolveDatabasePath(env, '/app'), path.join(volume, 'painting_business.db'));
});

test('the Railway volume is used whatever NODE_ENV says, even outside production', () => {
  const env = { NODE_ENV: 'development', RAILWAY_VOLUME_MOUNT_PATH: volume };
  assert.equal(resolveDatabasePath(env, '/app'), path.join(volume, 'painting_business.db'));
});

test('DATABASE_PATH overrides everything (tests use :memory:)', () => {
  const env = { DATABASE_PATH: ':memory:', RAILWAY_ENVIRONMENT: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume };
  assert.equal(resolveDatabasePath(env, '/app'), ':memory:');
});

test('on Railway with no volume it refuses to start instead of falling back', () => {
  assert.throws(
    () => resolveDatabasePath({ RAILWAY_ENVIRONMENT: 'production' }, '/app'),
    /Refusing to start: production with no RAILWAY_VOLUME_MOUNT_PATH/
  );
});

test('with NODE_ENV=production and no volume it refuses to start', () => {
  assert.throws(
    () => resolveDatabasePath({ NODE_ENV: 'production' }, '/app'),
    /Refusing to start/
  );
});

test('a volume path that does not exist is refused, not created', () => {
  const missing = path.join(volume, 'not-mounted');
  assert.throws(
    () => resolveDatabasePath({ RAILWAY_ENVIRONMENT: 'production', RAILWAY_VOLUME_MOUNT_PATH: missing }, '/app'),
    /Refusing to start: cannot use the Railway volume .* does not exist/
  );
  assert.equal(fs.existsSync(missing), false);
});

test('a volume path that is a file, not a directory, is refused', () => {
  const file = path.join(volume, 'a-file');
  fs.writeFileSync(file, '');
  assert.throws(
    () => resolveDatabasePath({ RAILWAY_ENVIRONMENT: 'production', RAILWAY_VOLUME_MOUNT_PATH: file }, '/app'),
    /is not a directory/
  );
});

test('a volume path that is not writable is refused', () => {
  const env = { RAILWAY_ENVIRONMENT: 'production', RAILWAY_VOLUME_MOUNT_PATH: '/data' };
  const notWritable = (dir: string) => { throw new Error(`Database directory ${dir} is not writable`); };
  assert.throws(() => resolveDatabasePath(env, '/app', notWritable), /is not writable/);
});

test('local development with no Railway variables uses the working directory', () => {
  assert.equal(resolveDatabasePath({}, '/Users/me/invoice'), path.join('/Users/me/invoice', 'painting_business.db'));
  assert.equal(resolveDatabasePath({ NODE_ENV: 'development' }, '/Users/me/invoice'), path.join('/Users/me/invoice', 'painting_business.db'));
});

test('production is NODE_ENV=production or any Railway environment', () => {
  assert.equal(isProductionEnv({ NODE_ENV: 'production' }), true);
  assert.equal(isProductionEnv({ RAILWAY_ENVIRONMENT: 'production' }), true);
  assert.equal(isProductionEnv({}), false);
  assert.equal(isProductionEnv({ NODE_ENV: 'test' }), false);
});
