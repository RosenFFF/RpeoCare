import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseCss } from 'postcss';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const widget = 'src/features/studio/assistant-widget.tsx';
const settings = 'src/features/settings/settings-view.tsx';
const coreViews = [
  'src/components/workspace/zone-switcher.tsx',
  'src/components/workspace/spatial-rail.tsx',
  'src/features/desktop-chat/claude-desk-view.tsx',
  widget,
  'src/features/studio/studio-command-dock.tsx',
  'src/features/overview/overview-view.tsx',
  'src/features/overview/project-showcase.tsx',
  'src/features/workbench/git-items.tsx',
  'src/features/drafts/draft-workspace.tsx',
  settings,
];

function readSource(file: string) {
  return readFileSync(join(root, file), 'utf8');
}

function sourceFiles(dir: string, extension: RegExp) {
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && extension.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
}

function componentAndFeatureFiles() {
  return ['src/components', 'src/features'].flatMap((dir) => sourceFiles(dir, /\.tsx?$/));
}

function frontendFiles(extension: RegExp) {
  return ['src/app', 'src/components', 'src/features', 'src/shared'].flatMap((dir) => sourceFiles(dir, extension));
}

function parse(file: string) {
  return ts.createSourceFile(file, readSource(file), ts.ScriptTarget.Latest, true);
}

function nodesOf<T extends ts.Node>(rootNode: ts.Node, matches: (node: ts.Node) => node is T): T[] {
  const result: T[] = [];
  function visit(node: ts.Node) {
    if (matches(node)) result.push(node);
    ts.forEachChild(node, visit);
  }
  visit(rootNode);
  return result;
}

function location(node: ts.Node) {
  const source = node.getSourceFile();
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `${source.fileName}:${line + 1}`;
}

function isClientModule(source: ts.SourceFile) {
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === 'use client') return true;
  }
  return false;
}

function isModuleSpecifier(literal: ts.StringLiteralLike) {
  const parent = literal.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === literal;
  if (ts.isExternalModuleReference(parent)) return true;
  if (ts.isLiteralTypeNode(parent)) return ts.isImportTypeNode(parent.parent);
  return ts.isCallExpression(parent) && parent.arguments[0] === literal && (
    parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(parent.expression) && parent.expression.text === 'require')
  );
}

test('客户端组件和功能模块的导入与再导出不得指向服务端', () => {
  const violations: string[] = [];
  for (const file of componentAndFeatureFiles()) {
    const source = parse(file);
    if (!isClientModule(source)) continue;
    for (const literal of nodesOf(source, ts.isStringLiteralLike).filter(isModuleSpecifier)) {
      const specifier = literal.text;
      const target = specifier.startsWith('.')
        ? posix.join(posix.dirname(file), specifier)
        : posix.normalize(specifier.replace(/^@\//, 'src/'));
      if (/^src\/server(?:\/|$)/.test(target) || /^(?:\.\.\/)+server(?:\/|$)/.test(specifier)) {
        violations.push(`${location(literal)} → ${specifier}`);
      }
    }
  }
  assert.deepEqual(violations.sort(), [], '客户端共享类型与契约应从 src/contracts 导入');
});

function sparklesLocations(file: string) {
  const source = parse(file);
  const iconNames = ['Sparkles', 'SparklesIcon', 'LucideSparkles'];
  const uses = nodesOf(source, ts.isIdentifier).filter((id) => {
    if (!iconNames.includes(id.text)) return false;
    const parent = id.parent;
    if (ts.isCallExpression(parent) && parent.arguments[0] === id) {
      const callee = ts.isPropertyAccessExpression(parent.expression) ? parent.expression.name : parent.expression;
      if (ts.isIdentifier(callee) && callee.text === 'createElement') return true;
    }
    return ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isBindingElement(parent) ||
      ts.isNamespaceImport(parent) || ts.isPropertyAccessExpression(parent) ||
      ((ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent)) && parent.tagName === id);
  });
  const iconModules = nodesOf(source, ts.isStringLiteralLike).filter((node) =>
    (isModuleSpecifier(node) && /(?:^|\/)sparkles(?:\.[cm]?[jt]sx?)?$/i.test(node.text)) ||
    (iconNames.includes(node.text) && (ts.isImportSpecifier(node.parent) || ts.isElementAccessExpression(node.parent))),
  );
  return [...uses, ...iconModules].map(location);
}

for (const file of coreViews) {
  test(`${file} 清除 Sparkles 装饰图标的导入与渲染`, () => {
    assert.deepEqual(sparklesLocations(file), []);
  });
}

test('所有前端模块清除 Sparkles 装饰图标的导入与渲染', () => {
  assert.deepEqual(frontendFiles(/\.tsx?$/).flatMap(sparklesLocations).sort(), []);
});

const allTransition = /(?:^|[\s,])all(?=[\s,!]|$)/i;

function isTransitionValue(literal: ts.Expression) {
  let value = literal;
  let parent = value.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) ||
         (ts.isConditionalExpression(parent) && parent.condition !== value)) {
    value = parent;
    parent = value.parent;
  }
  if (ts.isPropertyAssignment(parent) && parent.initializer === value) {
    return (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name)) && parent.name.text === 'transition';
  }
  return ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    parent.right === value && ts.isPropertyAccessExpression(parent.left) && parent.left.name.text === 'transition';
}

