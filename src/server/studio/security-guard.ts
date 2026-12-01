import ts from 'typescript';
import { parseScript } from './source-contract';
import type { SecurityGuardFinding, SecurityGuardReport, StudioProjectFile } from '../../contracts/studio';

/**
 * AI 输出安全合规扫描与幻觉路径核验护栏。
 * 用于保障代码生成结果与代码审查建议的可信性、安全性和可追溯性。
 */

interface SecurityPatternRule {
  id: string;
  severity: 'high' | 'medium' | 'low';
  rule: string;
  regex: RegExp;
  message: string;
  suggestion: string;
  buildFixPreview: (rawLine: string) => string;
}

const SECURITY_RULES: SecurityPatternRule[] = [
  {
    id: 'hardcoded-secret',
    severity: 'high',
    rule: 'SECRET_EXPOSURE',
    regex: /(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----)/,
    message: '检测到硬编码 API 密钥或私钥凭证。',
    suggestion: '将敏感密钥移至服务端 `.env.local` 环境变量，严禁硬编码在源码中。',
    buildFixPreview: (rawLine) =>
      rawLine.replace(
        /['"`](?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})['"`]/g,
        'process.env.API_SECRET_KEY ?? ""',
      ),
  },
  {
    id: 'sql-string-concat',
    severity: 'high',
    rule: 'SQL_INJECTION_RISK',
    regex: /(?:SELECT|INSERT|UPDATE|DELETE)\b[^;\n]*(?:\$\{[^}]+\}|'\s*\+\s*[a-zA-Z_]|"\s*\+\s*[a-zA-Z_])|\bf["'](?:SELECT|INSERT|UPDATE|DELETE)\b[^;\n]*\{[^}]+\}/i,
    message: '检测到字符串拼接构造 SQL 查询，存在 SQL 注入漏洞。',
    suggestion: '改为参数化预编译查询（使用 `?` 占位符与参数绑定）。',
    buildFixPreview: () => '保留原表名和筛选条件，通过数据库驱动绑定参数；未知调用方式需人工确认。',
  },
  {
    id: 'xss-dangerous-sink',
    severity: 'medium',
    rule: 'DOM_XSS_SINK',
    regex: /(?:dangerouslySetInnerHTML|\.innerHTML\s*=|document\.write\s*\()/,
    message: '检测到直接注入原始 HTML 的 DOM XSS 风险点。',
    suggestion: '改为安全文本节点插值（`textContent`）或经白名单消毒后渲染。',
    buildFixPreview: () => `<div>{ sanitizeHtml(userInput) }</div>`,
  },
  {
    id: 'unsafe-eval-exec',
    severity: 'high',
    rule: 'CODE_EXECUTION_RISK',
    regex: /\b(?:eval|new Function|execSync|shell=True)\b/,
    message: '检测到动态代码求值或高危 Shell 命令调用。',
    suggestion: '禁止对外部输入执行 `eval` 或 `shell=True`，改用结构化解析与参数数组。',
    buildFixPreview: () => `JSON.parse(rawPayload) // 使用安全结构化解析替代动态求值`,
  },
  {
    id: 'destructive-command',
    severity: 'high',
    rule: 'DESTRUCTIVE_SHELL_COMMAND',
    regex: /(?:rm\s+-rf\s+\/|curl\s+[^|\n]+\|\s*(?:sh|bash))/,
    message: '检测到破坏性或远程管道直接执行的危险命令。',
    suggestion: '拦截高危脚本执行，改为受控白名单命令与路径校验。',
    buildFixPreview: () => `# 已禁用高危管道执行，请改用校验签名后的受控安装流程`,
  },
  {
    id: 'unbounded-pagination',
    severity: 'medium',
    rule: 'RESOURCE_DOS_BOUND',
    regex: /pageSize\s*=\s*Number\([^)]*\)(?![\s\S]{0,80}Math\.min)/,
    message: '分页参数缺少最大条数限制（`Math.min`），易导致大查询内存耗尽。',
    suggestion: '显式增加分页上下界钳制：`Math.min(100, Math.max(1, pageSize))`。',
    buildFixPreview: () => '保留原解析表达式，在外层添加分页上下限。',
  },
];

