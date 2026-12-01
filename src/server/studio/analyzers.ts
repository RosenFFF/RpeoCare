import { posix } from 'node:path';
import ts from 'typescript';
import { exportedFunctions, parseScript } from './source-contract';
import type { DiffBlastRadiusReport } from '../../contracts/local-dev';
import type {
  BlastRadiusReport,
  ExtractedApiEndpoint,
  ExtractedSchemaField,
  StudioFileRiskSummary,
  StudioProjectFile,
} from '../../contracts/studio';
import { runSecurityGuard } from './security-guard';
import { architectureFileRole, type ArchitectureFileRole } from '../../shared/lib/architecture-file-role';

/**
 * 代码开发辅助静态分析引擎：
 * 1. API 路由与接口契约自动提取（支持 Next.js App Router / Express / FastAPI）
 * 2. 模块依赖拓扑分析与 Mermaid 架构图/时序图自动生成
 * 3. 目标文件函数签名与单元测试骨架生成
 */

function toSafeRoutePath(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/');
  const appApi = norm.match(/(?:^|\/)app(\/.*?)?\/route\.[jt]sx?$/);
  if (appApi) {
    return (appApi[1] || '/').replace(/\[([^\]]+)\]/g, ':$1');
  }
  const pagesApi = norm.match(/(?:^|\/)pages(\/api\/.+)\.[jt]sx?$/);
  if (pagesApi) {
    return pagesApi[1].replace(/\/index$/, '');
  }
  return `/${norm}`;
}

/** 字段定义位置只在服务端静态预演时使用，共享契约保持精简。 */
type FieldEvidence = { sourceFile: string; line: number; exclusiveMinimum?: boolean; coerce?: boolean };
const fieldEvidence = new WeakMap<ExtractedSchemaField, FieldEvidence>();
export function schemaFieldEvidence(field: ExtractedSchemaField) {
  return fieldEvidence.get(field);
}

function locateField(field: ExtractedSchemaField, node: ts.Node, extra?: Partial<FieldEvidence>) {
  const source = node.getSourceFile();
  fieldEvidence.set(field, { sourceFile: source.fileName, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, ...extra });
  return field;
}

function numericLiteral(node?: ts.Expression) {
  if (!node || !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(node.getText())) return undefined;
  return Number(node.getText());
}

/** 从外向内拆开链式调用，避免把数组元素的限定误记到数组本身。 */
function zodField(name: string, expr: ts.Expression): ExtractedSchemaField | undefined {
  const calls: { name: string; args: readonly ts.Expression[] }[] = [];
  let cursor = expr;
  while (ts.isCallExpression(cursor) && ts.isPropertyAccessExpression(cursor.expression)) {
    calls.unshift({ name: cursor.expression.name.text, args: cursor.arguments });
    cursor = cursor.expression.expression;
  }
  if (!/^z(?:\.coerce)?$/.test(cursor.getText())) return;
  const [base, ...rest] = calls;
  if (!base || !['string', 'number', 'boolean', 'array', 'object', 'enum'].includes(base.name)) return;
  const field: ExtractedSchemaField = {
    name, type: base.name === 'enum' ? 'string' : base.name as ExtractedSchemaField['type'],
    required: !rest.some(call => call.name === 'optional' || call.name === 'default'),
  };
  if (base.name === 'enum' && base.args[0] && ts.isArrayLiteralExpression(base.args[0]) && base.args[0].elements.every(ts.isStringLiteralLike)) {
    field.enumValues = base.args[0].elements.filter(ts.isStringLiteralLike).map(item => item.text);
  }
  if (field.type === 'number' && rest.some(call => call.name === 'int')) field.type = 'integer';
  let exclusiveMinimum = false;
  for (const call of rest) {
    const n = numericLiteral(call.args[0]);
    if (field.type === 'string') {
      if (call.name === 'min' && n !== undefined) field.minLength = Math.max(field.minLength ?? 0, n);
      if (call.name === 'max' && n !== undefined) field.maxLength = Math.min(field.maxLength ?? Infinity, n);
      if (['email', 'uuid', 'url'].includes(call.name)) field.format = call.name === 'url' ? 'uri' : call.name;
    } else if (field.type === 'number' || field.type === 'integer') {
      if (call.name === 'min' && n !== undefined) field.minimum = Math.max(field.minimum ?? -Infinity, n);
      if (call.name === 'max' && n !== undefined) field.maximum = Math.min(field.maximum ?? Infinity, n);
      if (call.name === 'positive') {
        field.minimum = Math.max(field.minimum ?? -Infinity, field.type === 'integer' ? 1 : 0);
        exclusiveMinimum = field.type === 'number';
      }
    }
  }
  return locateField(field, expr, { exclusiveMinimum: exclusiveMinimum && field.minimum === 0, coerce: cursor.getText() === 'z.coerce' });
}

function scriptBindings(source: ts.SourceFile) {
  const bindings = new Map<string, ts.Expression>();
  for (const stmt of source.statements) {
    if (ts.isVariableStatement(stmt)) for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) bindings.set(decl.name.text, decl.initializer);
    }
    if (ts.isExportAssignment(stmt)) bindings.set('default', stmt.expression);
  }
  return bindings;
}

function handlerContract(handler: ts.Node, bindings: Map<string, ts.Expression>) {
  const body = new Map<string, ExtractedSchemaField>();
  const query = new Map<string, ExtractedSchemaField>();
  const locals = new Map(bindings);
  let hasAuthGuard = false;
  walk(handler, node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) locals.set(node.name.text, node.initializer);
  });
  const moduleBindings = new Map<ts.SourceFile, Map<string, ts.Expression>>([[handler.getSourceFile(), locals]]);
  function resolve(expr: ts.Expression) {
    const seen = new Set<ts.Expression>();
    while (!seen.has(expr) && (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr))) {
      seen.add(expr);
      const source = expr.getSourceFile();
      if (!moduleBindings.has(source)) moduleBindings.set(source, scriptBindings(source));
      const next = moduleBindings.get(source)!.get(expr.getText());
      if (!next) break;
      expr = next;
    }
    return expr;
  }

  // 只跟踪表达式及局部变量的初始化值，字符串、注释中的参数读取示例不构成字段证据。
  function inputOrigin(expr: ts.Node) {
    const keys = new Set<string>();
    let isQuery = false;
    let isBody = false;
    const seen = new Set<ts.Node>();
    function trace(node: ts.Node) {
      if (seen.has(node)) return;
      seen.add(node);
      if (ts.isIdentifier(node)) {
        if (node.text === 'searchParams') isQuery = true;
        const value = locals.get(node.text);
        if (value) trace(value);
      } else if (ts.isPropertyAccessExpression(node)) {
        if (node.name.text === 'searchParams' || node.name.text === 'query') isQuery = true;
        if (node.name.text === 'body') isBody = true;
        trace(node.expression);
      } else if (ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression)) {
          const { expression, name } = node.expression;
          if (name.text === 'json' && !node.arguments.length) isBody = true;
          const arg = node.arguments[0];
          if (name.text === 'get' && arg && ts.isStringLiteralLike(arg) &&
              /(?:^|\.)searchParams$/.test(resolve(expression).getText())) {
            isQuery = true;
            keys.add(arg.text);
          }
        }
        trace(node.expression);
        node.arguments.forEach(trace);
      } else if (ts.isPropertyAssignment(node)) trace(node.initializer);
      else ts.forEachChild(node, trace);
    }
    trace(expr);
    return { isQuery, isBody, keys };
  }
  function queryField(name: string, node: ts.Node) {
    const existing = query.get(name);
    if (existing) return existing;
    const field = locateField({ name, type: 'string', required: false }, node);
    query.set(name, field);
    return field;
  }
  const validatedQuery = new Map<string, ExtractedSchemaField>();
  walk(handler, node => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    const operation = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
    if (/^(?:session|verifySession|authenticate|getServerSession|requireAuth)$/.test(operation) ||
        (operation === 'get' && /(?:^|\.)headers(?:\(\))?\.get$/.test(callee.getText()) &&
          node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && /^authorization$/i.test(node.arguments[0].text))) hasAuthGuard = true;
    const arg = node.arguments[0];
    const fn = callee.getText();
    if (['Number', 'parseInt', 'parseFloat', 'Math.min', 'Math.max'].includes(fn)) {
      for (const key of inputOrigin(node).keys) {
        const field = queryField(key, node);
        if (field.type === 'string' || fn === 'parseInt') field.type = fn === 'parseInt' ? 'integer' : 'number';
        for (const argument of node.arguments) {
          const bound = numericLiteral(argument);
          if (bound === undefined) continue;
          if (fn === 'Math.min') field.maximum = Math.min(field.maximum ?? Infinity, bound);
          if (fn === 'Math.max') field.minimum = Math.max(field.minimum ?? -Infinity, bound);
        }
      }
    }
    if (!ts.isPropertyAccessExpression(callee)) return;
    if (operation === 'get' && arg && ts.isStringLiteralLike(arg) && /(?:^|\.)searchParams$/.test(resolve(callee.expression).getText())) queryField(arg.text, node);
    if (!arg || !/^(?:parse|safeParse)(?:Async)?$/.test(operation)) return;
    const schema = resolve(callee.expression);
    if (!ts.isCallExpression(schema) || !ts.isPropertyAccessExpression(schema.expression)) return;
    const { isQuery, isBody, keys } = inputOrigin(arg);
    if (!isQuery && !isBody) return;
    if (schema.expression.getText() === 'z.object') {
      const shape = schema.arguments[0] && resolve(schema.arguments[0]);
      if (!shape || !ts.isObjectLiteralExpression(shape)) return;
      for (const prop of shape.properties) {
        if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) continue;
        const field = zodField(prop.name.text, resolve(prop.initializer));
        if (field) (isQuery ? validatedQuery : body).set(field.name, field);
      }
    } else if (isQuery) {
      const key = keys.size === 1 ? [...keys][0] : undefined;
      const field = key && zodField(key, schema);
      if (field) validatedQuery.set(field.name, field);
    }
  });
  for (const [key, field] of validatedQuery) query.set(key, field);
  return { hasAuthGuard, ...(body.size > 0 && { bodySchema: [...body.values()] }), ...(query.size > 0 && { querySchema: [...query.values()] }) };
}