function tsxTransitionLocations(file: string) {
  const source = parse(file);
  const literals = nodesOf(source, (node): node is ts.StringLiteralLike | ts.TemplateExpression | ts.JsxText =>
    ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isJsxText(node),
  );
  const violations: string[] = [];
  for (const literal of literals) {
    // Keep the static CSS on both sides of an interpolation without evaluating the component.
    const text = ts.isTemplateExpression(literal)
      ? literal.head.text + literal.templateSpans.map((span) => 'var(--dynamic)' + span.literal.text).join('')
      : literal.text;
    const css = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
    if (!ts.isJsxText(literal) && allTransition.test(css) && isTransitionValue(literal)) {
      violations.push(location(literal));
    }
    for (const declaration of css.matchAll(/(?:^|[;{])\s*(?:-webkit-)?transition\s*:\s*([^;}]+)/gi)) {
      if (allTransition.test(declaration[1])) violations.push(location(literal));
    }
  }
  return violations;
}

test('src 的样式表和 TSX 样式禁止 transition: all', () => {
  const violations: string[] = [];
  for (const file of sourceFiles('src', /\.(?:css|tsx)$/)) {
    if (file.endsWith('.tsx')) {
      violations.push(...tsxTransitionLocations(file));
      continue;
    }
    parseCss(readSource(file), { from: file }).walkDecls(/^(?:-webkit-)?transition$/i, (declaration) => {
      if (allTransition.test(declaration.value)) violations.push(`${file}:${declaration.source?.start?.line}`);
    });
  }
  assert.deepEqual(violations.sort(), [], 'transition 应明确列出过渡属性');
});

test('src 下所有 CSS 的非零像素字号至少为 10.5px', () => {
  const violations: string[] = [];
  for (const file of sourceFiles('src', /\.css$/)) {
    parseCss(readSource(file), { from: file }).walkDecls(/^font-size$/i, (declaration) => {
      for (const match of declaration.value.matchAll(/([0-9]+(?:\.[0-9]+)?)px/gi)) {
        const pixels = Number(match[1]);
        if (pixels > 0 && pixels < 10.5) {
          violations.push(`${file}:${declaration.source?.start?.line} -> ${declaration.value}`);
          break;
        }
      }
    });
  }
  assert.deepEqual(violations.sort(), []);
});

