import assert from 'node:assert/strict';
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test, type TestContext } from 'node:test';
import type { Draft } from '../../src/contracts/workbench';

const directory = mkdtempSync(join(tmpdir(), 'repocare-remote-providers-'));
const masterKey = randomBytes(32);
const giteeOrigin = 'https://gitee.com';
const repoUrl = giteeOrigin + '/org/project';
const repoPath = '/api/v5/repos/org/project';
const baseSha = 'a'.repeat(40);
const token = 'test-only-gitee-token';
const profile = { id: 27, login: 'maintainer', name: '测试维护者', avatar_url: giteeOrigin + '/avatar.png' };

before(() => {
  mock.property(process, 'env', {
    ...process.env,
    REPOCARE_DB_PATH: join(directory, 'test.sqlite'),
    REPOCARE_MASTER_KEY: masterKey.toString('hex'),
    REPOCARE_GITEE_TOKEN: '',
    REPOCARE_GITHUB_TOKEN: '',
  });
  mock.method(globalThis, 'fetch', async () => assert.fail('测试尚未配置此请求'));
});

after(async () => {
  try {
    const { db } = await import('../../src/server/audit/store');
    db().close();
  } finally {
    mock.restoreAll();
    rmSync(directory, { recursive: true, force: true });
  }
});

type Respond = (request: Request, url: URL) => Response | undefined | Promise<Response | undefined>;

function mockApi(t: TestContext, origin: string, respond: Respond) {
  const failures: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    try {
      assert.equal(url.origin, origin);
      const response = await respond(request, url);
      assert.ok(response, `未预期的请求：${request.method} ${url.pathname}${url.search}`);
      return response;
    } catch (error) {
      // 即使业务代码把读取失败降级为警告，也要报告不符合协议的请求。
      failures.push(error);
      return new Response(null, { status: 400 });
    }
  });
  t.after(() => { if (failures.length) throw failures[0]; });
}

function userResponse(request: Request) {
  assert.equal(request.method, 'GET');
  assert.equal(request.url, giteeOrigin + '/api/v5/user');
  assert.equal(request.headers.get('authorization'), `token ${token}`);
  return Response.json(profile);
}

test('两个平台的 HTTPS 和本地 Git 远端都解析为不含凭据的公开仓库地址', async () => {
  const { parseRemoteRepositoryUrl, tryParseGitRemoteUrl } = await import('../../src/server/remote/url');
  for (const provider of ['github', 'gitee'] as const) {
    const host = provider + '.com';
    const url = `https://${host}/Org/Project`;
    const repository = { provider, owner: 'Org', name: 'Project', fullName: 'Org/Project', url };
    for (const input of [url, url + '.git', url + '.git/']) {
      assert.deepEqual(parseRemoteRepositoryUrl(input), repository);
      assert.deepEqual(tryParseGitRemoteUrl(input), repository);
    }
    assert.deepEqual(tryParseGitRemoteUrl(`git@${host}:Org/Project.git`), repository);
    assert.deepEqual(tryParseGitRemoteUrl(`ssh://git@${host}/Org/Project.git`), repository);
    const withCredentials = `https://test-user:test%40password@${host}/Org/Project.git`;
    assert.deepEqual(tryParseGitRemoteUrl(withCredentials), repository);
    assert.throws(() => parseRemoteRepositoryUrl(withCredentials), (error: Error) => {
      assert.doesNotMatch(error.message, /test-user|password/);
      return true;
    });
  }
});

test('公开地址和本地远端均拒绝伪装域名、路径穿越和查询串', async () => {
  const { parseRemoteRepositoryUrl, tryParseGitRemoteUrl } = await import('../../src/server/remote/url');
  for (const input of [
    'https://github.com.example.org/org/project',
    'https://example.org/org/project',
    'https://gitee.com/org/../org/project',
    'https://github.com/org/..',
    'https://gitee.com/org/%2e%2e',
    repoUrl + '?ref=main',
    repoUrl + '#main',
  ]) {
    assert.throws(() => parseRemoteRepositoryUrl(input), Error, input);
    assert.equal(tryParseGitRemoteUrl(input), null, input);
  }
  assert.equal(tryParseGitRemoteUrl('git@gitee.com.example.org:org/project.git'), null);
});

