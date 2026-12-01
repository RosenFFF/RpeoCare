import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'postcss';
import ts from 'typescript';
import {
  flipWorkspaceZone,
  formatSpatialHudMessage,
  resolveSpatialWheelOrder,
} from '../../src/contracts/zones';

test('swap 将激活空间放在上方，翻转后两张卡片交换位置', () => {
  assert.deepEqual(resolveSpatialWheelOrder('local', 'swap'), { top: 'local', bottom: 'remote' });
  const flipped = flipWorkspaceZone('local');
  assert.equal(flipped, 'remote');
  assert.deepEqual(resolveSpatialWheelOrder(flipped, 'swap'), { top: 'remote', bottom: 'local' });
});

test('fixed 在任一空间激活时都保持本地在上、远端在下', () => {
  for (const zone of ['local', 'remote'] as const) {
    assert.deepEqual(resolveSpatialWheelOrder(zone, 'fixed'), { top: 'local', bottom: 'remote' });
  }
});

for (const [zone, space, project, placeholder] of [
  ['local', '本地开发空间', 'repocare-desktop', '连接本机 Git 目录'],
  ['remote', '远端协同空间', 'octocat/Hello-World', '尚未连接远端项目'],
] as const) {
  test(`${space}的 HUD 显示目标空间和项目名，并省略未连接占位词`, () => {
    const connected = formatSpatialHudMessage(zone, project);
    assert.ok(connected.includes(space), connected);
    assert.ok(connected.includes(project), connected);
    const disconnected = formatSpatialHudMessage(zone, placeholder);
    assert.ok(disconnected.includes(space), disconnected);
    assert.equal(disconnected, formatSpatialHudMessage(zone));
    for (const message of [connected, disconnected]) {
      assert.doesNotMatch(message, /未连接|连接本机/);
    }
  });
}

const workspaceDir = 'src/components/workspace';
const workspaceUrl = new URL(`../../${workspaceDir}/`, import.meta.url);
const components = ['spatial-rail.tsx', 'zone-switcher.tsx'];
const componentPath = (file: string) => fileURLToPath(new URL(file, workspaceUrl));
const program = ts.createProgram(components.map(componentPath), { noResolve: true, noLib: true, types: [] });

function sourceOf(file: string) {
  const source = program.getSourceFile(componentPath(file));
  assert.ok(source, `缺少 ${file}`);
  return source;
}

function visit(node: ts.Node, inspect: (child: ts.Node) => void) {
  inspect(node);
  node.forEachChild(child => visit(child, inspect));
}

function isModuleReference(literal: ts.StringLiteralLike) {
  const parent = literal.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === literal;
  if (ts.isExternalModuleReference(parent)) return true;
  if (ts.isLiteralTypeNode(parent)) return ts.isImportTypeNode(parent.parent);
  return ts.isCallExpression(parent) && parent.arguments[0] === literal &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(parent.expression) && parent.expression.text === 'require'));
}

// Binding the program also sets parent pointers used to identify module references and JSX attributes.
const checker = program.getTypeChecker();
for (const file of components) {
  test(`${file} 声明 use client，且没有 src/server 导入`, () => {
    const source = sourceOf(file);
    const directives: string[] = [];
    for (const statement of source.statements) {
      if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
      directives.push(statement.expression.text);
    }
    assert.ok(directives.includes('use client'), `${file} 缺少 use client 指令`);
    visit(source, node => {
      if (!ts.isStringLiteralLike(node) || !isModuleReference(node)) return;
      const target = node.text.startsWith('.')
        ? posix.join(workspaceDir, node.text)
        : posix.normalize(node.text.replace(/^@\//, 'src/'));
      assert.doesNotMatch(target, /^\/?src\/server(?:\/|$)/, `${file} 导入了 ${node.text}`);
    });
  });
}

test('zone-switcher 的轮转按钮和空间卡片使用对应的 JSX 类名', () => {
  const tagsByClass = new Map<string, Set<string>>();
  visit(sourceOf('zone-switcher.tsx'), node => {
    if (!ts.isJsxAttribute(node) || node.name.getText() !== 'className' || !node.initializer) return;
    const tag = node.parent.parent.tagName.getText();
    visit(node.initializer, value => {
      if (!ts.isStringLiteralLike(value) && !ts.isTemplateLiteralToken(value)) return;
      for (const name of value.text.split(/\s+/).filter(Boolean)) {
        const tags = tagsByClass.get(name) ?? new Set<string>();
        tags.add(tag);
        tagsByClass.set(name, tags);
      }
    });
  });
  assert.ok(tagsByClass.get('rc-hub-dial')?.has('button'), '缺少 button.rc-hub-dial');
  assert.ok(tagsByClass.has('rc-pole-card'), '缺少 .rc-pole-card');
});

test('spatial-rail 提供 SpatialRail 和 SpatialTransitionHud 两个组件的具名导出', () => {
  const moduleSymbol = checker.getSymbolAtLocation(sourceOf('spatial-rail.tsx'));
  assert.ok(moduleSymbol);
  const exports = checker.getExportsOfModule(moduleSymbol);
  for (const name of ['SpatialRail', 'SpatialTransitionHud']) {
    const exported = exports.find(symbol => symbol.name === name);
    assert.ok(exported, `缺少具名导出 ${name}`);
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    assert.ok(symbol.flags & ts.SymbolFlags.Value, `${name} 必须是运行时导出`);
  }
});

function readCss(file: string) {
  return parse(readFileSync(new URL(file, workspaceUrl), 'utf8'), { from: file });
}

for (const [file, ...expected] of [
  ['zone-switcher.css', 'rc-orbit-up-to-top', 'rc-orbit-down-to-bottom'],
  ['desktop-shell.css', 'rc-world-swap-to-remote', 'rc-world-swap-to-local'],
]) {
  test(`${file} 定义两个方向的轮转关键帧`, () => {
    const names = new Set<string>();
    readCss(file).walkAtRules('keyframes', rule => {
      if (rule.nodes?.some(step => step.type === 'rule')) names.add(rule.params);
    });
    for (const name of expected) assert.ok(names.has(name), `${file} 缺少 @keyframes ${name}`);
  });
}

test('spatial-rail.css 响应减少动态效果偏好', () => {
  const queries: string[] = [];
  readCss('spatial-rail.css').walkAtRules('media', rule => { queries.push(rule.params); });
  assert.ok(queries.some(query => /^\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)$/i.test(query)));
});

test('spatial-rail.css 的非零像素字号至少为 10.5px', () => {
  readCss('spatial-rail.css').walkDecls(/^font-size$/i, decl => {
    const pixels = /(?:^|[^\w.+-])([+-]?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?)px\b/gi;
    for (const [, value] of decl.value.matchAll(pixels)) {
      const size = Number(value);
      assert.ok(size === 0 || size >= 10.5, `第 ${decl.source?.start?.line} 行：${decl.toString()}`);
    }
  });
});

test('spatial-rail.css 不对 all 应用过渡', () => {
  readCss('spatial-rail.css').walkDecls(/^(?:transition|transition-property)$/i, decl => {
    assert.doesNotMatch(decl.value, /(?:^|[\s,])all(?=[\s,]|$)/i, decl.toString());
  });
});
