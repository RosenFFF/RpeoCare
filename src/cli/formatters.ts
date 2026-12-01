import { appendFileSync, writeFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { AuditAgentActionPlan, CheckResult } from '../contracts/audit';
import type { CliDoctorItem, CliOutputFormat } from '../contracts/cli-bridge';
import type { ExtractedApiEndpoint, SecurityGuardReport } from '../contracts/studio';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const wideCharacter = /[\p{Ideographic}\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97c\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1b000}-\u{1b2ff}\u{1f200}-\u{1f251}]/u;

export function displayWidth(text: string): number {
  const plain = stripVTControlCharacters(text);
  if (/^[ -~]*$/.test(plain)) return plain.length;
  let width = 0;
  for (const { segment } of graphemes.segment(plain)) {
    if (/^[\p{Mark}\p{Cc}\p{Cf}\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+$/u.test(segment)) continue;
    if (segment.includes('\ufe0e') && !wideCharacter.test(segment)) {
      width += 1;
      continue;
    }
    width += wideCharacter.test(segment)
      || /\p{Emoji_Presentation}|\p{Regional_Indicator}|\u20e3/u.test(segment)
      || ((segment.includes('\ufe0f') || segment.includes('\u200d')) && /\p{Emoji}/u.test(segment))
      ? 2 : 1;
  }
  return width;
}

function singleLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/\p{Cc}/gu, '');
}

export function formatCliTable(headers: string[], rows: string[][]): string {
  const columns = rows.reduce((count, row) => Math.max(count, row.length), headers.length);
  if (!columns) return '(无记录)';
  const widths = Array<number>(columns).fill(1);
  const cells = [headers, ...rows].map(row => widths.map((_, index) => {
    const text = singleLine(row[index] ?? '');
    const width = displayWidth(text);
    widths[index] = Math.max(widths[index], width);
    return { text, width };
  }));
  const lines = cells.map(row => '| ' + row.map(({ text, width }, index) =>
    text + ' '.repeat(widths[index] - width)).join(' | ') + ' |');
  const separator = '+' + widths.map(width => '-'.repeat(width + 2)).join('+') + '+';
  return [lines[0], separator, ...(rows.length ? lines.slice(1) : ['(无记录)'])].join('\n');
}

export interface SarifRuleInput {
  id: string;
  name: string;
  shortDescription: string;
  helpText?: string;
  defaultLevel?: 'error' | 'warning' | 'note';
}

export interface SarifResultInput {
  ruleId: string;
  level: 'error' | 'warning' | 'note';
  message: string;
  filePath?: string;
  line?: number;
}

type Level = SarifResultInput['level'];
type Diagnostic = SarifResultInput & { relatedFiles?: string[] };
interface SarifInput<Result extends SarifResultInput = SarifResultInput> {
  toolName?: string;
  toolVersion?: string;
  rules: SarifRuleInput[];
  results: Result[];
}

function artifactUri(filePath: string): string {
  const path = filePath.replaceAll('\\', '/');
  const paths = /^(?:[a-z]:\/|\/\/)/i.test(path) ? win32 : posix;
  const root = paths.parse(path).root;
  const cwd = process.cwd().replaceAll('\\', '/');
  const relative = root && root.toLowerCase() === paths.parse(cwd).root.toLowerCase()
    ? paths.relative(cwd, path) : path.slice(root.length);
  return posix.normalize(relative.replaceAll('\\', '/').replace(/^\/+/, '')).split('/')
    .map(part => encodeURIComponent(part.toWellFormed())).join('/');
}

function isSourceLine(line?: number): line is number {
  return line !== undefined && Number.isInteger(line) && line > 0;
}

function physicalLocation(filePath: string, line?: number) {
  return { physicalLocation: {
    artifactLocation: { uri: artifactUri(filePath) },
    ...(isSourceLine(line) ? { region: { startLine: line } } : {}),
  } };
}

function sarifText(value: string) {
  const text = stripVTControlCharacters(value) || '未提供说明';
  return { text: text.replace(/[{}]/g, '$&$&') };
}