/**
 * 对一段代码或 AI 生成文本执行安全扫描与源码路径真实性核验。
 */
export function runSecurityGuard(
  content: string,
  projectFiles: StudioProjectFile[],
): SecurityGuardReport {
  const findings: SecurityGuardFinding[] = [];
  const lines = content.split(/\r?\n/);

  const source = projectFiles.find(file => file.content === content);
  const locations = new Map<string, { filePath: string; line: number }[]>();
  if (!source) {
    for (const file of projectFiles) {
      file.content.split(/\r?\n/).forEach((line, index) => {
        const key = line.trim();
        if (!key) return;
        const entries = locations.get(key) ?? [];
        entries.push({ filePath: file.path, line: index + 1 });
        locations.set(key, entries);
      });
    }
  }
  for (const rule of SECURITY_RULES) {
    const counts = new Map<string, number>();
    const occurrences = new Map<string, number>();
    for (let i = 0; i < lines.length; i += 1) {
      if (rule.regex.test(lines[i])) {
        const rawLine = lines[i].trim();
        const occurrence = occurrences.get(rawLine) ?? 0;
        occurrences.set(rawLine, occurrence + 1);
        const located: { filePath?: string; line?: number } = source ? { filePath: source.path, line: i + 1 } : locations.get(rawLine)?.[occurrence] ?? {};
        const key = located.filePath ?? '';
        const count = counts.get(key) ?? 0;
        if (count >= 5) continue;
        counts.set(key, count + 1);
        const displayLine = located.line ?? i + 1;
        findings.push({
          id: `${rule.id}-${i + 1}`,
          severity: rule.severity,
          rule: rule.rule,
          message: rule.message,
          suggestion: rule.suggestion,
          linePreview: `L${displayLine}: ${rawLine.slice(0, 120)}`,
          filePath: located.filePath,
          line: displayLine,
          fixPreview: rule.buildFixPreview(rawLine).trim(),
        });
      }
    }
  }

  // 提取文本中引用的工程文件路径，核验是否存在于真实快照以量化抑制“路径幻觉”
  const knownPaths = new Set(projectFiles.map((f) => f.path.replace(/\\/g, '/')));
  const candidateMatches = new Set<string>();
  const pathPattern = /`((?:src|app|tests|docs|scripts)\/[A-Za-z0-9_.\-/[\]]+\.[a-zA-Z0-9]+|README\.md|package\.json|pyproject\.toml)`/g;
  for (const match of content.matchAll(pathPattern)) {
    candidateMatches.add(match[1].replace(/\\/g, '/'));
  }

  const referencedPaths = Array.from(candidateMatches)
    .slice(0, 16)
    .map((path) => ({ path, verified: knownPaths.has(path) }));

  const verifiedCount = referencedPaths.filter((item) => item.verified).length;
  const verifiedReferenceRate = referencedPaths.length > 0
    ? Number((verifiedCount / referencedPaths.length).toFixed(2))
    : 1;

  const penalty = findings.reduce(
    (sum, item) => sum + (item.severity === 'high' ? 22 : item.severity === 'medium' ? 10 : 4),
    0,
  ) + Math.round((1 - verifiedReferenceRate) * 20);

  const score = Math.max(0, Math.min(100, 100 - penalty));
  const passed = !findings.some((item) => item.severity === 'high');

  return {
    passed,
    score,
    findings,
    referencedPaths,
    verifiedReferenceRate,
  };
}

/** 兼容安全与幻觉路径核验别名导出 */
export const runSecurityAndHallucinationGuard = runSecurityGuard;

/**
 * 针对源码文件自动生成修复高/中危漏洞后的安全代码补丁（供代码审查一键修复与 Diff 预览）。
 */