function inlineStyleLocations(source: ts.SourceFile) {
  return nodesOf(source, (node): node is ts.JsxOpeningLikeElement =>
    (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
    ts.isIdentifier(node.tagName) && node.tagName.text === 'style',
  ).map(location);
}

test('所有前端 TSX 文件禁止内联 style 元素', () => {
  const violations = frontendFiles(/\.tsx$/).flatMap((file) => inlineStyleLocations(parse(file)));
  assert.deepEqual(violations.sort(), []);
});

test('账户页从 ./account.css 加载样式并清除内联 style 元素', () => {
  const source = parse('src/app/account/page.tsx');
  const importsCss = source.statements.some((statement) => ts.isImportDeclaration(statement) &&
    !statement.importClause?.isTypeOnly && ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.moduleSpecifier.text === './account.css');
  assert.deepEqual({ importsCss, inlineStyles: inlineStyleLocations(source) }, { importsCss: true, inlineStyles: [] });
});

const bannedText: [string, string[]][] = [
  ['src/features/auth/auth-panel.tsx', ['Gitee（待接入）', 'GitLab（待接入）', '欢迎回来，创造者。']],
  [settings, ['sv-plugin-list']],
  ['src/features/audit/contributor-journey.tsx', ['EXECUTABLE CONTRIBUTION PATH', 'PLAN REVIEW', 'RUN CONTEXT', 'EVIDENCE & DELIVERY']],
  ['src/app/evidence/page.tsx', ['VERIFIABLE EVIDENCE', 'CROSS-ECOSYSTEM MINI-BENCHMARK', 'MULTI-LANGUAGE GOVERNANCE COHORT']],
];

for (const [file, forbidden] of bannedText) {
  test(`${file} 清除过时界面内容`, () => {
    const source = readSource(file).replace(/&amp;|&#0*38;|&#x0*26;/gi, '&').replace(/\s+/g, ' ');
    assert.deepEqual(forbidden.filter((text) => source.includes(text)), [], file);
  });
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
}

// In a rejection guard, "bad protocol || hostname !== 'github.com'" rejects
// Gitee even when an unrelated evidence-link allowlist already includes it.
function rejectsNonGithubHost(condition: ts.Expression): boolean {
  const expr = unwrap(condition);
  if (!ts.isBinaryExpression(expr)) return false;
  if (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    return rejectsNonGithubHost(expr.left) || rejectsNonGithubHost(expr.right);
  }
  if (![ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(expr.operatorToken.kind)) return false;
  const operands = [unwrap(expr.left), unwrap(expr.right)];
  return operands.some((op) => ts.isPropertyAccessExpression(op) && op.name.text === 'hostname') &&
    operands.some((op) => ts.isStringLiteralLike(op) && op.text === 'github.com');
}

test('审计页支持 gitee.com，仓库地址校验不得单独拒绝非 GitHub 主机', () => {
  const source = parse('src/features/audit/audit-view.tsx');
  assert.ok(nodesOf(source, ts.isStringLiteralLike).some((node) => node.text === 'gitee.com'), '缺少 gitee.com 主机');
  const guards = nodesOf(source, ts.isIfStatement).filter(({ expression, thenStatement }) => {
    const checksHost = nodesOf(expression, ts.isPropertyAccessExpression).some((op) => op.name.text === 'hostname');
    if (!checksHost) return false;
    if (!nodesOf(thenStatement, ts.isThrowStatement).length && !nodesOf(thenStatement, ts.isReturnStatement).length) return false;
    const hosts = nodesOf(expression, ts.isStringLiteralLike).map((literal) => literal.text);
    return rejectsNonGithubHost(expression) || (hosts.includes('github.com') && !hosts.includes('gitee.com'));
  });
  assert.deepEqual(guards.map(location), [], '该地址校验会拒绝合法的 Gitee 仓库');
});

function reactStateHooks(source: ts.SourceFile) {
  const hooks = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== 'react' || statement.importClause?.isTypeOnly) continue;
    const clause = statement.importClause;
    if (clause?.name) hooks.add(`${clause.name.text}.useState`);
    const bindings = clause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      hooks.add(`${bindings.name.text}.useState`);
    } else {
      for (const specifier of bindings.elements) {
        if (!specifier.isTypeOnly && (specifier.propertyName ?? specifier.name).text === 'useState') hooks.add(specifier.name.text);
      }
    }
  }
  return hooks;
}

function settingsViewBody(source: ts.SourceFile) {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'SettingsView') return statement.body;
    if (!ts.isVariableStatement(statement)) continue;
    const view = statement.declarationList.declarations.find(({ name }) => name.getText() === 'SettingsView');
    if (!view?.initializer) continue;
    const component = unwrap(view.initializer);
    if (ts.isArrowFunction(component) || ts.isFunctionExpression(component)) return component.body;
  }
}