function sarifLog(input: SarifInput<Diagnostic>) {
  const rules = new Map<string, SarifRuleInput>();
  for (const rule of input.rules) if (!rules.has(rule.id)) rules.set(rule.id, rule);
  for (const { ruleId } of input.results) {
    if (!rules.has(ruleId)) rules.set(ruleId, { id: ruleId, name: ruleId, shortDescription: ruleId });
  }
  const ruleIndices = new Map(Array.from(rules.keys(), (id, index) => [id, index]));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: {
        name: input.toolName ?? 'RepoCare CLI',
        version: input.toolVersion ?? '0.4.0',
        informationUri: 'https://github.com/repocare',
        rules: Array.from(rules.values(), rule => ({
          id: rule.id, name: rule.name, shortDescription: sarifText(rule.shortDescription),
          ...(rule.helpText ? { help: sarifText(rule.helpText) } : {}),
          ...(rule.defaultLevel ? { defaultConfiguration: { level: rule.defaultLevel } } : {}),
        })),
      } },
      results: input.results.map(result => ({
        ruleId: result.ruleId, ruleIndex: ruleIndices.get(result.ruleId),
        level: result.level, message: sarifText(result.message),
        ...(result.filePath ? { locations: [physicalLocation(result.filePath, result.line)] } : {}),
        ...(result.relatedFiles?.length ? { relatedLocations: result.relatedFiles.map((file, index) =>
          ({ id: index + 1, ...physicalLocation(file) })) } : {}),
      })),
    }],
  };
}

export function buildSarifLog(input: SarifInput): Record<string, unknown> {
  return sarifLog(input);
}

export interface GithubAnnotationInput {
  level: 'error' | 'warning' | 'notice';
  title: string;
  message: string;
  file?: string;
  line?: number;
}

