// Runs against an in-memory database (DATABASE_PATH=:memory:, set by `npm test`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/models/database';

before(async () => {
  assert.equal(process.env.DATABASE_PATH, ':memory:', 'run tests with `npm test`');
  await db.ready;
});

after(async () => {
  await db.close();
});

test('add_job_address_columns skips once completed: no backup taken, none deleted, record untouched', async () => {
  const recorded = await db.get(
    "SELECT id, status, completed_at FROM schema_migrations WHERE migration_name = 'add_job_address_columns'"
  );
  assert.equal(recorded?.status, 'completed', 'the first startup records the migration as completed');

  const manager = db as any;
  const calls: string[] = [];
  const originalBackup = manager.createBackup;
  const originalCleanup = manager.cleanupOldBackups;
  manager.createBackup = async () => { calls.push('createBackup'); return null; };
  manager.cleanupOldBackups = async () => { calls.push('cleanupOldBackups'); };
  try {
    // A second startup's run of this migration
    await manager.performSchemaMigration();
  } finally {
    manager.createBackup = originalBackup;
    manager.cleanupOldBackups = originalCleanup;
  }

  assert.deepEqual(calls, [], 'no backup is created and no old backup is cleaned up');
  const after = await db.get(
    "SELECT id, status, completed_at FROM schema_migrations WHERE migration_name = 'add_job_address_columns'"
  );
  assert.deepEqual(after, recorded, 'the migration record is not rewritten');
});
