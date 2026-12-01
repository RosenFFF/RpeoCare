import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { GET } from '../../src/app/api/auth/session/route';
import { db } from '../../src/server/audit/store';
import { authDb, hash } from '../../src/server/github/connection';
import { saveProject } from '../../src/server/workbench/store';

const directory = mkdtempSync(join(tmpdir(), 'repocare-welcome-'));
process.env.REPOCARE_DB_PATH = join(directory, 'test.sqlite');
process.env.REPOCARE_REQUIRE_LOGIN = 'false';
after(() => { db().close(); rmSync(directory, { recursive: true, force: true }); });

async function action(cookie = '') {
  const response = await GET(new NextRequest('http://localhost/api/auth/session?view=welcome', { headers: { cookie } }));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json();
}

test('guests are prompted only without a connected repository; previews never count as a connection', async () => {
  const owner = randomUUID();
  const cookie = `repocare_audit_session=${owner}`;
  const project = { repoUrl: 'https://github.com/example/repo', fullName: 'example/repo', branch: 'main' };
  assert.deepEqual(await action(), { projectAction: 'connect' });
  for (const sourceKind of ['sample', 'local'] as const) {
    saveProject(owner, { ...project, sourceKind });
    assert.deepEqual(await action(cookie), { projectAction: 'connect' });
  }
  saveProject(owner, { ...project, sourceKind: 'local', connectedRepoUrl: project.repoUrl });
  assert.deepEqual(await action(cookie), { projectAction: null });
  saveProject(owner, { ...project, sourceKind: 'github' });
  assert.deepEqual(await action(cookie), { projectAction: null });
  assert.deepEqual(await action(), { projectAction: 'connect' });
});

test('a real login suppresses the hint without a GitHub identity, while a login-only workspace directs guests to login', async () => {
  const token = 'a'.repeat(64);
  authDb().prepare('INSERT INTO login_sessions(hash,owner,expires) VALUES (?,?,?)').run(hash(token), randomUUID(), Date.now() + 60000);
  assert.deepEqual(await action(`repocare_login=${token}`), { projectAction: null });
  process.env.REPOCARE_REQUIRE_LOGIN = 'true';
  try {
    assert.deepEqual(await action(), { projectAction: 'login' });
    assert.deepEqual(await action(`repocare_login=${token}`), { projectAction: null });
  } finally { process.env.REPOCARE_REQUIRE_LOGIN = 'false'; }
});