function escapeData(value: string): string {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function escapeProperty(value: string): string {
  return escapeData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

export function formatGithubAnnotations(items: GithubAnnotationInput[]): string {
  return items.map(({ level, title, message, file, line }) => {
    const properties = [];
    if (file) properties.push('file=' + escapeProperty(file));
    if (file && isSourceLine(line)) properties.push('line=' + line);
    properties.push('title=' + escapeProperty(title));
    return `::${level} ${properties.join(',')}::${escapeData(message)}`;
  }).join('\n');
}

export function writeSummaryFileIfRequested(markdown: string, summaryFileFlag?: string | boolean,
  env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (typeof summaryFileFlag === 'string' && summaryFileFlag.trim()) {
    writeFileSync(summaryFileFlag, markdown, 'utf8');
    return summaryFileFlag;
  }
  const path = env.GITHUB_STEP_SUMMARY;
  if (path?.trim()) {
    appendFileSync(path, markdown, 'utf8');
    return path;
  }
  return undefined;
}

type HumanFormat = 'markdown' | 'table';

function humanText(format: HumanFormat, text: string): string {
  const plain = singleLine(text);
  return format === 'markdown' ? plain.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replace(/[\\|`*~[\]]/g, '\\$&') : plain;
}

function heading(format: HumanFormat, text: string, depth = 2): string {
  return (format === 'markdown' ? '#'.repeat(depth) + ' ' : '') + humanText(format, text);
}

function reportTable(format: HumanFormat, headers: string[], rows: string[][]): string {
  if (format === 'table') return formatCliTable(headers, rows);
  const row = (cells: string[]) => '| ' + cells.map(cell => humanText(format, cell)).join(' | ') + ' |';
  const body = rows.length ? rows : [headers.map((_, index) => index === 0 ? '(无记录)' : '')];
  return [row(headers), row(headers.map(() => '---')), ...body.map(row)].join('\n');
}

function reportSections(format: HumanFormat, sections: string[]): string {
  return sections.join('\n\n') + (format === 'markdown' ? '\n' : '');
}

function diagnosticsOutput(format: 'sarif' | 'github', summary: string, rules: SarifRuleInput[],
  results: Diagnostic[], notices: GithubAnnotationInput[] = []): string {
  if (format === 'sarif') return JSON.stringify(sarifLog({ rules, results }), null, 2);
  const titles = new Map(rules.map(rule => [rule.id, rule.name]));
  const annotations = results.map((result): GithubAnnotationInput => ({
    level: result.level === 'note' ? 'notice' : result.level,
    title: titles.get(result.ruleId) ?? result.ruleId, message: result.message,
    file: result.filePath, line: result.line,
  }));
  return [formatGithubAnnotations([...annotations, ...notices]), summary].filter(Boolean).join('\n');
}

interface VerifyInput {
  ok: boolean;
  strict: boolean;
  cases: Array<{
    id: string; state: string; coverage: string; regressed: boolean;
    valid: boolean; passed: boolean; errors: string[];
  }>;
}

export function formatVerifyOutput(input: VerifyInput, format: CliOutputFormat): string {
  if (format === 'json') return JSON.stringify({ ok: input.ok, cases: input.cases });
  const { cases, strict } = input;
  const summary = `复核${input.ok ? '通过' : '未通过'}；共 ${cases.length} 例，回执一致 ${cases.filter(row => row.valid).length}，`
    + `行为通过 ${cases.filter(row => row.passed).length}，回归 ${cases.filter(row => row.regressed).length}；严格门禁：${strict ? '启用' : '未启用'}。`;
  if (format === 'sarif' || format === 'github') {
    const receipt = 'verify/receipt-integrity', behavior = 'verify/behavior';
    const results = cases.flatMap((row): Diagnostic[] => {
      const gateFailed = !row.valid || (strict && !row.passed);
      if (!gateFailed && !(format === 'github' && (row.regressed || !row.passed))) return [];
      const reason = !row.valid ? '回执不一致' : strict ? '严格门禁未通过' : '行为未获验证';
      const message = [`${row.id}：${reason}（目标 ${row.state}，正常检查 ${row.coverage}）`,
        ...(row.regressed ? ['检测到回归'] : []), ...row.errors].join('；');
      return [{ ruleId: row.valid ? behavior : receipt, level: gateFailed ? 'error' : 'warning', message }];
    });
    return diagnosticsOutput(format, summary, [
      { id: receipt, name: '回执一致性', shortDescription: '复核回执结构与记录的一致性。' },
      { id: behavior, name: '行为验证', shortDescription: '核对目标行为与正常行为的双版同测试结果。' },
    ], results);
  }
  return reportSections(format, [heading(format, '双版同测试验证'), summary,
    reportTable(format, ['案例', '目标', '正常检查', '回归', '回执复核', '行为通过', '错误'], cases.map(row =>
      [row.id, row.state, row.coverage, row.regressed ? '是' : '否', row.valid ? '一致' : '不一致',
        row.passed ? '是' : '否', row.errors.join('；')])),
  ]);
}

interface AuditInput {
  repoName: string;
  checks: CheckResult[];
  treeTruncated: boolean;
  warnings: string[];
  plan?: AuditAgentActionPlan;
  generatedFiles?: string[];
}

const auditLevels: Record<CheckResult['status'] | 'missing', Level | undefined> = {
  pass: undefined, missing: 'warning', needs_attention: 'note', unknown: 'note',
};

export function formatAuditOutput(input: AuditInput, format: CliOutputFormat): string {
  const { checks, treeTruncated, warnings, plan, generatedFiles } = input;
  if (format === 'json') return JSON.stringify({ checks, treeTruncated, warnings,
    ...(plan ? { plan } : {}), ...(generatedFiles?.length ? { generatedFiles } : {}),
  });
  const summary = `治理体检：${checks.length} 项，静态检查通过 ${checks.filter(check => check.status === 'pass').length} 项；`
    + `目录${treeTruncated ? '已截断' : '未截断'}，警告 ${warnings.length} 条。`;
  const scopeNotes = [...(treeTruncated ? ['目录不完整，未见文件不代表文件不存在。'] : []), ...warnings];
  if (format === 'sarif' || format === 'github') {
    const rules = checks.map(check => ({ id: check.id, name: check.title, shortDescription: check.title,
      helpText: check.suggestion, defaultLevel: auditLevels[check.status] }));
    const results = checks.flatMap((check): Diagnostic[] => {
      const level = auditLevels[check.status];
      if (!level) return [];
      const [filePath, ...relatedFiles] = [...new Set(check.evidence.map(item => item.path)
        .filter(path => path && path !== '/' && path !== '.'))];
      return [{ ruleId: check.id, level, message: check.summary, filePath, relatedFiles }];
    });
    return diagnosticsOutput(format, summary, rules, results, scopeNotes.map(message =>
      ({ level: 'warning', title: '体检范围', message })));
  }
  const sections = [heading(format, `治理体检：${input.repoName}`), summary,
    reportTable(format, ['检查', '状态', '摘要', '证据路径'], checks.map(check =>
      [check.title, check.status, check.summary, check.evidence.map(item => item.path).join('；')])),
  ];
  if (scopeNotes.length) sections.push(heading(format, '范围与警告', 3),
    scopeNotes.map(note => '- ' + humanText(format, note)).join('\n'));
  if (plan) {
    const priorities = [...plan.priorities].sort((left, right) => left.priority.localeCompare(right.priority));
    sections.push(heading(format, '整改路线图', 3), humanText(format, plan.summary),
      reportTable(format, ['优先级', '检查项', '目标路径', '原因', '可生成草稿'], priorities.map(item =>
        [item.priority, item.checkTitle, item.targetPath, item.reason, item.canAutoDraft ? '是' : '否'])));
  }
  if (generatedFiles?.length) sections.push(heading(format, '已生成文件', 3),
    generatedFiles.map(file => '- ' + humanText(format, file)).join('\n'));
  return reportSections(format, sections);
}

interface ScanInput {
  repoName: string;
  scannedFiles: number;
  report: SecurityGuardReport;
  diffs?: Array<{ path: string; fixedRules: string[]; patch: string }>;
  endpoints?: Array<Pick<ExtractedApiEndpoint, 'method' | 'path' | 'sourceFile' | 'line' | 'summary'>>;
  mermaid?: string;
}

const scanLevels: Record<SecurityGuardReport['findings'][number]['severity'], Level> = {
  high: 'error', medium: 'warning', low: 'note',
};

function codeBlock(format: HumanFormat, language: 'diff' | 'mermaid', content: string): string {
  const body = stripVTControlCharacters(content).replace(/\r\n?/g, '\n');
  if (format === 'table') return body;
  const length = (body.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length + 1), 3);
  const fence = '`'.repeat(length);
  return `${fence}${language}\n${body}${body.endsWith('\n') ? '' : '\n'}${fence}`;
}

function sourceLocation(file?: string, line?: number): string {
  return file && isSourceLine(line) ? `${file}:${line}` : file || '未定位';
}

export function formatScanOutput(input: ScanInput, format: CliOutputFormat): string {
  if (format === 'json') return JSON.stringify(input);
  const { report, diffs, endpoints, mermaid } = input;
  const { findings } = report;
  const summary = `扫描 ${input.scannedFiles} 个文件；静态门禁${report.passed ? '通过' : '未通过'}，`
    + `评分 ${report.score}/100，发现 ${findings.length} 项。`;
  if (format === 'sarif' || format === 'github') {
    const rules = findings.map(item => ({ id: item.rule, name: item.rule, shortDescription: item.message,
      helpText: item.suggestion, defaultLevel: scanLevels[item.severity] }));
    const results = findings.map(item => ({ ruleId: item.rule, level: scanLevels[item.severity],
      message: item.message, filePath: item.filePath, line: item.line }));
    return diagnosticsOutput(format, summary, rules, results);
  }
  const sections = [heading(format, `安全与架构扫描：${input.repoName}`), summary,
    reportTable(format, ['级别', '规则', '位置', '发现', '建议'], findings.map(item =>
      [item.severity, item.rule, sourceLocation(item.filePath, item.line), item.message, item.suggestion])),
  ];
  if (report.referencedPaths.length) sections.push(heading(format, '引用路径核对', 3),
    reportTable(format, ['路径', '存在于快照'], report.referencedPaths.map(item => [item.path, item.verified ? '是' : '否'])));
  if (endpoints?.length) sections.push(heading(format, 'API 端点', 3),
    reportTable(format, ['方法', '路径', '源码位置', '摘要'], endpoints.map(item =>
      [item.method, item.path, sourceLocation(item.sourceFile, item.line), item.summary])));
  if (mermaid) sections.push(heading(format, '架构图', 3), codeBlock(format, 'mermaid', mermaid));
  if (diffs?.length) {
    sections.push(heading(format, '候选修复预览（未经执行验证）', 3));
    for (const diff of diffs) sections.push(humanText(format, `${diff.path}：${diff.fixedRules.join('、')}`),
      codeBlock(format, 'diff', diff.patch));
  }
  return reportSections(format, sections);
}

interface DoctorInput {
  ok: boolean;
  items: CliDoctorItem[];
  configPath: string;
  webUrl: string;
}

export function formatDoctorOutput(input: DoctorInput, format: CliOutputFormat): string {
  if (format === 'json') return JSON.stringify(input);
  const { items } = input;
  const summary = `环境诊断${input.ok ? '通过' : '未通过'}；共 ${items.length} 项，`
    + `警告 ${items.filter(item => item.status === 'warn').length}，失败 ${items.filter(item => item.status === 'fail').length}。`;
  if (format === 'sarif' || format === 'github') {
    const rules = items.map(item => ({ id: item.id, name: item.label, shortDescription: item.label }));
    const results = items.flatMap((item): Diagnostic[] => item.status === 'ok' ? [] : [{
      ruleId: item.id, level: item.status === 'fail' ? 'error' : 'warning', message: item.detail,
    }]);
    return diagnosticsOutput(format, summary, rules, results);
  }
  return reportSections(format, [heading(format, '环境诊断'), summary,
    reportTable(format, ['配置文件', 'Web 地址'], [[input.configPath, input.webUrl]]),
    reportTable(format, ['诊断项', '状态', '详情'], items.map(item => [item.label, item.status, item.detail])),
  ]);
}
