import assert from 'node:assert/strict';
import test from 'node:test';
import type { RepoSnapshot } from '../../src/contracts/audit';
import { runRules } from '../../src/server/audit/rules';

const repositoryUrl = 'https://gitee.com/openatom/demo';
const commitSha = '0123456789abcdef0123456789abcdef01234567';
const nativeRules = [
  ['issue-template', '.gitee/ISSUE_TEMPLATE/bug.md'],
  ['pr-template', '.gitee/PULL_REQUEST_TEMPLATE.md'],
  ['ci', '.gitee/workflows/ci.yml'],
] as const;

function snapshot(sha = commitSha, extraPaths: string[] = []): RepoSnapshot {
  const paths = ['README.md', 'LICENSE', 'package.json', ...nativeRules.map(([, path]) => path), ...extraPaths];
  return {
    repository: {
      sourceKind: 'gitee', owner: 'openatom', name: 'demo', fullName: 'openatom/demo',
      url: repositoryUrl, description: '', branch: 'main', sha, language: 'TypeScript',
    },
    files: paths.map(path => ({ path, sha: 'b'.repeat(40) })),
    contents: [{ path: 'package.json', content: '{"scripts":{"test":"node --test"}}', truncated: false }],
    treeTruncated: false,
    warnings: [],
  };
}

for (const [id, path] of nativeRules) {
  test(`Gitee 规则 ${id} 识别 ${path} 并关联固定提交的文件证据`, () => {
    const check = runRules(snapshot()).find(result => result.id === id);
    assert.ok(check);
    assert.equal(check.status, 'pass');
    assert.equal(check.evidence.find(item => item.path === path)?.url, `${repositoryUrl}/blob/${commitSha}/${path}`);
  });
}

test('Gitee 项目说明、许可和测试入口的证据指向同一固定提交', () => {
  const checks = runRules(snapshot());
  for (const [id, path] of [['readme', 'README.md'], ['license', 'LICENSE'], ['test-entry', 'package.json']]) {
    const check = checks.find(result => result.id === id);
    assert.equal(check?.evidence.find(item => item.path === path)?.url, `${repositoryUrl}/blob/${commitSha}/${path}`);
  }
});

test('Gitee 证据链接逐段编码中文、空格、井号、问号和百分号', () => {
  const path = 'docs/PULL_REQUEST_TEMPLATE/修复 #1?50%.md';
  const check = runRules(snapshot(commitSha, [path])).find(result => result.id === 'pr-template');
  assert.equal(
    check?.evidence.find(item => item.path === path)?.url,
    `${repositoryUrl}/blob/${commitSha}/docs/PULL_REQUEST_TEMPLATE/%E4%BF%AE%E5%A4%8D%20%231%3F50%25.md`,
  );
});

for (const sha of ['main', commitSha.slice(0, 39), commitSha + '0', commitSha.slice(0, 39) + 'g']) {
  test(`Gitee 提交标识 ${sha} 无效时所有证据均省略外链`, () => {
    const evidence = runRules(snapshot(sha)).flatMap(check => check.evidence);
    assert.ok(evidence.some(item => item.path === 'README.md'));
    assert.ok(evidence.some(item => item.path === '/'));
    for (const item of evidence) assert.equal(item.url, undefined, item.path);
  });
}