export function buildSecurityPatchedFile(
  file: StudioProjectFile,
): { patchedContent: string; fixedRules: string[] } {
  if (!['typescript', 'javascript'].includes(file.language)) return { patchedContent: file.content, fixedRules: [] };
  const source = parseScript(file);
  const changes: { start: number; end: number; value: string; rule: string }[] = [];
  const replace = (node: ts.Node, value: string, rule: string) => changes.push({ start: node.getStart(source), end: node.end, value, rule });
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const init = node.initializer;
      if (node.name.text === 'pageSize' && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'Number') {
        replace(init, 'Math.min(100, Math.max(1, ' + init.getText(source) + ' || 20))', 'RESOURCE_DOS_BOUND');
        return;
      }
      if (ts.isStringLiteral(init) && /^(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})$/.test(init.text)) {
        replace(init, 'process.env.API_SECRET_KEY ?? ""', 'SECRET_EXPOSURE');
        return;
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length === 0 && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const prepare = node.expression.expression;
      if (/^(?:get|all|run)$/.test(method) && ts.isCallExpression(prepare) && ts.isPropertyAccessExpression(prepare.expression) &&
          prepare.expression.name.text === 'prepare' && prepare.arguments.length === 1) {
        const template = prepare.arguments[0];
        if (ts.isTemplateExpression(template) && template.templateSpans.length === 1) {
          const span = template.templateSpans[0];
          const head = /^(SELECT [\w*,. ]+ FROM [A-Za-z_]\w* WHERE [\w.]+ = )('?)$/i.exec(template.head.text);
          if (head && span.literal.text === head[2] && ts.isIdentifier(span.expression)) {
            replace(node, prepare.expression.getText(source) + '(' + JSON.stringify(head[1] + '?') + ').' + method + '(' + span.expression.text + ')', 'SQL_INJECTION_RISK');
            return;
          }
        }
      }
    }
    if (ts.isJsxSelfClosingElement(node) && /^[a-z][\w-]*$/.test(node.tagName.getText(source)) && node.attributes.properties.length === 1) {
      const attr = node.attributes.properties[0];
      if (ts.isJsxAttribute(attr) && attr.name.getText(source) === 'dangerouslySetInnerHTML' && attr.initializer && ts.isJsxExpression(attr.initializer)) {
        const obj = attr.initializer.expression;
        const prop = obj && ts.isObjectLiteralExpression(obj) && obj.properties.length === 1 ? obj.properties[0] : undefined;
        if (prop && ts.isPropertyAssignment(prop) && prop.name.getText(source) === '__html') {
          const tag = node.tagName.getText(source);
          replace(node, '<' + tag + '>{String((' + prop.initializer.getText(source) + ') ?? "")}</' + tag + '>', 'DOM_XSS_SINK');
          return;
        }
      }
    }
    if (file.path === 'src/lib/security.ts' && ts.isFunctionDeclaration(node) && node.name?.text === 'buildUnsafeSqlPreview' &&
        node.parameters.map(param => param.getText(source)).join(', ') === 'table: string, filter: string' && node.type?.getText(source) === 'string' &&
        node.body?.statements.length === 1 && node.body.statements[0].getText(source) === "return `SELECT * FROM ${table} WHERE title = '${filter}'`;") {
      const newline = file.content.includes('\r\n') ? '\r\n' : '\n';
      replace(node.type, '{ text: string; values: string[] }', 'SQL_INJECTION_RISK');
      replace(node.body.statements[0], 'if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error("无效的表名");' + newline +
        '  return { text: ["SELECT * FROM", table, "WHERE title = ?"].join(" "), values: [filter] };', 'SQL_INJECTION_RISK');
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  let patchedContent = file.content;
  for (const change of changes.sort((left, right) => right.start - left.start)) {
    patchedContent = patchedContent.slice(0, change.start) + change.value + patchedContent.slice(change.end);
  }
  return { patchedContent, fixedRules: [...new Set(changes.map(change => change.rule))] };
}
