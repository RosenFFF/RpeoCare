import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, opendirSync,
  readSync, realpathSync, writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AuditAgentActionPlan, AuditReport, CheckResult, RepoSnapshot } from '../../contracts/audit';
import type { CliCommandModule, CliSyncAuditInput, ParsedCliArgs } from '../../contracts/cli-bridge';
import { runRules } from '../../server/audit/rules';
import { assertSafeTargetWrite, cliApiRequest, detectLocalGitMeta, resolveOutputFormat, resolveWebEndpoint } from '../context';
import { formatAuditOutput, writeSummaryFileIfRequested } from '../formatters';

const ignoredNames = new Set(['.git', 'node_modules', '.next', 'data', '_local_archive']);
const snapshotPaths = [
  'package.json', 'pyproject.toml', 'README.md', 'CONTRIBUTING.md',
  '.github/CONTRIBUTING.md', '.github/PULL_REQUEST_TEMPLATE.md',
];
const entryLimit = 50_000;
const fileByteLimit = 100_000;
const totalByteLimit = 350_000;
const noFollow = (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);

function repoCouldSupplyGit(root: string): boolean {
  const windows = process.platform === 'win32';
  const search = (process.env.PATH ?? '').split(delimiter);
  if (windows) search.unshift(root);
  for (const entry of search) {
    const directory = resolve(root, windows ? entry.replace(/^\u0022|\u0022$/g, '') : entry);
    const fromRoot = relative(root, directory);
    if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) continue;
    try {
      if ((windows ? ['git.exe', 'git.com', 'git.cmd', 'git.bat'] : ['git']).some(name =>
        lstatSync(join(directory, name), { throwIfNoEntry: false }))) return true;
    } catch { return true; }
  }
  return false;
}

function collectTree(root: string, snapshot: RepoSnapshot) {
  const directories = [''];
  let seen = 0;
  traversal: while (directories.length) {
    const relative = directories.pop()!;
    const absolute = join(root, relative);
    try {
      if (realpathSync(absolute) !== absolute) {
        snapshot.treeTruncated = true;
        continue;
      }
      const directory = opendirSync(absolute);
      try {
        for (let entry; (entry = directory.readSync());) {
          if (seen === entryLimit) {
            snapshot.treeTruncated = true;
            break traversal;
          }
          seen++;
          if (entry.isSymbolicLink() || ignoredNames.has(entry.name.toLowerCase())) continue;
          const child = relative ? `${relative}/${entry.name}` : entry.name;
          if (entry.isDirectory()) directories.push(child);
          else if (entry.isFile()) snapshot.files.push({ path: child, sha: '' });
        }
      } finally { directory.closeSync(); }
    } catch { snapshot.treeTruncated = true; }
  }
  snapshot.files.sort((left, right) => left.path.localeCompare(right.path));
}

function collectContents(root: string, snapshot: RepoSnapshot) {
  let remaining = totalByteLimit;
  for (const path of snapshotPaths) {
    if (!snapshot.files.some(file => file.path === path)) continue;
    const absolute = join(root, path);
    try {
      const before = lstatSync(absolute);
      if (!before.isFile() || realpathSync(absolute) !== absolute) continue;
      const descriptor = openSync(absolute, constants.O_RDONLY | noFollow);
      try {
        const opened = fstatSync(descriptor);
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || realpathSync(absolute) !== absolute) continue;
        const buffer = Buffer.alloc(Math.min(remaining, fileByteLimit, opened.size));
        const count = readSync(descriptor, buffer, 0, buffer.length, 0);
        remaining -= count;
        snapshot.contents.push({ path, content: buffer.toString('utf8', 0, count), truncated: count !== fstatSync(descriptor).size });
      } finally { closeSync(descriptor); }
    } catch { snapshot.warnings.push(`配置不可读：${path}`); }
  }
}

export function collectLocalRepoSnapshot(directory: string): { root: string; snapshot: RepoSnapshot } {
  const path = resolve(directory);
  if (!lstatSync(path).isDirectory()) throw new Error('仓库路径必须是真实目录');
  const root = realpathSync(path);
  const name = basename(root) || root;
  const gitMeta = repoCouldSupplyGit(root) ? undefined : detectLocalGitMeta(root);
  const snapshot: RepoSnapshot = {
    repository: {
      sourceKind: 'local', name, owner: '', fullName: name, url: gitMeta?.repoUrl || '',
      description: '', branch: gitMeta?.branch || '', sha: gitMeta?.commitSha || '', language: null,
    },
    files: [], contents: [], warnings: gitMeta ? [] : ['无法排除仓库内的同名 Git 程序，已跳过版本信息读取。'], treeTruncated: false,
  };
  collectTree(root, snapshot);
  collectContents(root, snapshot);
  return { root, snapshot };
}