test('SettingsView 在组件内用 React useState 控制 activeSection', () => {
  const source = parse(settings);
  const body = settingsViewBody(source);
  assert.ok(body && ts.isBlock(body), `${settings} 缺少 SettingsView 组件函数体`);
  const hooks = reactStateHooks(source);
  // Inspect direct declarations so hooks in a nested component or a callback cannot satisfy the guard.
  const declarations = body.statements.filter(ts.isVariableStatement).flatMap((statement) => [...statement.declarationList.declarations]);
  assert.ok(declarations.some(({ name, initializer }) => {
    if (!initializer || !ts.isArrayBindingPattern(name)) return false;
    const [value, setter] = name.elements;
    if (!value || !ts.isBindingElement(value) || value.name.getText() !== 'activeSection' ||
        !setter || !ts.isBindingElement(setter)) return false;
    const call = unwrap(initializer);
    return ts.isCallExpression(call) && hooks.has(call.expression.getText());
  }), `${settings} 的 SettingsView 缺少管理 activeSection 的 useState 状态元组`);
});

test('设置导航在 SETTINGS_SECTIONS 中注册 workspace', () => {
  const source = parse(settings);
  const declaration = nodesOf(source, ts.isVariableDeclaration).find((node) => node.name.getText() === 'SETTINGS_SECTIONS');
  assert.ok(declaration?.initializer, '缺少 SETTINGS_SECTIONS 导航配置');
  const sections = unwrap(declaration.initializer);
  assert.ok(ts.isArrayLiteralExpression(sections), '无法检查 SETTINGS_SECTIONS 的导航条目');
  assert.ok(sections.elements.some((entry) => {
    const section = unwrap(entry);
    return ts.isObjectLiteralExpression(section) && section.properties.some((prop) => {
      if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) return false;
      const value = unwrap(prop.initializer);
      return prop.name.text === 'id' && ts.isStringLiteralLike(value) && value.text === 'workspace';
    });
  }), "SETTINGS_SECTIONS 缺少 id 为 'workspace' 的条目");
});

test('桌面副驾清除旧的 68 像素 PET_SIZE', () => {
  const sizes = nodesOf(parse(widget), ts.isVariableDeclaration).filter((node) => {
    if (node.name.getText() !== 'PET_SIZE' || !node.initializer) return false;
    const value = unwrap(node.initializer);
    return ts.isNumericLiteral(value) && Number(value.text) === 68;
  });
  assert.deepEqual(sizes.map(location), []);
});

test('桌面副驾提供通往 /chat 的导航目标', () => {
  const source = parse(widget);
  const targets: ts.Expression[] = [];
  for (const attr of nodesOf(source, ts.isJsxAttribute)) {
    if (attr.name.getText() !== 'href' || !attr.initializer) continue;
    const value = attr.initializer;
    if (ts.isStringLiteral(value)) targets.push(value);
    if (ts.isJsxExpression(value) && value.expression) targets.push(value.expression);
  }
  for (const prop of nodesOf(source, ts.isPropertyAssignment)) {
    if ((ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && ['href', 'pathname'].includes(prop.name.text)) {
      targets.push(prop.initializer);
    }
  }
  for (const call of nodesOf(source, ts.isCallExpression)) {
    const name = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
    if (ts.isIdentifier(name) && /^(?:push|replace|assign|open|navigate|handleNavigate)$/.test(name.text) && call.arguments.length) {
      targets.push(call.arguments[0]);
    }
  }
  for (const assignment of nodesOf(source, ts.isBinaryExpression)) {
    if (assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        /^(?:(?:window|document)\.)?location(?:\.href)?$/.test(assignment.left.getText())) targets.push(assignment.right);
  }
  const constants = new Map<string, ts.Expression>();
  for (const declaration of nodesOf(source, ts.isVariableDeclaration)) {
    if (ts.isIdentifier(declaration.name) && declaration.initializer && (declaration.parent.flags & ts.NodeFlags.Const)) {
      constants.set(declaration.name.text, declaration.initializer);
    }
  }
  assert.ok(targets.some((target) => {
    const expr = unwrap(target);
    const value = ts.isIdentifier(expr) ? unwrap(constants.get(expr.text) ?? expr) : expr;
    return (ts.isStringLiteralLike(value) && /^\/chat\/?(?:[?#]|$)/.test(value.text)) ||
      (ts.isTemplateExpression(value) && /^\/chat\/?[?#]/.test(value.head.text));
  }), `${widget} 缺少指向 /chat 的链接或导航操作`);
});