test('Gitee 令牌经身份验证后以 AES-256-GCM 入库，摘要脱敏且可解绑', async t => {
  const { saveGiteeToken, giteeAccountSummary, giteeAccount, removeGiteeAccount } =
    await import('../../src/server/gitee/connection');
  const { db } = await import('../../src/server/audit/store');
  const owner = 'account-test';
  let verifications = 0;
  mockApi(t, giteeOrigin, request => {
    verifications++;
    return userResponse(request);
  });
  assert.equal(giteeAccount(owner), null);
  const saved = await saveGiteeToken(owner, token);
  assert.equal(verifications, 1);
  assert.ok(Number.isFinite(Date.parse(saved.updatedAt)));
  const summary = {
    login: profile.login, name: profile.name, avatarUrl: profile.avatar_url, canWrite: true, updatedAt: saved.updatedAt,
  };
  assert.deepEqual(saved, summary);
  assert.deepEqual(giteeAccountSummary(owner), summary);
  assert.deepEqual(giteeAccount(owner), { ...summary, token });

  const row = db().prepare('SELECT * FROM gitee_accounts WHERE owner = ?').get(owner);
  assert.ok(row && typeof row.secret === 'string');
  assert.ok(!JSON.stringify(row).includes(token));
  const parts = row.secret.split('.');
  assert.equal(parts.length, 4);
  const [version, iv, tag, encrypted] = parts;
  assert.equal(version, 'v1');
  const decipher = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(iv, 'base64'));
  decipher.setAAD(Buffer.from('gitee:' + owner));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const cleartext = Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()]);
  assert.deepEqual(JSON.parse(cleartext.toString('utf8')), { token, canWrite: true });

  assert.equal(removeGiteeAccount(owner), true);
  assert.equal(giteeAccountSummary(owner), null);
  assert.equal(giteeAccount(owner), null);
  assert.equal(removeGiteeAccount(owner), false);
});

test('Gitee 拒绝替换令牌时保留原账户和凭据', async t => {
  const { saveGiteeToken, giteeAccount } = await import('../../src/server/gitee/connection');
  const owner = 'rebind-test';
  const rejectedToken = 'test-only-rejected-token';
  mockApi(t, giteeOrigin, request => {
    if (request.headers.get('authorization') === 'token ' + rejectedToken) {
      assert.equal(request.method, 'GET');
      assert.equal(request.url, giteeOrigin + '/api/v5/user');
      return new Response(null, { status: 401 });
    }
    return userResponse(request);
  });
  const saved = await saveGiteeToken(owner, token);
  await assert.rejects(saveGiteeToken(owner, rejectedToken), /401/);
  assert.deepEqual(giteeAccount(owner), { ...saved, token });
});

test('Gitee 采集固定提交，解码模板内容并在读取前过滤符号链接', async t => {
  const { getGiteeRepository, collectGiteeRepository } = await import('../../src/server/gitee/audit-collector');
  const branch = 'release/stable';
  const templates = [
    { path: '.gitee/ISSUE_TEMPLATE/bug.md', sha: 'b'.repeat(40), content: '请提供复现步骤。\n' },
    { path: '.gitee/PULL_REQUEST_TEMPLATE.md', sha: 'c'.repeat(40), content: '请描述验证结果。\n' },
  ];
  const files = templates.map(({ path, sha, content }) => ({
    path, sha, size: Buffer.byteLength(content), type: 'blob', mode: '100644',
  }));
  mockApi(t, giteeOrigin, (request, url) => {
    assert.equal(request.method, 'GET');
    if (url.pathname === repoPath) {
      return Response.json({ private: false, default_branch: branch, description: '维护样例', language: 'TypeScript' });
    }
    if (url.pathname === repoPath + '/commits') {
      assert.equal(url.searchParams.get('sha'), branch);
      assert.equal(url.searchParams.get('per_page'), '1');
      return Response.json([{ sha: baseSha }]);
    }
    if (url.pathname === repoPath + '/git/trees/' + baseSha) {
      assert.equal(url.searchParams.get('recursive'), '1');
      return Response.json({ truncated: false, tree: [
        ...files, { path: 'README.md', sha: 'd'.repeat(40), mode: '120000', type: 'blob' },
      ] });
    }
    const template = templates.find(file => url.pathname === repoPath + '/git/blobs/' + file.sha);
    if (template) return Response.json({ encoding: 'base64', content: Buffer.from(template.content).toString('base64') });
  });
  const signal = new AbortController().signal;
  const repository = await getGiteeRepository(repoUrl + '.git', signal);
  assert.equal(repository.sourceKind, 'gitee');
  assert.equal(repository.url, repoUrl);
  assert.equal(repository.branch, branch);
  assert.equal(repository.sha, baseSha);
  const snapshot = await collectGiteeRepository(repository, signal);
  assert.deepEqual(snapshot.repository, repository);
  assert.deepEqual(snapshot.files.map(file => file.path).sort(), templates.map(file => file.path).sort());
  assert.deepEqual(snapshot.contents.map(({ path, content }) => [path, content]).sort(),
    templates.map(({ path, content }) => [path, content]).sort());
  assert.equal(snapshot.treeTruncated, true);
});