export function runLocalAudit(directory: string) {
  const { root, snapshot } = collectLocalRepoSnapshot(directory);
  const checks: CheckResult[] = runRules(snapshot).map(check => ({
    ...check, evidence: check.evidence.map(({ path, note }) => ({ path, note })),
  }));
  return { root, snapshot, checks };
}

const draftTemplates = [
  {
    id: 'readme', path: 'README.md',
    body: '# 项目说明\n\n## 用途\n请说明项目解决的问题及适用范围。\n\n## 最小使用示例\n请提供一个真实输入、操作步骤及预期输出。',
  },
  {
    id: 'contributing', path: 'CONTRIBUTING.md',
    body: '# 贡献指南\n\n## 提交改动\n1. 描述要解决的问题和预期行为。\n2. 说明改动范围并关联相关 Issue。\n3. 附上实际执行的检查、环境和结果；未执行请说明原因。',
  },
  {
    id: 'issue-template', path: '.github/ISSUE_TEMPLATE/bug_report.md',
    body: '---\nname: 问题反馈\nabout: 提交可复核的问题描述与复现信息\n---\n\n## 问题描述\n\n## 最小复现步骤\n\n## 预期与实际行为\n\n## 环境与版本\n\n## 相关日志（请先脱敏）',
  },
  {
    id: 'pr-template', path: '.github/PULL_REQUEST_TEMPLATE.md',
    body: '## 变更说明\n\n- 关联 Issue：\n- 原因与影响范围：\n\n## 验证记录\n\n- 实际执行的命令及环境：\n- 结果或未执行的原因：\n- 需要审阅者关注的风险：',
  },
] as const;

type RepoFacts = ReturnType<typeof import('../../server/audit/remediation-agent').extractRepoFactsFromSnapshot>;

function draftFacts(facts: RepoFacts): string {
  const lines = ['## 本地环境与脚本', '', '> 此草稿仅依据静态快照生成，未执行安装或检查。请审阅配置后再使用。', ''];
  if (facts.packageManager !== 'unknown') lines.push(`- 识别到的包管理环境：\`${facts.packageManager}\``);
  if (facts.installCmd) lines.push(`- 对应的依赖安装命令：\`${facts.installCmd}\``);
  else lines.push('- 未能确定安装方式，请维护者补充。');
  const names = facts.scriptNames.filter(name => /^[a-z\d][\w:.-]*$/i.test(name));
  if (names.length && ['npm', 'pnpm', 'yarn'].includes(facts.packageManager)) {
    lines.push('', '根目录 `package.json` 中可安全列出的脚本入口：', '',
      ...names.map(name => `- \`${facts.packageManager} run ${name}\``));
  } else {
    lines.push('- 没有可安全列出的已声明脚本；请记录实际验证方法。');
  }
  return lines.join('\n');
}

function ensureDraftDirectory(directory: string): void {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isDirectory() || relative(directory, realpathSync(directory)) !== '') {
      throw new Error('草稿目录及其父路径必须是真实目录，不能是符号链接');
    }
    return;
  }
  const parent = dirname(directory);
  if (parent === directory) throw new Error('草稿目录不可用');
  ensureDraftDirectory(parent);
  mkdirSync(directory);
}

function writeDraft(directory: string, path: string, content: string, force: boolean): boolean {
  const target = assertSafeTargetWrite(directory, path);
  ensureDraftDirectory(dirname(target));
  let descriptor: number;
  try {
    descriptor = openSync(target, constants.O_WRONLY | constants.O_CREAT | noFollow | (force ? 0 : constants.O_EXCL), 0o644);
  } catch (error) {
    if (!force && (error as NodeJS.ErrnoException).code === 'EEXIST' && lstatSync(target).isFile()) return false;
    throw error;
  }
  try {
    const opened = fstatSync(descriptor);
    const named = lstatSync(assertSafeTargetWrite(directory, path));
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== named.dev || opened.ino !== named.ino || relative(target, realpathSync(target)) !== '') {
      throw new Error(`草稿目标不是目录内的独立普通文件：${path}`);
    }
    if (force) ftruncateSync(descriptor, 0);
    writeFileSync(descriptor, content, 'utf8');
  } finally { closeSync(descriptor); }
  return true;
}

function generateDrafts(directory: string, checks: CheckResult[], facts: RepoFacts, force: boolean): string[] {
  const pending = draftTemplates.filter(template => checks.some(check => check.id === template.id && check.status !== 'pass'));
  if (!pending.length) return [];
  ensureDraftDirectory(directory);
  const section = draftFacts(facts);
  const generatedFiles: string[] = [];
  for (const { id, path, body } of pending) {
    const uncertain = checks.some(check => check.id === id && check.status === 'unknown');
    const note = uncertain ? '> 目录快照不完整，不能确认原文件缺失；请先核对已有文档。\n\n' : '';
    if (writeDraft(directory, path, `${body}\n\n${note}${section}\n`, force)) generatedFiles.push(path);
  }
  return generatedFiles;
}

