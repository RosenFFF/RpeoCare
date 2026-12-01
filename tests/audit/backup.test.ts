import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

test('在线备份包含已提交的 WAL 数据，但只有明确选择时才复制主密钥', () => {
  const root = mkdtempSync(join(tmpdir(), 'repocare-backup-'));
  const source = join(root, 'source.sqlite'), database = new DatabaseSync(source);
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/backup.ts', ...args], {
    encoding: 'utf8', env: { ...process.env, REPOCARE_DB_PATH: source, REPOCARE_MASTER_KEY: '' },
  });
  try {
    database.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE probe (value TEXT); INSERT INTO probe VALUES ('已提交');");
    writeFileSync(join(root, '.model-key'), 'mock-key');
    const ordinary = join(root, 'ordinary'), sensitive = join(root, 'sensitive');
    const result = run(ordinary);
    assert.equal(result.status, 0, result.stderr); assert.equal(existsSync(join(ordinary, '.model-key')), false);
    const restored = new DatabaseSync(join(ordinary, 'repocare.sqlite'), { readOnly: true });
    try { assert.equal(restored.prepare('SELECT value FROM probe').get()?.value, '已提交'); } finally { restored.close(); }
    const included = run('--include-key', sensitive);
    assert.equal(included.status, 0, included.stderr); assert.match(included.stderr, /安全警告/);
    assert.equal(readFileSync(join(sensitive, '.model-key'), 'utf8'), 'mock-key');
    assert.notEqual(run(sensitive).status, 0);
  } finally { database.close(); rmSync(root, { recursive: true, force: true }); }
});