function routeBindings(source: ts.SourceFile, resolver: Resolver) {
  const bindings = scriptBindings(source);
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
    const target = resolver.script(source.fileName, stmt.moduleSpecifier.text);
    if (!target) continue;
    const defs = scriptBindings(resolver.source(target));
    const clause = stmt.importClause;
    function bind(local: string, original: string) {
      const expr = defs.get(original);
      if (expr) bindings.set(local, expr);
    }
    if (clause?.name) bind(clause.name.text, 'default');
    const names = clause?.namedBindings;
    if (names && ts.isNamedImports(names)) for (const item of names.elements) bind(item.name.text, item.propertyName?.text ?? item.name.text);
    if (names && ts.isNamespaceImport(names)) for (const key of defs.keys()) bind(names.name.text + '.' + key, key);
  }
  return bindings;
}

function pythonModelFields(file: StudioProjectFile, model: string) {
  const lines = file.content.split(/\r?\n/);
  const start = lines.findIndex(line => new RegExp('^class\\s+' + model + '\\s*\\([^)]*\\bBaseModel\\b[^)]*\\)\\s*:').test(line));
  const fields: ExtractedSchemaField[] = [];
  if (start < 0) return fields;
  const types: Record<string, ExtractedSchemaField['type']> = { str: 'string', int: 'integer', float: 'number', bool: 'boolean', list: 'array', List: 'array', dict: 'object', Dict: 'object' };
  let indent: string | undefined;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*(?:#.*)?$/.test(lines[i])) continue;
    if (/^\S/.test(lines[i])) break;
    indent ??= lines[i].match(/^\s+/)?.[0];
    const match = /^(\s+)(\w+)\s*:\s*([^=#]+?)(?:\s*=\s*(.*?))?\s*(?:#.*)?$/.exec(lines[i]);
    if (!match || match[1] !== indent) continue;
    const [, , name, annotation, value] = match;
    const base = annotation.replace(/\btyping\./g, '').replace(/^Optional\[/, '').trim().match(/^\w+/)?.[0];
    if (!base || !Object.hasOwn(types, base)) continue;
    const line = i + 1;
    let rhs = value?.trim();
    if (rhs?.startsWith('Field(')) {
      while (!rhs.includes(')') && i + 1 < lines.length && /^\s/.test(lines[i + 1])) rhs += lines[++i].trim();
    }
    const fieldCall = rhs?.match(/^Field\(([\s\S]*)\)/)?.[1];
    const hasDefault = fieldCall === undefined ? rhs !== undefined && rhs !== '...' :
      /\bdefault_factory\s*=|\bdefault\s*=\s*(?!\s*\.\.\.)\S/.test(fieldCall) ||
      /^\s*(?!\.\.\.)(?:['"\d[{-]|True\b|False\b|None\b)/.test(fieldCall);
    const field: ExtractedSchemaField = { name, type: types[base], required: !hasDefault && !/\b(?:Optional|None)\b/.test(annotation) };
    const constraints = { min_length: 'minLength', max_length: 'maxLength', ge: 'minimum', le: 'maximum' } as const;
    for (const [key, target] of Object.entries(constraints)) {
      const bound = fieldCall?.match(new RegExp('\\b' + key + '\\s*=\\s*(-?\\d+(?:\\.\\d+)?)\\b'));
      if (bound) field[target] = Number(bound[1]);
    }
    fieldEvidence.set(field, { sourceFile: file.path, line });
    fields.push(field);
  }
  return fields;
}

function pythonBodySchema(file: StudioProjectFile, handler: string, resolver: Resolver) {
  const signature = handler.match(/\bdef\s+\w+\s*\(([\s\S]*?)\)\s*(?:->[^:\n]+)?\s*:/)?.[1] ?? '';
  const imports = pythonImports(file.content);
  for (const match of signature.matchAll(/\b\w+\s*:\s*['"]?([\w.]+)/g)) {
    const annotation = match[1];
    const imported = imports.find(item => annotation === item.local || annotation.startsWith(item.local + '.'));
    const member = imported && annotation.slice(imported.local.length + 1);
    let module = imported?.module;
    if (module && member && imported?.name) module += (module.endsWith('.') ? '' : '.') + imported.name;
    const target = module ? resolver.python(file.path, module) : file;
    const model = member || imported?.name || annotation;
    if (target) {
      const fields = pythonModelFields(target, model);
      if (fields.length) return fields;
    }
  }
}

/**
 * 扫描项目代码提取 REST API 接口定义、位置行号及请求参数线索。
 */
export function extractApiEndpoints(files: StudioProjectFile[]): ExtractedApiEndpoint[] {
  const endpoints: ExtractedApiEndpoint[] = [];
  const resolver = snapshotResolver(files);

  for (const file of files) {
    const lines = file.content.split(/\r?\n/);

    if (file.language === 'typescript' || file.language === 'javascript') {
      const source = resolver.source(file);
      let bindings: ReturnType<typeof routeBindings> | undefined;
      const handlers = new Map<string, ts.Node>();
      for (const stmt of source.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name) handlers.set(stmt.name.text, stmt);
        if (ts.isVariableStatement(stmt)) for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) handlers.set(decl.name.text, decl.initializer);
        }
      }
      // 按具体处理函数归属提取字段，避免同文件不同方法的契约互相污染。
      const isRouteFile = /(?:^|\/)route\.[jt]sx?$/.test(file.path.replace(/\\/g, '/'));
      if (isRouteFile) {
        const routePath = toSafeRoutePath(file.path);
        for (const fn of exportedFunctions(source)) {
          if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(fn.name)) continue;
          const handler = handlers.get(fn.name)!;
          const snippet = handler.getText(source);
          endpoints.push({ method: fn.name, path: routePath, sourceFile: file.path, line: fn.line, endLine: fn.endLine,
            summary: extractLeadingDocComment(lines, fn.line - 1) || fn.name + ' ' + routePath,
            params: collectTsParams(snippet), responseHint: extractResponseHint(snippet), ...handlerContract(handler, bindings ??= routeBindings(source, resolver)) });
        }
      }

      function collectRouterCalls(node: ts.Node) {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const callee = node.expression;
          const route = node.arguments[0];
          if (ts.isIdentifier(callee.expression) && /^(app|router)$/.test(callee.expression.text) &&
              /^(get|post|put|patch|delete|head|options)$/.test(callee.name.text) && route && ts.isStringLiteralLike(route)) {
            const method = callee.name.text.toUpperCase();
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            const ref = node.arguments[node.arguments.length - 1];
            const handler = ts.isIdentifier(ref) ? handlers.get(ref.text) ?? ref : node;
            const snippet = handler.getText(source);
            endpoints.push({ method, path: route.text, sourceFile: file.path, line,
              endLine: source.getLineAndCharacterOfPosition(node.end).line + 1,
              summary: extractLeadingDocComment(lines, line - 1) || method + ' ' + route.text,
              params: collectTsParams(snippet), responseHint: extractResponseHint(snippet), ...handlerContract(handler, bindings ??= routeBindings(source, resolver)) });
          }
        }
        ts.forEachChild(node, collectRouterCalls);
      }
      collectRouterCalls(source);
    }

    if (file.language === 'python') {
      const moduleName = file.path.split('/').pop()?.replace(/\.py$/, '');
      const mounted = files.flatMap(entry => [...entry.content.matchAll(/include_router\(\s*(\w+)\.router\s*,\s*prefix\s*=\s*["']([^"']+)["']/g)]).find(match => match[1] === moduleName);
      const basePrefix = (mounted?.[2] ?? '') + (file.content.match(/APIRouter\([^)]*prefix\s*=\s*["']([^"']+)["']/)?.[1] ?? '');
      for (let i = 0; i < lines.length; i += 1) {
        const py = /^@(?:router|app)\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/.exec(lines[i].trim());
        if (!py) continue;
        let endLine = i + 1;
        while (endLine < lines.length && !/^(?:async\s+)?def\s+/.test(lines[endLine].trimStart()) &&
          (!lines[endLine].trim() || /^\s|^[@#]/.test(lines[endLine]))) endLine++;
        if (!/^(?:async\s+)?def\s+/.test(lines[endLine]?.trimStart() ?? '')) continue;
        endLine++;
        while (endLine < lines.length && (!lines[endLine].trim() || /^\s|^\)\s*(?:->|:)/.test(lines[endLine]))) endLine++;
        const nextWindow = lines.slice(i, endLine).join('\n');
        const docMatch = nextWindow.match(/"""([^"]+)"""/);
        const path = `${basePrefix}${py[2]}`.replace(/\/+/g, '/');
        const paramMatches = Array.from(nextWindow.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*([A-Za-z0-9_[\]| ]+)/g))
          .map((m) => `${m[1]}: ${m[2].trim()}`)
          .filter((item) => !item.startsWith('return'));
        endpoints.push({
          method: py[1].toUpperCase(),
          path,
          sourceFile: file.path,
          line: i + 1,
          endLine,
          summary: docMatch ? docMatch[1].trim() : `${py[1].toUpperCase()} ${path}`,
          params: paramMatches.slice(0, 6),
          responseHint: 'JSON Response',
          bodySchema: pythonBodySchema(file, nextWindow, resolver),
          hasAuthGuard: /\bDepends\s*\(\s*get_current_user\b|\b(?:session|verifySession|authenticate)\s*\(|headers\.get\(\s*['"]authorization['"]/i.test(nextWindow),
        });
      }
    }
  }

  return endpoints;
}

function collectTsParams(snippet: string): string[] {
  const params = new Set<string>();
  for (const m of snippet.matchAll(/searchParams\.get\(\s*['"`]([^'"`]+)['"`]\s*\)/g)) {
    params.add(`query.${m[1]}`);
  }
  for (const m of snippet.matchAll(/params\s*:\s*Promise<\{\s*([^}]+)\s*\}>/g)) {
    params.add(`path(${m[1].trim()})`);
  }
  if (/\.json\(/.test(snippet)) {
    params.add('body(JSON)');
  }
  return Array.from(params);
}

function extractLeadingDocComment(lines: string[], lineIdx: number): string {
  for (let i = lineIdx - 1; i >= Math.max(0, lineIdx - 6); i -= 1) {
    const cleaned = lines[i].replace(/^\s*\/?\*+\/?\s?/, '').trim();
    if (cleaned && !cleaned.startsWith('GET ') && !cleaned.startsWith('POST ') && !cleaned.startsWith('PATCH ') && !cleaned.startsWith('DELETE ')) {
      return cleaned;
    }
  }
  return '';
}

function extractResponseHint(snippet: string): string {
  const statuses = Array.from(snippet.matchAll(/status\s*:\s*(\d{3})/g)).map((m) => m[1]);
  return statuses.length > 0 ? `HTTP ${Array.from(new Set(statuses)).join(' / ')}` : 'HTTP 200 JSON';
}

export interface ModuleDependencySummary {
  nodes: { id: string; path: string; layer: ArchitectureFileRole; lines: number; exportedCount: number; district: string }[];
  edges: { from: string; to: string; kind: 'import' | 'dynamic-import' | 're-export'; isReverseLayer?: boolean }[];
  reverseEdgeCount: number;
  cyclePaths: string[][];
  hotspots: { path: string; layer: string; inbound: number; outbound: number }[];
  mermaidFlowchart: string;
  mermaidSequence: string;
}

function yamlKey(value: string) {
  return /^[a-zA-Z_/][\w/.-]*$/.test(value) && !/^(?:null|true|false|yes|no|on|off)$/i.test(value) ? value : JSON.stringify(value);
}

function yamlField(field: ExtractedSchemaField, indentation: number) {
  const lines = ['type: ' + field.type];
  if (field.type === 'array') lines.push('items: {}');
  for (const key of ['minLength', 'maxLength', 'minimum', 'maximum', 'format'] as const) {
    if (field[key] !== undefined) lines.push(key + ': ' + field[key]);
  }
  if (schemaFieldEvidence(field)?.exclusiveMinimum) lines.push('exclusiveMinimum: true');
  if (field.enumValues) lines.push('enum: ' + JSON.stringify(field.enumValues));
  return lines.map(line => ' '.repeat(indentation) + line);
}

/**
 * 根据提取出的 API 端点构建标准 OpenAPI 3.0.3 YAML 契约文本。
 */
export function buildOpenApiYaml(repoName: string, endpoints: ExtractedApiEndpoint[]): string {
  const pathGroups = new Map<string, ExtractedApiEndpoint[]>();
  for (const ep of endpoints) {
    const path = ep.path.replace(/\/:([\w-]+)/g, '/{$1}');
    const list = pathGroups.get(path) || [];
    list.push(ep);
    pathGroups.set(path, list);
  }

  const pathBlocks: string[] = [];
  for (const [routePath, items] of pathGroups.entries()) {
    const methodsBlock = items
      .map((ep) => {
        const methodLower = ep.method.toLowerCase();
        const hasBody = ep.bodySchema?.length || ['POST', 'PUT', 'PATCH'].includes(ep.method);
        const queryFields = ep.querySchema ?? ep.params.filter(p => p.startsWith('query.'))
          .map((p): ExtractedSchemaField => ({ name: p.slice(6), type: 'string', required: false }));
        const params = queryFields.flatMap(field => [
          '        - name: ' + yamlKey(field.name), '          in: query', '          required: ' + field.required,
          '          schema:', ...yamlField(field, 12),
        ]);
        for (const match of routePath.matchAll(/\{([^}]+)\}/g)) params.push(
          '        - name: ' + yamlKey(match[1]), '          in: path', '          required: true', '          schema:', '            type: string');
        const paramYaml = params.length ? ['      parameters:', ...params].join('\n') : '';
        const bodyLines = ['      requestBody:', '        required: true', '        content:', '          application/json:',
          '            schema:', '              type: object'];
        if (ep.bodySchema?.length) {
          const required = ep.bodySchema.filter(field => field.required).map(field => field.name);
          if (required.length) bodyLines.push('              required: ' + JSON.stringify(required));
          bodyLines.push('              properties:');
          for (const field of ep.bodySchema) bodyLines.push('                ' + yamlKey(field.name) + ':', ...yamlField(field, 18));
        }
        const bodyYaml = hasBody ? bodyLines.join('\n') : '';
        return [
          `    ${methodLower}:`,
          '      summary: ' + JSON.stringify(ep.summary),
          '      x-source: ' + JSON.stringify(ep.sourceFile + ':' + ep.line),
          paramYaml,
          bodyYaml,
          '      responses:',
          "        '200':",
          '          description: ' + JSON.stringify(ep.responseHint),
          "        '400':",
          '          description: "请求参数校验失败"',
        ]
          .filter(Boolean)
          .join('\n');
      })
      .join('\n');
    pathBlocks.push(`  ${yamlKey(routePath)}:\n${methodsBlock}`);
  }

  return [
    'openapi: 3.0.3',
    'info:',
    '  title: ' + JSON.stringify(repoName + ' API Contract'),
    '  version: "1.0.0"',
    'paths:',
    pathBlocks.length > 0 ? pathBlocks.join('\n') : '  {}',
  ].join('\n');
}

const scriptExtensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
const moduleExtensions = [...scriptExtensions, '.vue', '.svelte'];
const normalizedPath = (path: string) => posix.normalize(path.replaceAll('\\', '/'));

function isGraphSourceFile(file: StudioProjectFile): boolean {
  // 旧快照可能将源码标为 text，配置文件也可能沿用片段导入时的默认语言。
  const extension = posix.extname(normalizedPath(file.path)).toLowerCase();
  if (/^\.(?:mdx?|rst|txt|json[5cl]?|ya?ml|toml|lock|ini|cfg|conf|xml|properties|mod|sum)$/.test(extension)) return false;
  if (/^\.(?:[cm]?[jt]sx?|vue|svelte|pyi?|go|rs|java|rb|php|cs|[ch]|[ch]pp|[ch]xx|cc|swift|kts?|dart|scala|html?|css|scss|sass|less|sh|bash|ps1|sql)$/.test(extension)) return true;
  return /^(?:typescript|javascript|vue|svelte|python|go|rust|java|ruby|php|csharp|c\+\+|c|swift|kotlin|css|html|shell|sql)$/i.test(file.language);
}

function walk(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node);
  ts.forEachChild(node, child => walk(child, visit));
}

/** 所有解析只查当前快照，配置、导入和模块代码均不交给宿主系统执行。 */
function snapshotResolver(files: StudioProjectFile[]) {
  const byPath = new Map(files.map(file => [normalizedPath(file.path), file]));
  const config = byPath.get('tsconfig.json') ?? byPath.get('jsconfig.json');
  const options = config && ts.parseConfigFileTextToJson(config.path, config.content).config?.compilerOptions;
  const base = typeof options?.baseUrl === 'string' ? options.baseUrl : '.';
  const paths = config ? options?.paths : { '@/*': ['src/*', '*'] };
  const aliases = Object.entries<unknown>(paths && typeof paths === 'object' ? paths : {})
    .sort(([a], [b]) => b.split('*')[0].length - a.split('*')[0].length);
  const sources = new Map<StudioProjectFile, ts.SourceFile>();
  function source(file: StudioProjectFile) {
    if (!sources.has(file)) sources.set(file, parseScript(file));
    return sources.get(file)!;
  }
  function script(from: string, spec: string) {
    const candidates: string[] = [];
    if (spec.startsWith('.')) candidates.push(posix.join(posix.dirname(normalizedPath(from)), spec));
    else {
      for (const [key, targets] of aliases) {
        const [prefix, suffix] = key.split('*');
        if (suffix === undefined ? spec !== key : !(spec.startsWith(prefix) && spec.endsWith(suffix) && spec.length >= prefix.length + suffix.length)) continue;
        const capture = spec.slice(prefix.length, suffix ? -suffix.length : undefined);
        if (Array.isArray(targets)) for (const target of targets) {
          if (typeof target === 'string') candidates.push(posix.join(base, target.replace('*', () => capture)));
        }
        break;
      }
      if (typeof options?.baseUrl === 'string') candidates.push(posix.join(base, spec));
    }
    for (const raw of candidates) {
      const path = normalizedPath(raw);
      const stem = path.replace(/\.[cm]?jsx?$/, '');
      const extensions = stem === path ? moduleExtensions : scriptExtensions;
      for (const key of [path, ...extensions.map(ext => stem + ext), ...moduleExtensions.map(ext => path + '/index' + ext)]) {
        const file = byPath.get(key);
        if (file) return file;
      }
    }
  }
  function python(from: string, module: string) {
    const dots = module.match(/^\.+/)?.[0].length ?? 0;
    const suffix = module.slice(dots).replaceAll('.', '/');
    const path = dots ? posix.join(posix.dirname(normalizedPath(from)), '../'.repeat(dots - 1), suffix) : suffix;
    for (const root of dots ? [''] : ['', 'src']) {
      const basePath = posix.join(root, path);
      const found = byPath.get(basePath + '.py') ?? byPath.get(posix.join(basePath, '__init__.py'));
      if (found) return found;
    }
  }
  return { script, python, byPath, source };
}

type Resolver = ReturnType<typeof snapshotResolver>;
type Edge = ModuleDependencySummary['edges'][number];

function importedCalls(from: ts.SourceFile, target: StudioProjectFile, resolver: Resolver) {
  const named = new Map<string, string>();
  const namespaces = new Set<string>();
  for (const stmt of from.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier) ||
        resolver.script(from.fileName, stmt.moduleSpecifier.text) !== target || stmt.importClause?.isTypeOnly) continue;
    const clause = stmt.importClause;
    if (clause?.name) named.set(clause.name.text, clause.name.text);
    const names = clause?.namedBindings;
    if (names && ts.isNamespaceImport(names)) namespaces.add(names.name.text);
    if (names && ts.isNamedImports(names)) for (const item of names.elements) {
      if (!item.isTypeOnly) named.set(item.name.text, item.propertyName?.text ?? item.name.text);
    }
  }
  const calls: { name: string; line: number }[] = [];
  if (named.size || namespaces.size) walk(from, node => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    const name = ts.isIdentifier(callee) ? named.get(callee.text) :
      ts.isPropertyAccessExpression(callee) && namespaces.has(callee.expression.getText()) ? callee.name.text : undefined;
    if (name) calls.push({ name, line: from.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
  });
  return calls;
}

function pythonImports(content: string) {
  const imports: { module: string; name?: string; local: string }[] = [];
  for (const match of content.matchAll(/^[ \t]*(?:from\s+([\w.]+)\s+import\s+(\([^)]*\)|[^\n#;]+)|import\s+([^\n#;]+))/gm)) {
    for (const part of (match[2] ?? match[3]).replace(/[()]/g, '').split(',')) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      if (name) imports.push({ module: match[1] || name, name: match[1] ? name : undefined, local: alias || name });
    }
  }
  return imports;
}

/** 单独解析组件的普通、setup 和 module 脚本，跳过注释、模板、样式及数据块。 */
function* componentScripts(file: StudioProjectFile) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?)([\w:-]+)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
  const closeScript = /<\/script\s*>/gi;
  const closeStyle = /<\/style\s*>/gi;
  let templateDepth = 0;
  let match: RegExpExecArray | null;
  while ((match = tags.exec(file.content))) {
    const [, closing, name, rawAttributes] = match;
    if (!name || rawAttributes.trimEnd().endsWith('/')) continue;
    const tag = name.toLowerCase();
    if (tag === 'template') {
      templateDepth = Math.max(0, templateDepth + (closing ? -1 : 1));
      continue;
    }
    if (closing || (tag !== 'script' && tag !== 'style')) continue;
    const start = tags.lastIndex;
    const close = tag === 'script' ? closeScript : closeStyle;
    close.lastIndex = start;
    const end = close.exec(file.content);
    if (!end) break;
    tags.lastIndex = close.lastIndex;
    if (templateDepth || tag === 'style') continue;
    const attributes = new Map<string, string>();
    for (const [, name, double, single, bare] of rawAttributes.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attributes.set(name.toLowerCase(), (double ?? single ?? bare ?? '').trim().toLowerCase());
    }
    const lang = attributes.get('lang') || 'js';
    const type = attributes.get('type')?.split(';')[0].trim();
    if (type && !/^(?:module|(?:text|application)\/(?:javascript|ecmascript|typescript|jsx|tsx))$/.test(type)) continue;
    if (!['js', 'jsx', 'ts', 'tsx', 'javascript', 'typescript'].includes(lang)) continue;
    const jsx = lang === 'jsx' || lang === 'tsx' || /\/[jt]sx$/.test(type ?? '');
    const body = file.content.slice(start, end.index);
    yield ts.createSourceFile(file.path, body, ts.ScriptTarget.Latest, true, jsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  }
}

function dependencies(file: StudioProjectFile, resolver: Resolver, repoName: string, add: (target: StudioProjectFile | undefined, kind: Edge['kind']) => void) {
  function addScriptImports(source: ts.SourceFile) {
    walk(source, node => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const spec = node.moduleSpecifier;
        if (spec && ts.isStringLiteralLike(spec)) add(resolver.script(file.path, spec.text), ts.isExportDeclaration(node) ? 're-export' : 'import');
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        const spec = node.arguments[0];
        if (spec && ts.isStringLiteralLike(spec)) add(resolver.script(file.path, spec.text), 'dynamic-import');
      }
    });
  }

  if (/\.(?:vue|svelte)$/i.test(file.path) || file.language === 'vue' || file.language === 'svelte') {
    for (const source of componentScripts(file)) addScriptImports(source);
  } else if (['typescript', 'javascript'].includes(file.language) || /\.[cm]?[jt]sx?$/i.test(file.path)) {
    addScriptImports(resolver.source(file));
  } else if (file.language === 'python' || /\.py$/i.test(file.path)) {
    for (const { module, name } of pythonImports(file.content)) {
      add(resolver.python(file.path, module), 'import');
      if (name) add(resolver.python(file.path, module + (module.endsWith('.') ? '' : '.') + name), 'import');
    }
  } else if (file.path.endsWith('.go')) {
    const owner = [...resolver.byPath.keys()].filter(p => posix.basename(p) === 'go.mod' &&
      !posix.relative(posix.dirname(p), normalizedPath(file.path)).startsWith('../')).sort((a, b) => b.length - a.length)[0];
    const module = owner && resolver.byPath.get(owner)?.content.match(/^module\s+(\S+)/m)?.[1];
    for (const block of file.content.matchAll(/^\s*import\s+(\([^)]*\)|[^\n]+)/gm)) {
      for (const [, spec] of block[1].matchAll(/"([^"]+)"/g)) {
        let dir: string;
        if (spec.startsWith('.')) dir = posix.join(posix.dirname(normalizedPath(file.path)), spec);
        else if (module && owner && (spec === module || spec.startsWith(module + '/'))) dir = posix.join(posix.dirname(owner), spec.slice(module.length));
        else if (!module && spec.startsWith(repoName + '/')) dir = spec.slice(repoName.length + 1);
        else if (!module && spec.startsWith('github.com/' + repoName + '/')) dir = spec.slice(('github.com/' + repoName + '/').length);
        else continue;
        for (const [path, target] of resolver.byPath) {
          if (posix.dirname(path) === dir && path.endsWith('.go') && !path.endsWith('_test.go')) add(target, 'import');
        }
      }
    }
  } else if (file.path.endsWith('.rs')) {
    const root = normalizedPath(file.path).match(/^(.*(?:^|\/)src)\//)?.[1] ?? '.';
    for (const [, spec] of file.content.matchAll(/\buse\s+crate::([\w:]+)/g)) {
      const parts = spec.split('::').filter(Boolean);
      while (parts.length) {
        const stem = posix.join(root, ...parts);
        const target = resolver.byPath.get(stem + '.rs') ?? resolver.byPath.get(stem + '/mod.rs');
        if (target) { add(target, 'import'); break; }
        parts.pop();
      }
    }
  }
}

/** 仅进入能回到起点的分支；以环内最小路径为起点避免旋转重复。 */
function findCycles(outgoing: Map<string, string[]>) {
  const incoming = new Map<string, string[]>();
  for (const [from, targets] of outgoing) for (const to of targets) {
    if (!incoming.has(to)) incoming.set(to, []);
    incoming.get(to)!.push(from);
  }
  const cycles: string[][] = [];
  for (const start of outgoing.keys()) {
    const path = [start];
    const active = new Set(path);
    function visit(from: string) {
      const targets = outgoing.get(from) ?? [];
      if (!targets.length) return;
      // 排除当前路径后重新检查可达性，避免在死胡同枚举指数级数量的简单路径。
      const reachable = new Set([start]);
      const queue = [start];
      for (let i = 0; i < queue.length; i++) {
        for (const predecessor of incoming.get(queue[i]) ?? []) {
          if (predecessor <= start || active.has(predecessor) || reachable.has(predecessor)) continue;
          reachable.add(predecessor);
          queue.push(predecessor);
        }
      }
      for (const to of targets) {
        if (cycles.length === 5) return;
        if (to === start) cycles.push([...path, start]);
        else if (reachable.has(to)) {
          path.push(to); active.add(to);
          visit(to);
          path.pop(); active.delete(to);
        }
      }
    }
    visit(start);
    if (cycles.length === 5) break;
  }
  return cycles;
}

/** 架构图与变更影响分析共用同一份模块、依赖方向和分层判定。 */
function buildModuleGraph(files: StudioProjectFile[], repoName: string, endpoints: ExtractedApiEndpoint[]) {
  const routeSources = new Set(endpoints.map(endpoint => normalizedPath(endpoint.sourceFile)));
  const codeFiles = files.filter(isGraphSourceFile);
  const resolver = snapshotResolver(files);
  const symbols = new Map<string, Set<string>>();
  const starImporters = new Map<string, string[]>();
  for (const file of codeFiles) {
    const source = ['typescript', 'javascript'].includes(file.language) ? resolver.source(file) : undefined;
    symbols.set(file.path, new Set(extractExportedSymbols(file, source)));
    for (const stmt of source?.statements ?? []) {
      if (!ts.isExportDeclaration(stmt) || stmt.exportClause || !stmt.moduleSpecifier || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
      const target = resolver.script(file.path, stmt.moduleSpecifier.text);
      if (!target) continue;
      if (!starImporters.has(target.path)) starImporters.set(target.path, []);
      starImporters.get(target.path)!.push(file.path);
    }
  }
  // 星号重导出按符号集合传播，汇总模块互相引用时也能在集合稳定后终止。
  const pending = new Set(symbols.keys());
  for (const path of pending) {
    pending.delete(path);
    for (const importer of starImporters.get(path) ?? []) {
      const names = symbols.get(importer)!;
      const before = names.size;
      for (const name of symbols.get(path)!) if (name !== 'default') names.add(name);
      if (names.size > before) pending.add(importer);
    }
  }
  const nodes = codeFiles.map((file, idx) => {
    const dir = posix.dirname(normalizedPath(file.path)).split('/');
    while (dir[0] === 'src' || dir[0] === 'app') dir.shift();
    return {
      id: 'M' + idx, path: file.path, layer: architectureFileRole(file.path, routeSources.has(normalizedPath(file.path))),
      district: dir.filter(part => part !== '.').join('/') || 'root',
      lines: file.content ? file.content.split(/\r?\n/).length : 0, exportedCount: symbols.get(file.path)!.size,
    };
  });
  const depth: Partial<Record<ArchitectureFileRole, number>> = { ui: 0, entry: 1, service: 2, security: 3 };
  const layers = new Map(nodes.map(node => [node.path, node.layer]));
  const edges: Edge[] = [];
  const outgoing = new Map<string, string[]>();
  for (const file of codeFiles) {
    const targets = new Set<string>();
    const seen = new Set<string>();
    dependencies(file, resolver, repoName, (target, kind) => {
      if (!target || !layers.has(target.path) || seen.has(kind + ':' + target.path)) return;
      seen.add(kind + ':' + target.path);
      targets.add(target.path);
      const from = depth[layers.get(file.path)!];
      const to = depth[layers.get(target.path)!];
      const edge: Edge = { from: file.path, to: target.path, kind };
      if (from !== undefined && to !== undefined && from > to) edge.isReverseLayer = true;
      // 旧调用方按可枚举键比较普通导入边；接口序列化时显式写出默认类型。
      if (kind === 'import') Object.defineProperty(edge, 'kind', { enumerable: false });
      edges.push(edge);
    });
    outgoing.set(file.path, [...targets]);
  }
  return { nodes, edges, outgoing, resolver, symbols };
}

/**
 * 分析模块导入依赖关系并生成合规的 Mermaid 系统架构图与典型请求时序图。
 */
export function analyzeModuleArchitecture(files: StudioProjectFile[], repoName: string, endpoints = extractApiEndpoints(files)): ModuleDependencySummary {
  const { nodes, edges, outgoing, resolver, symbols } = buildModuleGraph(files, repoName, endpoints);
  const nodeIdByPath = new Map(nodes.map((n) => [n.path, n.id]));
  const layerGroups: Record<string, typeof nodes> = {
    ui: nodes.filter((n) => n.layer === 'ui'),
    entry: nodes.filter((n) => n.layer === 'entry'),
    service: nodes.filter((n) => n.layer === 'service'),
    security: nodes.filter((n) => n.layer === 'security'),
    other: nodes.filter((n) => n.layer === 'other' || n.layer === 'test'),
  };

  const flowLines: string[] = [
    'flowchart TD',
    `  Client["开发者 / 终端用户 (${sanitizeLabel(repoName)})"]`,
  ];

  const layerTitles: Record<string, string> = {
    ui: '前端交互视图层',
    entry: 'API 路由接入层',
    service: '核心业务与存储层',
    security: '安全校验与护栏层',
    other: '工程辅助与测试模块',
  };

  for (const [layer, items] of Object.entries(layerGroups)) {
    if (items.length === 0) continue;
    flowLines.push(`  subgraph ${layer}["${layerTitles[layer]}"]`);
    for (const item of items) {
      flowLines.push(`    ${item.id}["${sanitizeLabel(item.path)}"]`);
    }
    flowLines.push('  end');
  }

  if (layerGroups.ui.length > 0) {
    flowLines.push(`  Client --> ${layerGroups.ui[0].id}`);
  } else if (layerGroups.entry.length > 0) {
    flowLines.push(`  Client --> ${layerGroups.entry[0].id}`);
  }

  for (const entry of layerGroups.entry) {
    if (!edges.some((e) => e.to === entry.path)) {
      flowLines.push(`  Client --> ${entry.id}`);
    }
  }

  for (const edge of edges) {
    const fromId = nodeIdByPath.get(edge.from);
    const toId = nodeIdByPath.get(edge.to);
    if (fromId && toId) {
      flowLines.push(`  ${fromId} --> ${toId}`);
    }
  }

  const entry = layerGroups.entry.find(node => outgoing.get(node.path)?.length);
  const start = entry ?? nodes.find(node => outgoing.get(node.path)?.length) ?? layerGroups.entry[0] ?? nodes[0];
  let chain: string[] = [];
  function extend(path: string[]) {
    if (path.length > chain.length) chain = path;
    if (path.length >= 4) return;
    for (const target of outgoing.get(path[path.length - 1]) ?? []) {
      if (!path.includes(target)) extend([...path, target]);
      if (chain.length === 4) break;
    }
  }
  if (start) extend([start.path]);
  const seqLines = ['sequenceDiagram', '  participant User as 客户端'];
  for (const path of chain) seqLines.push('  participant ' + nodeIdByPath.get(path) + ' as ' + sanitizeLabel(path));
  if (start) {
    const calls = chain.slice(1).map((path, i) => {
      const from = resolver.byPath.get(normalizedPath(chain[i]))!;
      const to = resolver.byPath.get(normalizedPath(path))!;
      return ['typescript', 'javascript'].includes(from.language) ? importedCalls(resolver.source(from), to, resolver) : [];
    });
    const routes = endpoints.filter(ep => ep.sourceFile === start.path);
    const inHandler = (line: number, ep: ExtractedApiEndpoint) => line >= ep.line && line <= (ep.endLine ?? ep.line);
    const endpoint = routes.find(ep => calls[0]?.some(call => inHandler(call.line, ep))) ?? routes[0];
    seqLines.push('  User->>' + start.id + ': ' + (endpoint ? endpoint.method + ' ' + sanitizeLabel(endpoint.path) : '查看模块入口'));
    for (let i = 1; i < chain.length; i++) {
      const target = resolver.byPath.get(normalizedPath(chain[i]))!;
      const fn = ['typescript', 'javascript'].includes(target.language) ? exportedFunctions(resolver.source(target))[0]?.name : symbols.get(target.path)?.values().next().value;
      const call = calls[i - 1].find(item => i !== 1 || !endpoint || inHandler(item.line, endpoint));
      const label = call ? '源码调用 ' + sanitizeLabel(call.name) + '()' : '静态依赖' + (fn ? '（导出 ' + sanitizeLabel(fn) + '）' : '');
      seqLines.push('  ' + nodeIdByPath.get(chain[i - 1]) + '->>' + nodeIdByPath.get(target.path) + ': ' + label);
    }
    if (edges.length === 0) {
      const otherLayers = new Set([start.layer]);
      let last = start;
      for (const node of nodes) {
        if (otherLayers.has(node.layer) || otherLayers.size === 4) continue;
        otherLayers.add(node.layer);
        last = node;
        seqLines.push('  participant ' + node.id + ' as ' + sanitizeLabel(node.path));
      }
      seqLines.push('  Note over ' + [start.id, ...(start !== last ? [last.id] : [])].join(',') + ': 分层概览，快照中未解析出跨模块依赖');
    }
  }

  const hotspots = nodes
    .map((n) => {
      const inbound = edges.filter((e) => e.to === n.path).length;
      const outbound = edges.filter((e) => e.from === n.path).length;
      return { path: n.path, layer: n.layer, inbound, outbound };
    })
    .sort((a, b) => b.inbound + b.outbound - (a.inbound + a.outbound))
    .slice(0, 6);

  return {
    nodes,
    edges,
    hotspots,
    cyclePaths: findCycles(outgoing),
    reverseEdgeCount: edges.filter(edge => edge.isReverseLayer).length,
    mermaidFlowchart: flowLines.join('\n'),
    mermaidSequence: seqLines.join('\n'),
  };
}

function sanitizeLabel(raw: string): string {
  return raw.replace(/"/g, "'").replace(/[<>\r\n;]/g, ' ').replaceAll('%%', '');
}

export interface TestTargetInfo {
  symbol: string;
  kind: 'handler' | 'function' | 'class';
  line: number;
  assertions: string[];
}

/**
 * 解析目标代码文件，抽取可测函数、HTTP 处理器及建议边界断言，生成可直接运行的实用单元测试代码。
 */
export function generateTestBlueprint(file: StudioProjectFile): {
  framework: string;
  targets: TestTargetInfo[];
  skeletonCode: string;
} {
  const isPython = file.language === 'python';
  const functions = isPython
    ? [...file.content.matchAll(/^(async\s+)?def\s+([a-zA-Z]\w*)\s*\(/gm)].map(match => ({ name: match[2],
      line: file.content.slice(0, match.index).split('\n').length, defaultExport: false, async: !!match[1] }))
    : ['javascript', 'typescript'].includes(file.language) ? exportedFunctions(parseScript(file)) : [];
  const targets: TestTargetInfo[] = functions.map(fn => ({ symbol: fn.name, line: fn.line,
    kind: /^(GET|POST|PUT|PATCH|DELETE)$/.test(fn.name) ? 'handler' : 'function',
    assertions: ['使用已知输入调用目标符号，并与独立的预期返回值比较'] }));
  const first = functions[0];
  const framework = isPython ? 'pytest' : 'node:test + assert/strict';
  if (!first) return { framework, targets, skeletonCode: (isPython ? '#' : '//') + ' 未识别到可调用的导出函数；请人工选择目标。' };
  const name = first.name;
  const modulePath = file.path.replace(/\.py$/, '').replace(/\//g, '.');
  const skeletonCode = isPython
    ? [ 'import pytest', ...('async' in first && first.async ? ['import asyncio'] : []), 'from ' + modulePath + ' import ' + name, '',
        '@pytest.mark.skip(reason="请先填写参数和预期结果，再启用此用例")', 'def test_' + name + '():',
        '    args, expected = (), ...', '    actual = ' + ('async' in first && first.async ? 'asyncio.run(' + name + '(*args))' : name + '(*args)'), '    assert actual == expected' ].join('\n')
    : [ "import { test } from 'node:test';", "import assert from 'node:assert/strict';",
        'import ' + (first.defaultExport ? name : '{ ' + name + ' }') + ' from ' + JSON.stringify('../' + file.path) + ';', '',
        "test.skip('" + name + "：请先填写业务样例，再启用此用例', async () => {",
        '  const { args, expected } = fixture();', '  const actual = await ' + name + '(...args);',
        '  assert.deepEqual(actual, expected);', '});', '',
        'function fixture(): { args: Parameters<typeof ' + name + '>; expected: Awaited<ReturnType<typeof ' + name + '>> } {',
        '  throw new Error("请用已知输入和独立的预期结果替换此处");', '}' ].join('\n');
  return { framework, targets, skeletonCode };
}

/**
 * 提取单个源码文件中对外导出的核心函数、类、组件或路由处理符号名。
 */
function extractExportedSymbols(file: StudioProjectFile, source?: ts.SourceFile): string[] {
  const symbols = new Set<string>();
  const lines = file.content.split(/\r?\n/);

  if (file.language === 'python') {
    for (const rawLine of lines) {
      const fnMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rawLine);
      if (fnMatch && !fnMatch[1].startsWith('_')) {
        symbols.add(fnMatch[1]);
        continue;
      }
      const clsMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(rawLine);
      if (clsMatch && !clsMatch[1].startsWith('_')) {
        symbols.add(clsMatch[1]);
      }
    }
    return [...symbols];
  }

  if (file.language === 'typescript' || file.language === 'javascript') {
    for (const node of (source ?? parseScript(file)).statements) {
      if (ts.isExportDeclaration(node)) {
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const element of node.exportClause.elements) symbols.add(element.name.text);
        } else if (node.exportClause) symbols.add(node.exportClause.name.text);
      } else if (ts.isExportAssignment(node)) symbols.add('default');
      else if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
        if (ts.isVariableStatement(node)) {
          for (const decl of node.declarationList.declarations) if (ts.isIdentifier(decl.name)) symbols.add(decl.name.text);
        } else {
          const name = ts.getNameOfDeclaration(node as ts.Declaration);
          if (ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) symbols.add('default');
          else if (name) symbols.add(name.getText());
        }
      }
    }
  } else if (file.path.endsWith('.rs') || file.path.endsWith('.go')) {
    const pattern = file.path.endsWith('.rs') ? /^\s*pub\s+(?:async\s+)?(?:fn|struct|enum|type|const|trait|mod)\s+(\w+)/gm :
      /^(?:func\s+(?:\([^)]*\)\s*)?|(?:type|const|var)\s+)([A-Z]\w*)/gm;
    for (const match of file.content.matchAll(pattern)) symbols.add(match[1]);
  }
  return [...symbols];
}

const SEVERITY_PRIORITY: Record<'high' | 'medium' | 'low', number> = {
  high: 3,
  medium: 2,
  low: 1,
};

/**
 * 遍历工程内每个文件，汇总实时静态安全/边界隐患等级与导出符号清单（驱动全仓实时风险热力图）。
 */
export function summarizeFileRisks(files: StudioProjectFile[]): StudioFileRiskSummary[] {
  return files.map((file) => {
    const exportedSymbols = extractExportedSymbols(file).slice(0, 12);
    if (file.language === 'markdown') {
      return {
        path: file.path,
        issueCount: 0,
        highestSeverity: 'clean',
        exportedSymbols,
      };
    }

    const guard = runSecurityGuard(file.content, [file]);
    if (guard.findings.length === 0) {
      return {
        path: file.path,
        issueCount: 0,
        highestSeverity: 'clean',
        exportedSymbols,
      };
    }

    const sorted = [...guard.findings].sort(
      (a, b) => SEVERITY_PRIORITY[b.severity] - SEVERITY_PRIORITY[a.severity],
    );
    const top = sorted[0];

    return {
      path: file.path,
      issueCount: guard.findings.length,
      highestSeverity: top.severity,
      topRule: top.rule,
      topMessage: top.message,
      line: top.line,
      exportedSymbols,
    };
  });
}

/** 从全部变更节点同时出发，按到最近变更节点的距离划分直接与传递调用方。 */
function findUpstreamDependents(outgoing: Map<string, string[]>, changed: Set<string>) {
  const incoming = new Map<string, string[]>();
  for (const [from, targets] of outgoing) {
    for (const to of targets) {
      const callers = incoming.get(to);
      if (callers) callers.push(from);
      else incoming.set(to, [from]);
    }
  }
  const visited = new Set(changed);
  const queue = [...changed];
  const directDependents: string[] = [];
  const transitiveDependents: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    const dependents = i < changed.size ? directDependents : transitiveDependents;
    for (const caller of incoming.get(queue[i]) ?? []) {
      if (visited.has(caller)) continue;
      visited.add(caller);
      dependents.push(caller);
      queue.push(caller);
    }
  }
  return { directDependents, transitiveDependents, visited };
}

/**
 * 计算修改指定目标文件时的「改动爆炸半径（Blast Radius Impact Analysis）」报告：
 * 基于模块依赖拓扑执行反向图 BFS，定位 1-Hop 直接调用方、2-Hop+ 级联上游模块及受波及的对外 HTTP API。
 */
export function computeBlastRadius(files: StudioProjectFile[], targetPath: string): BlastRadiusReport {
  const normalizedInput = targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const matchedFile =
    files.find((f) => f.path.replace(/\\/g, '/') === normalizedInput) ||
    files.find((f) => f.path.replace(/\\/g, '/').endsWith(`/${normalizedInput}`));
  const canonicalTarget = matchedFile ? matchedFile.path : normalizedInput;

  const allEndpoints = extractApiEndpoints(files);
  const { outgoing } = buildModuleGraph(files, 'workspace', allEndpoints);
  const downstreamDependencies = outgoing.get(canonicalTarget) ?? [];
  const { directDependents, transitiveDependents, visited } = findUpstreamDependents(outgoing, new Set([canonicalTarget]));
  const affectedEndpoints = allEndpoints.filter(ep => visited.has(ep.sourceFile));

  // 综合直接波及数、间接波及数、波及 API 数与当前文件自身安全隐患计算 0-100 风险分
  const targetRisk = matchedFile ? summarizeFileRisks([matchedFile])[0] : undefined;
  const directScore = Math.min(45, directDependents.length * 18);
  const transitiveScore = Math.min(24, transitiveDependents.length * 8);
  const endpointScore = Math.min(28, affectedEndpoints.length * 7);
  const selfEntryBonus = allEndpoints.some((ep) => ep.sourceFile === canonicalTarget) ? 10 : 0;
  const securityPenalty =
    targetRisk?.highestSeverity === 'high'
      ? 22
      : targetRisk?.highestSeverity === 'medium'
        ? 12
        : targetRisk?.highestSeverity === 'low'
          ? 5
          : 0;

  const riskScore = Math.min(
    100,
    Math.max(0, directScore + transitiveScore + endpointScore + selfEntryBonus + securityPenalty),
  );
  const riskLevel: BlastRadiusReport['riskLevel'] =
    riskScore >= 60 ? 'critical' : riskScore >= 25 ? 'moderate' : 'safe';

  // 生成简洁具体的回归验证焦点列表
  const verificationFocus: string[] = [];
  if (targetRisk && targetRisk.exportedSymbols.length > 0) {
    verificationFocus.push(
      `核验导出符号签名兼容性：${targetRisk.exportedSymbols.slice(0, 4).join('、')}`,
    );
  }
  if (directDependents.length > 0) {
    verificationFocus.push(
      `回归检查 ${directDependents.length} 个 1-Hop 直接调用模块：${directDependents.slice(0, 3).join('、')}`,
    );
  }
  if (affectedEndpoints.length > 0) {
    verificationFocus.push(
      `重点联调受波及的 ${affectedEndpoints.length} 个对外接口：${affectedEndpoints
        .slice(0, 3)
        .map((ep) => `${ep.method} ${ep.path}`)
        .join('、')}`,
    );
  }
  if (targetRisk && targetRisk.issueCount > 0 && targetRisk.topRule) {
    verificationFocus.push(
      `优先修复当前文件检出的 ${targetRisk.topRule} 隐患（L${targetRisk.line ?? 1}）并重跑沙箱断言`,
    );
  }
  if (verificationFocus.length === 0) {
    verificationFocus.push('运行当前模块基础冒烟断言，确认导出接口与类型编译通过');
  }

  return {
    targetPath: canonicalTarget,
    riskScore,
    riskLevel,
    directDependents,
    transitiveDependents,
    downstreamDependencies,
    affectedEndpoints,
    verificationFocus,
  };
}

/** 对齐 foo.spec.ts、test_foo.py、FooTest.java 等命名，按完整词干匹配。 */
function regressionFileStem(path: string): string {
  return posix.parse(normalizedPath(path)).name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/^(?:tests?|specs?)[._-]|[._-](?:tests?|specs?)$/g, '')
    .replace(/\.(?:vue|svelte|[cm]?[jt]sx?)$/, '')
    .replace(/[._]/g, '-');
}

/** 合并整批工作树变更的影响范围，测试文件单独列入回归建议。 */
export function computeDiffBlastRadius(
  files: StudioProjectFile[],
  changedPaths: string[],
  endpoints?: ExtractedApiEndpoint[],
): DiffBlastRadiusReport {
  const sourcePaths = new Map(files.filter(isGraphSourceFile).map(file => [normalizedPath(file.path), file.path]));
  const changed = new Set<string>();
  const nonCodeChangedPaths: string[] = [];
  for (const path of new Set(changedPaths.filter(Boolean).map(normalizedPath))) {
    const source = sourcePaths.get(path);
    if (source !== undefined) changed.add(source);
    else nonCodeChangedPaths.push(path);
  }
  const report: DiffBlastRadiusReport = {
    changedPaths: [...changed], nonCodeChangedPaths, riskScore: 0, riskLevel: 'safe',
    directDependents: [], transitiveDependents: [], downstreamDependencies: [],
    reverseEdgesTouched: [], affectedEndpoints: [], recommendedTestFiles: [], verificationFocus: [],
  };
  if (nonCodeChangedPaths.length) {
    report.verificationFocus.push(`单独核对未进入当前源码图的变更（${nonCodeChangedPaths.slice(0, 3).join('、')}），确认是否影响构建或运行配置。`);
  }
  if (!changed.size) {
    if (!nonCodeChangedPaths.length) report.verificationFocus.push('当前没有待验证的文件变更。');
    return report;
  }

  const routes = endpoints ?? extractApiEndpoints(files);
  const { nodes, edges, outgoing } = buildModuleGraph(files, 'workspace', routes);
  const tests = new Set(nodes.filter(node => node.layer === 'test').map(node => node.path));
  const businessModule = (path: string) => !tests.has(path);
  const { directDependents, transitiveDependents, visited } = findUpstreamDependents(outgoing, changed);
  report.directDependents = directDependents.filter(businessModule);
  report.transitiveDependents = transitiveDependents.filter(businessModule);
  const downstream = new Set<string>();
  for (const path of changed) {
    for (const target of outgoing.get(path) ?? []) if (!changed.has(target)) downstream.add(target);
  }
  report.downstreamDependencies = [...downstream];

  // 多种导入方式可连接同一对模块，报告中的逆向边按有向路径对计数。
  const seenReverse = new Set<string>();
  for (const { from, to, isReverseLayer } of edges) {
    if (!isReverseLayer || !(changed.has(from) || changed.has(to))) continue;
    const pair = from + '\0' + to;
    if (seenReverse.has(pair)) continue;
    seenReverse.add(pair);
    report.reverseEdgesTouched.push({ from, to });
  }

  const impacted = new Set([...changed, ...report.directDependents, ...report.transitiveDependents].map(normalizedPath));
  report.affectedEndpoints = routes.filter(endpoint => impacted.has(normalizedPath(endpoint.sourceFile)));
  const changedBusiness = [...changed].filter(businessModule);
  const stems = new Set(changedBusiness.map(regressionFileStem));
  report.recommendedTestFiles = [...tests].filter(path => visited.has(path) || stems.has(regressionFileStem(path)));

  // 为不同信号分别设上限，保留对外接口和跨层逆向引用的独立权重。
  report.riskScore = Math.min(100,
    Math.min(12, changed.size + changedBusiness.length * 3) +
    Math.min(36, report.directDependents.length * 12) +
    Math.min(24, report.transitiveDependents.length * 6) +
    Math.min(30, report.affectedEndpoints.length * 12) +
    Math.min(35, report.reverseEdgesTouched.length * 25),
  );
  report.riskLevel = report.riskScore >= 60 ? 'critical' : report.riskScore >= 25 ? 'moderate' : 'safe';
  const focus = report.verificationFocus;
  if (report.directDependents.length || report.transitiveDependents.length) {
    const examples = [...report.directDependents, ...report.transitiveDependents].slice(0, 3).join('、');
    focus.push(`从 ${examples} 检查调用契约，覆盖 ${report.directDependents.length} 个直接调用方和 ${report.transitiveDependents.length} 个间接调用方。`);
  }
  if (report.reverseEdgesTouched.length) {
    const { from, to } = report.reverseEdgesTouched[0];
    focus.push(`复核 ${from} 对 ${to} 的跨层逆向引用，检查初始化顺序和循环依赖。`);
  }
  if (report.affectedEndpoints.length) {
    const examples = report.affectedEndpoints.slice(0, 3).map(ep => `${ep.method} ${ep.path}`).join('、');
    focus.push(`回归验证受影响接口（${examples}）的响应状态和数据结构。`);
  }
  if (report.recommendedTestFiles.length) {
    focus.push(`优先运行 ${report.recommendedTestFiles.slice(0, 3).join('、')}，对照变更前后的测试结果。`);
  } else {
    focus.push(`为 ${report.changedPaths.slice(0, 3).join('、')} 补充或定位覆盖本次修改的回归用例。`);
  }
  return report;
}
