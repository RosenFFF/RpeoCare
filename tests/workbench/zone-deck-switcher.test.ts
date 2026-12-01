import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { test } from 'node:test';
import { parse } from 'postcss';
import ts from 'typescript';
import {
  WORKSPACE_ZONE_META,
  flipWorkspaceZone,
  resolveZoneTransitionDirection,
} from '../../src/contracts/zones';

test('从任一分区翻转一次进入另一区，再翻转一次回到起点', () => {
  for (const [start, next] of [['local', 'remote'], ['remote', 'local']] as const) {
    const flipped = flipWorkspaceZone(start);
    assert.equal(flipped, next);
    assert.equal(flipWorkspaceZone(flipped), start);
  }
});

test('本地与远端使用各自的色温、直达快捷键和默认路由，共用翻转快捷键', () => {
  assert.partialDeepStrictEqual(WORKSPACE_ZONE_META, {
    local: { tone: 'pine', shortcut: 'Alt + 1', flipShortcut: 'Alt + Z', defaultHref: '/local' },
    remote: { tone: 'indigo', shortcut: 'Alt + 2', flipShortcut: 'Alt + Z', defaultHref: '/overview' },
  });
});

test('卡片转场方向由目标分区决定', () => {
  assert.equal(resolveZoneTransitionDirection('local'), 'to-local');
  assert.equal(resolveZoneTransitionDirection('remote'), 'to-remote');
});

const workspaceDir = 'src/components/workspace';
const workspaceUrl = new URL(`../../${workspaceDir}/`, import.meta.url);

for (const file of ['zone-switcher.tsx', 'spatial-rail.tsx']) {
  test(`${file} 客户端组件的模块导入不指向 src/server`, () => {
    const source = readFileSync(new URL(file, workspaceUrl), 'utf8');
    const { importedFiles } = ts.preProcessFile(source, true, true);
    for (const { fileName } of importedFiles) {
      const modulePath = fileName.startsWith('.')
        ? posix.join(workspaceDir, fileName)
        : posix.normalize(fileName.replace(/^@\//, 'src/'));
      assert.doesNotMatch(modulePath, /^\/?src\/server(?:\/|$)/, `客户端组件导入了 ${fileName}`);
    }
  });
}

function readWorkspaceCss(file: string) {
  return parse(readFileSync(new URL(file, workspaceUrl), 'utf8'), { from: file });
}

const collapsibleStyles = ['zone-switcher.css', 'desktop-shell.css'];
for (const file of [...collapsibleStyles, 'spatial-rail.css']) {
  test(`${file} 禁止对所有属性应用过渡`, () => {
    const css = readWorkspaceCss(file);
    css.walkDecls(/^(?:transition|transition-property)$/i, declaration => {
      assert.doesNotMatch(declaration.value, /(?:^|[\s,])all(?=[\s,]|$)/i, declaration.toString());
    });
  });

  test(`${file} 为减少动态效果偏好提供转场降级`, () => {
    const css = readWorkspaceCss(file);
    let hasFallback = false;
    css.walkAtRules('media', media => {
      if (!/^\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)$/i.test(media.params)) return;
      media.walkDecls(/^(?:animation|transition|transform)(?:-duration)?$/, declaration => {
        if (/^(?:none$|opacity\b|0(?:\.\d+)?m?s$)/i.test(declaration.value)) hasFallback = true;
      });
    });
    assert.ok(hasFallback, '减少动态效果的媒体查询应实际关闭或简化转场');
  });
}

for (const file of collapsibleStyles) {
  test(`${file} 为折叠的侧边栏提供样式`, () => {
    const css = readWorkspaceCss(file);
    let hasCollapsedRule = false;
    css.walkRules(rule => {
      if (/:root\[\s*data-sidebar-collapsed\s*=\s*(?:"true"|'true'|true)\s*\]/.test(rule.selector)
        && rule.nodes.some(node => node.type === 'decl')) {
        hasCollapsedRule = true;
      }
    });
    assert.ok(hasCollapsedRule, '折叠状态的选择器应包含样式声明');
  });
}

test('normalizeRepositoryKey 与 isCliSnapshotWorkspace 在前后端共享契约中保持一致', async () => {
  const { CLI_SNAPSHOT_ROOT_PREFIX, isCliSnapshotWorkspace, normalizeRepositoryKey } = await import('../../src/contracts/zones');
  assert.equal(
    normalizeRepositoryKey('https://GitHub.com/Org/Repo.git/'),
    normalizeRepositoryKey('https://github.com/org/repo'),
  );
  assert.equal(
    normalizeRepositoryKey('https://gitee.com/team/app.git'),
    'https://gitee.com/team/app',
  );
  assert.equal(isCliSnapshotWorkspace({ rootPath: `${CLI_SNAPSHOT_ROOT_PREFIX} demo` }), true);
  assert.equal(isCliSnapshotWorkspace({ rootPath: '/tmp/any', source: 'cli-snapshot' }), true);
  assert.equal(isCliSnapshotWorkspace({ rootPath: '/tmp/repo', source: 'mounted' }), false);
  assert.equal(isCliSnapshotWorkspace(null), false);
});