for (const provider of ['github', 'gitee'] as const) {
  test(`网关将 ${provider} 仓库和固定提交目录请求发送到对应平台`, async t => {
    const { getRemoteRepository, collectRemoteRepository } = await import('../../src/server/remote/gateway');
    const url = `https://${provider}.com/org/project`;
    const origin = provider === 'github' ? 'https://api.github.com' : giteeOrigin;
    const prefix = provider === 'github' ? '/repos/org/project' : repoPath;
    mockApi(t, origin, (request, url) => {
      assert.equal(request.method, 'GET');
      if (url.pathname === prefix) return Response.json({ private: false, default_branch: 'main' });
      if (url.pathname === prefix + '/commits' && url.searchParams.get('sha') === 'main') {
        return Response.json([{ sha: baseSha }]);
      }
      if (url.pathname === prefix + '/git/trees/' + baseSha && url.searchParams.get('recursive') === '1') {
        return Response.json({ truncated: false, tree: [{ type: 'blob', mode: '100644', path: 'src/app.ts', sha: 'e'.repeat(40) }] });
      }
    });
    const signal = new AbortController().signal;
    const repository = await getRemoteRepository(undefined, url, signal);
    assert.equal(repository.sourceKind, provider);
    const snapshot = await collectRemoteRepository(undefined, repository, signal);
    assert.equal(snapshot.repository.sha, baseSha);
    assert.deepEqual(snapshot.files.map(file => file.path), ['src/app.ts']);
  });
}

test('网关将 Gitee 字母数字 Issue 编号映射为不同的正整数，并能据此读取原 Issue', async t => {
  const { listRemoteItemsPage, getRemoteItem } = await import('../../src/server/remote/gateway');
  const issues = ['I9TEST1', 'I9TEST2'].map((number, index) => ({
    id: 85001 + index, number, title: '问题 ' + number, body: '问题说明', html_url: repoUrl + '/issues/' + number,
    state: 'open', updated_at: '2026-01-15T00:00:00Z', user: { login: 'reporter' }, labels: [], comments: 0,
  }));
  const detailReads: string[] = [];
  let listReads = 0;
  mockApi(t, giteeOrigin, (request, url) => {
    assert.equal(request.method, 'GET');
    if (url.pathname === repoPath + '/issues') {
      assert.equal(url.searchParams.get('page'), '1');
      return Response.json(listReads++ === 0 ? issues : [...issues].reverse());
    }
    for (const issue of issues) {
      const path = repoPath + '/issues/' + issue.number;
      if (url.pathname === path) {
        detailReads.push(issue.number);
        return Response.json({ ...issue, body: '详情 ' + issue.number });
      }
      if (url.pathname === path + '/comments') return Response.json([]);
    }
  });
  const owner = 'issue-test';
  const { items } = await listRemoteItemsPage(owner, repoUrl, 'issues');
  assert.equal(items.length, issues.length);
  assert.equal(new Set(items.map(item => item.number)).size, issues.length);
  for (const issue of issues) {
    const listed = items.find(item => item.url === issue.html_url);
    assert.ok(listed);
    assert.ok(Number.isSafeInteger(listed.number) && listed.number > 0);
    const detail = await getRemoteItem(owner, repoUrl, 'issues', listed.number);
    assert.equal(detail.number, listed.number);
    assert.equal(detail.url, listed.url);
    assert.equal(detail.body, '详情 ' + issue.number);
  }
  assert.deepEqual(detailReads, issues.map(issue => issue.number));
  const refreshed = await listRemoteItemsPage(owner, repoUrl, 'issues');
  assert.deepEqual(new Map(refreshed.items.map(item => [item.url, item.number])),
    new Map(items.map(item => [item.url, item.number])));
});