const switches = new Set(['json', 'plan', 'force', 'push']);
const options = new Set(['draft-out', 'format', 'summary-file', 'web-url', 'token']);

function validateArgs({ flags, positionals }: ParsedCliArgs) {
  for (const [name, value] of Object.entries(flags)) {
    if (switches.has(name)) {
      if (typeof value !== 'boolean') throw new Error(`选项 --${name} 不接受参数值`);
    } else if (options.has(name)) {
      if (typeof value !== 'string' || !value.trim()) throw new Error(`选项 --${name} 需要参数值`);
    } else throw new Error(`未知选项：--${name}，请查看 audit --help`);
  }
  const unknown = positionals.find(path => path.startsWith('-'));
  if (unknown) throw new Error(`未知选项：${unknown}，请查看 audit --help`);
  if (positionals.length > 1) throw new Error('audit 只接受一个仓库目录参数');
}

export const auditCommand: CliCommandModule = {
  name: 'audit',
  summary: '执行八项本地静态治理检查，可规划整改、起草文档或同步体检；不执行仓库代码。',
  usage: [
    'repocare audit [仓库目录] [--plan] [--draft-out <目录> [--force]] [--json | --format <table|json|markdown|sarif|github>] [--summary-file <路径>]',
    'repocare audit [仓库目录] --push [--plan] [--web-url <地址>] [--token <令牌>]',
  ],
  async run(args, ctx) {
    const { flags } = args;
    let json = flags.json === true || flags.format === 'json';
    try {
      validateArgs(args);
      const format = resolveOutputFormat(flags);
      json = format === 'json';
      const { snapshot, checks } = runLocalAudit(resolve(ctx.cwd, args.positionals[0] ?? '.'));
      const { repository, warnings, treeTruncated } = snapshot;
      const draftOut = flags['draft-out'];
      let plan: AuditAgentActionPlan | undefined;
      let generatedFiles: string[] | undefined;
      if (flags.plan || typeof draftOut === 'string') {
        const { buildAuditAgentActionPlan, extractRepoFactsFromSnapshot } = await import('../../server/audit/remediation-agent');
        if (flags.plan) {
          const report: AuditReport = {
            runId: `local-${randomUUID()}`, generatedAt: new Date().toISOString(), repository, checks, warnings,
            agentStatus: 'disabled', scope: '本地工作目录的八项静态检查；未执行仓库脚本。',
          };
          plan = await buildAuditAgentActionPlan({ report, snapshot });
        }
        if (typeof draftOut === 'string') {
          generatedFiles = generateDrafts(resolve(ctx.cwd, draftOut), checks, extractRepoFactsFromSnapshot(snapshot), flags.force === true);
        }
      }
      const output = { repoName: repository.name, checks, treeTruncated, warnings, plan, generatedFiles };
      const summaryPath = flags['summary-file'];
      if (typeof summaryPath === 'string' || ctx.env.GITHUB_STEP_SUMMARY) {
        await writeSummaryFileIfRequested(formatAuditOutput(output, 'markdown'),
          typeof summaryPath === 'string' ? resolve(ctx.cwd, summaryPath) : undefined, ctx.env);
      }
      if (flags.push) {
        const { webUrl, token } = resolveWebEndpoint(flags, ctx.env);
        const body = {
          action: 'sync-audit', repoUrl: repository.url || undefined, repoName: repository.name, branch: repository.branch || undefined,
          commitSha: repository.sha || undefined, checks, warnings, treeTruncated, plan,
        } satisfies CliSyncAuditInput;
        const response = await cliApiRequest<{ run: { id: string } }>('/api/cli', { method: 'POST', webUrl, token, requireToken: true, body }, ctx);
        if (typeof response?.run?.id !== 'string' || !response.run.id.trim()) throw new Error('工作台同步响应缺少报告编号');
        ctx.stderr(`体检报告已同步：${webUrl}/audit?run=${encodeURIComponent(response.run.id)}&tab=report`);
      }
      const rendered = formatAuditOutput(output, format);
      ctx.stdout(json && generatedFiles?.length === 0 ? JSON.stringify({ ...JSON.parse(rendered), generatedFiles }) : rendered);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法读取输入';
      if (json) ctx.stdout(JSON.stringify({ ok: false, error: message }));
      else ctx.stderr(`体检失败：${message}`);
      return 1;
    }
  },
};