test('Gitee 文件草稿仅写入新分支，并从该分支创建可核对的草稿 PR', async t => {
  const { saveGiteeToken } = await import('../../src/server/gitee/connection');
  const { publishRemoteFileDrafts, checkRemotePublication, PublishPreconditionError } =
    await import('../../src/server/remote/gateway');
  const owner = 'publication-test';
  const path = 'CONTRIBUTING.md';
  const draft: Draft = {
    id: 'contributing-draft', kind: 'file', repoUrl, path, title: '补充贡献指南', before: '', content: '请附上测试结果。\n',
    baseSha, branch: 'main', status: 'draft', revision: 1, createdAt: '2026-01-15T00:00:00Z',
  };
  const number = 17;
  const publishedUrl = repoUrl + '/pulls/' + number;
  const bytes = Buffer.from(draft.content, 'utf8');
  const fileSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const changeSha = 'd'.repeat(40);
  const baseCommit = { sha: baseSha };
  const changes: string[] = [];
  let pullReads = 0;
  let branch = '';
  const pull = () => ({
    number, html_url: publishedUrl, state: 'open', draft: true, merged: false,
    head: { ref: branch, sha: changeSha, repo: { html_url: repoUrl, full_name: 'org/project' } },
    base: { ref: 'main', sha: baseSha, repo: { html_url: repoUrl, full_name: 'org/project' } },
  });
  mockApi(t, giteeOrigin, async (request, url) => {
    if (url.pathname === '/api/v5/user') return userResponse(request);
    assert.equal(request.headers.get('authorization'), 'token ' + token);
    if (request.method === 'GET') {
      if (url.pathname === repoPath) {
        return Response.json({ full_name: 'org/project', default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname === repoPath + '/branches/main') return Response.json({ name: 'main', commit: baseCommit });
      if (branch && url.pathname === repoPath + '/branches/' + encodeURIComponent(branch)) {
        return Response.json({ name: branch, commit: { sha: changes.includes('写入文件') ? changeSha : baseSha } });
      }
      if (url.pathname === repoPath + '/git/trees/' + baseSha) {
        assert.equal(url.searchParams.get('recursive'), '1');
        return Response.json({ truncated: false, tree: [] });
      }
      if (url.pathname === repoPath + '/pulls/' + number && changes.includes('创建草稿 PR')) {
        pullReads++;
        return Response.json(pull());
      }
      return;
    }
    assert.equal(request.method, 'POST');
    const body = await request.json();
    if (url.pathname === repoPath + '/branches') {
      assert.ok([baseSha, 'main'].includes(body.refs));
      assert.equal(typeof body.branch_name, 'string');
      assert.ok(body.branch_name && body.branch_name !== 'main');
      branch = body.branch_name;
      changes.push('创建分支');
      return Response.json({ name: branch, commit: baseCommit }, { status: 201 });
    }
    if (url.pathname === repoPath + '/contents/' + path) {
      assert.ok(branch);
      assert.equal(body.branch, branch);
      assert.equal(body.content, bytes.toString('base64'));
      changes.push('写入文件');
      return Response.json({ content: { path, sha: fileSha }, commit: { sha: changeSha, parents: [baseCommit] } }, { status: 201 });
    }
    if (url.pathname === repoPath + '/pulls') {
      assert.ok(branch);
      assert.ok([branch, 'org:' + branch].includes(body.head));
      assert.equal(body.base, 'main');
      assert.match(body.title, /^\[Draft\]/);
      assert.equal(body.draft, true);
      changes.push('创建草稿 PR');
      return Response.json(pull(), { status: 201 });
    }
  });
  await saveGiteeToken(owner, token);
  const staleDraft = { ...draft, baseSha: 'e'.repeat(40) };
  await assert.rejects(publishRemoteFileDrafts(owner, [staleDraft]), PublishPreconditionError);
  assert.deepEqual(changes, []);
  const url = await publishRemoteFileDrafts(owner, [draft]);
  assert.equal(url, publishedUrl);
  const checked = await checkRemotePublication(owner, { ...draft, publishedUrl: url, publication: { branch } });
  assert.equal(pullReads, 1);
  assert.equal(checked.url, publishedUrl);
  assert.equal(checked.branch, branch);
  assert.equal(checked.state, 'open');
  assert.equal(checked.verification, 'not-verified');
  assert.deepEqual(changes, ['创建分支', '写入文件', '创建草稿 PR']);
});
