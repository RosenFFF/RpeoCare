import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import {
  closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, realpathSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { createTwoFilesPatch } from 'diff';
import type { AgentArtifact } from '../../contracts/agent';
import {
  BRIDGE_MAX_FILES, LOCAL_BRIDGE_MAX_BYTES,
  type CliBridgeOverview, type CliBridgePromoteInput, type CliBridgePromoteResponse, type CliCommandContext,
  type CliCommandModule, type CliImportLocalRepoInput, type CliPushDraftInput, type ParsedCliArgs,
} from '../../contracts/cli-bridge';
import type { Draft, Project } from '../../contracts/workbench';
import type { WorkspaceBridgeTask } from '../../contracts/zones';
import { openRepository, probeLocalGitDirectory, readLocalFileForBridge, workingStatus } from '../../server/local/git-tree';
import {
  assertSafeRelativeRepoPath, assertSafeTargetWrite, clearCliAuth, cliApiRequest, detectLocalGitMeta,
  readCliConfig, resolveCliConfigPath, resolveOutputFormat, resolveWebEndpoint, writeCliConfig,
} from '../context';
import { formatCliTable } from '../formatters';
import { openCommand } from '../tui/module-launcher';
import { auditCommand, runLocalAudit } from './audit';
import { collectStudioFiles } from './scan';
import { verifyCommand } from './verify';

const api = '/api/cli';
const fileLimit = LOCAL_BRIDGE_MAX_BYTES;
const switches = new Set(['json', 'apply', 'force']);

function checkArgs(args: ParsedCliArgs, ctx: CliCommandContext, extra: string[] = [], min = 0, max = min) {
  const allowed = new Set(['json', 'format', 'web-url', 'token', ...extra]);
  for (const [key, value] of Object.entries(args.flags)) {
    if (!allowed.has(key)) throw new Error(`未知选项 --${key}，请查看 --help。`);
    if (switches.has(key) ? typeof value !== 'boolean' : typeof value !== 'string' || !value.trim()) {
      throw new Error(`选项 --${key} 的参数无效，请查看 --help。`);
    }
  }
  if (args.positionals.length < min || args.positionals.length > max || args.positionals.some(value => !value.trim())) {
    throw new Error(`位置参数不正确，请查看 repocare ${args.command} --help。`);
  }
  const format = resolveOutputFormat(args.flags, readCliConfig(ctx.env).defaultFormat);
  if (args.flags.format && format !== 'json' && format !== 'table') throw new Error('桥接命令只支持 table 和 json 输出。');
  return format === 'json';
}

function valueOf(args: ParsedCliArgs, key: string) {
  const value = args.flags[key];
  return typeof value === 'string' ? value : undefined;
}

function connection(args: ParsedCliArgs, ctx: CliCommandContext) {
  const { webUrl, token } = resolveWebEndpoint(args.flags, ctx.env);
  return { webUrl, token, requireToken: true };
}

function output(ctx: CliCommandContext, json: boolean, data: unknown, display: () => string) {
  if (json) ctx.stdout(JSON.stringify(data));
  else {
    const text = display();
    ctx.stdout(process.stdout.isTTY ? stripVTControlCharacters(text) : text);
  }
  return 0;
}

function projectLabel(project: Project | null) {
  return project ? `${project.fullName} · ${project.repoUrl}` : '尚未绑定';
}

async function identity(args: ParsedCliArgs, ctx: CliCommandContext, login: boolean) {
  const json = checkArgs(args, ctx);
  const { webUrl, token: resolvedToken } = connection(args, ctx);
  const token = login ? valueOf(args, 'token')?.trim() : resolvedToken;
  if (login && (!token || !/^rc_cli_\S+$/.test(token))) throw new Error('请使用 --token 提供工作台签发的 rc_cli_ 令牌。');
  const overview = await cliApiRequest<CliBridgeOverview>('/api/cli', { webUrl, token, requireToken: true }, ctx);
  if (!overview.authenticated || overview.authMode !== 'cli-token') throw new Error('工作台没有确认 CLI 令牌身份。');
  if (login) writeCliConfig({ webUrl, token }, ctx.env);
  const record = overview.activeToken;
  const activeToken = record && { id: record.id, label: record.label, tokenPrefix: record.tokenPrefix, scopes: record.scopes };
  const configPath = login ? resolveCliConfigPath(ctx.env) : undefined;
  return output(ctx, json, { ok: true, webUrl, activeToken, project: overview.project, configPath }, () =>
    [login ? '已登录 RepoCare 工作台。' : '当前 CLI 令牌身份', formatCliTable(['项目', '值'], [
      ['Web 工作台', webUrl], ['令牌名称', activeToken?.label ?? '未提供'], ['令牌前缀', activeToken?.tokenPrefix ?? '未提供'],
      ['权限范围', activeToken?.scopes.join(', ') || '未提供'], ['连接仓库', projectLabel(overview.project)],
    ])].join('\n'));
}

export const loginCommand: CliCommandModule = {
  name: 'login', summary: '在线验证 CLI 令牌，再保存工作台连接。',
  usage: ['repocare login --token <rc_cli_...> [--web-url <http://127.0.0.1:3000>] [--json]'],
  run: (args, ctx) => identity(args, ctx, true),
};

export const logoutCommand: CliCommandModule = {
  name: 'logout', summary: '清除本地保存的令牌，不吊销工作台令牌。', usage: ['repocare logout [--json]'],
  run(args, ctx) {
    const json = checkArgs(args, ctx);
    const configPath = clearCliAuth(ctx.env);
    const message = '已退出，本地保存的 CLI 令牌已清除。';
    return output(ctx, json, { ok: true, configPath, message }, () => message);
  },
};

export const whoamiCommand: CliCommandModule = {
  name: 'whoami', summary: '查看当前 CLI 令牌、权限范围及关联项目。',
  usage: ['repocare whoami [--web-url <url>] [--token <token>] [--json]'],
  run: (args, ctx) => identity(args, ctx, false),
};

function compare(local?: string, web?: string) {
  return !local || !web ? '未知' : local === web ? '一致' : '不同';
}

function repoKey(url?: string) {
  return url?.replace(/^(?:https?|ssh|git):\/\/(?:git@)?/i, '').replace(/\/+$/, '').replace(/\.git$/i, '');
}

type WorkspaceConnections = Pick<CliBridgeOverview, 'localProject' | 'remoteProject' | 'activeBridge' | 'gitee'>;

function issueLabel(task: WorkspaceBridgeTask) {
  const number = task.externalIssueIdent || task.issueNumber;
  return [number && `#${number}`, task.issueTitle].filter(Boolean).join(' ') || task.id;
}

function connectionTable({ localProject, remoteProject, activeBridge, gitee }: WorkspaceConnections) {
  const rows: string[][] = [];
  if (localProject !== undefined) rows.push(['本地工作树', localProject
    ? [localProject.fullName, localProject.rootPath, localProject.branch].filter(Boolean).join(' · ') : '尚未绑定']);
  if (remoteProject !== undefined) rows.push(['远端仓库', remoteProject
    ? [remoteProject.fullName, remoteProject.repoUrl, remoteProject.branch].filter(Boolean).join(' · ') : '尚未绑定']);
  if (activeBridge !== undefined) rows.push(['桥接任务', activeBridge
    ? [activeBridge.direction === 'remote-to-local' ? '远端 → 本地' : '本地 → 远端', activeBridge.remoteFullName,
      issueLabel(activeBridge), activeBridge.status === 'active' ? '待处理' : '已转入草稿'].filter(Boolean).join(' · ') : '暂无任务']);
  if (gitee !== undefined) rows.push(['Gitee 账户', gitee ? `${gitee.login} · ${gitee.canWrite ? '可写' : '只读'}` : '尚未连接']);
  return formatCliTable(['双域连接', '状态'], rows);
}

export const statusCommand: CliCommandModule = {
  name: 'status', summary: '对照本地 Git 和工作台项目，查看双域连接、草稿、体检及最近五条同步事件。',
  usage: ['repocare status [--web-url <url>] [--token <token>] [--json]'],
  async run(args, ctx) {
    const json = checkArgs(args, ctx), auth = connection(args, ctx);
    const { project, draftSummary, latestAuditRun, events, localProject, remoteProject, activeBridge, gitee } =
      await cliApiRequest<CliBridgeOverview>(api, auth, ctx);
    const connections = { localProject, remoteProject, activeBridge, gitee: gitee && {
      login: gitee.login, name: gitee.name, avatarUrl: gitee.avatarUrl, canWrite: gitee.canWrite, updatedAt: gitee.updatedAt,
    } };
    const local = detectLocalGitMeta(ctx.cwd);
    const webRepo = project?.connectedRepoUrl || project?.repoUrl;
    const comparison = {
      repository: compare(repoKey(local.repoUrl), repoKey(webRepo)), branch: compare(local.branch, project?.branch),
      head: compare(local.commitSha, project?.sourceSha),
    };
    const recent = [...events].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)).slice(0, 5);
    return output(ctx, json, { webUrl: auth.webUrl, local, project, comparison, draftSummary, latestAuditRun: latestAuditRun ?? null, events: recent, ...connections }, () => [
      `Web 工作台：${auth.webUrl} · ${projectLabel(project)}`,
      formatCliTable(['对照项', '本地 Git', 'Web 工作台', '对照'], [
        ['仓库', local.repoUrl || local.rootDir, webRepo || '未绑定', comparison.repository],
        ['分支', local.branch || '未知', project?.branch || '未知', comparison.branch],
        ['HEAD', local.commitSha || '未知', project?.sourceSha || '未知', comparison.head],
      ]),
      Object.values(connections).some(value => value !== undefined)
        ? connectionTable(connections) : '此版本的工作台未提供双域连接状态。',
      formatCliTable(['活跃草稿总数', 'CLI 同步草稿数', '最新体检状态'], [[String(draftSummary.totalActive),
        String(draftSummary.cliSyncedCount), latestAuditRun ? `${latestAuditRun.status} · ${latestAuditRun.id}` : '暂无体检']]),
      '最近同步事件（最多 5 条）', recent.length ? formatCliTable(['时间', '类型', '仓库', '事件', '摘要'],
        recent.map(event => [event.createdAt, event.kind, event.repoUrl, event.title, event.summary])) : '暂无同步事件。',
    ].join('\n'));
  },
};

async function bindProject(args: ParsedCliArgs, ctx: CliCommandContext) {
  const json = checkArgs(args, ctx, ['repo-url', 'branch'], 0, 1);
  const directory = resolve(ctx.cwd, args.positionals[0] ?? '.');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error('项目路径必须是真实目录。');
  const local = detectLocalGitMeta(directory);
  const repoUrl = valueOf(args, 'repo-url') ?? local.repoUrl ?? `local://${encodeURIComponent(local.repoName)}`;
  if (!URL.canParse(repoUrl)) throw new Error('仓库地址无效，请用 --repo-url 指定仓库 URL。');
  const url = new URL(repoUrl);
  if (url.password || (url.username && url.protocol !== 'ssh:') || url.search || url.hash) throw new Error('仓库地址不能包含凭证、查询参数或片段。');
  const fullName = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '') || local.repoName;
  const body = { action: 'bind-project', repoUrl, fullName, branch: valueOf(args, 'branch') ?? local.branch, sourceKind: 'local' };
  const result = await cliApiRequest<{ project: Project }>(api, { ...connection(args, ctx), method: 'POST', body }, ctx);
  return output(ctx, json, result, () => `已绑定工作台项目：${projectLabel(result.project)} · 分支：${result.project.branch ?? '未指定'}`);
}

async function getUploadPathFilter() {
  // 只在上传时加载服务端的同一条路径规则，凭据文件在本机即被排除。
  const { repositoryPath } = await import('../../server/agent/repository');
  return (path: string) => {
    try { return repositoryPath(path) === path && assertSafeRelativeRepoPath(path) === path; } catch { return false; }
  };
}

async function syncLocal(args: ParsedCliArgs, ctx: CliCommandContext) {
  const json = checkArgs(args, ctx, [], 0, 1);
  const auth = connection(args, ctx);
  const { root, snapshot, checks } = runLocalAudit(resolve(ctx.cwd, args.positionals[0] ?? '.'));
  const { repository, warnings, treeTruncated } = snapshot;
  const canUpload = await getUploadPathFilter();
  const files = collectStudioFiles(root, root).filter(file => file.size <= 80 * 1024 && canUpload(file.path))
    .slice(0, 48).map(({ path, content }) => ({ path, content }));
  const body = {
    action: 'import-local-repo', repoName: repository.name, repoUrl: repository.url || undefined,
    localRootPath: root, branch: repository.branch || undefined, commitSha: repository.sha || undefined,
    checks, warnings, treeTruncated, files,
  } satisfies CliImportLocalRepoInput;
  const result = await cliApiRequest<{ importedFiles: number; auditRunId: string }>(api, { ...auth, method: 'POST', body }, ctx);
  return output(ctx, json, result, () =>
    `已同步到 Web 本地开发分区：${repository.name} · ${result.importedFiles} 个文件 · 体检 ${result.auditRunId}`);
}

export const syncCommand: CliCommandModule = {
  name: 'sync', summary: '绑定项目，将本地源码快照、治理体检或双版验证回执同步到工作台。',
  usage: ['repocare sync project [dir] [--repo-url <url>] [--branch <branch>] [--json]',
    'repocare sync local [dir] [--json]（上传最多 48 个不超过 80 KiB 的源码文件及本地体检结果）',
    'repocare sync audit [dir] [--plan] [--json]', 'repocare sync receipt <receipt.json> [--create-draft] [--include-tests] [--json]'],
  run(args, ctx) {
    if (args.subcommand === 'project') return bindProject(args, ctx);
    if (args.subcommand === 'local') return syncLocal(args, ctx);
    if (args.subcommand === 'audit' || args.subcommand === 'receipt') {
      if (args.subcommand === 'receipt' && (args.positionals.length !== 1 || !args.positionals[0].trim())) {
        throw new Error('请指定一份本地双版验证回执：repocare sync receipt <receipt.json>。');
      }
      const command = args.subcommand === 'audit' ? auditCommand : verifyCommand;
      return command.run({ ...args, command: command.name, subcommand: undefined, flags: { ...args.flags, push: true } }, ctx);
    }
    throw new Error('请选择同步操作：repocare sync project、local、audit 或 receipt。');
  },
};

interface PendingWrite { root: string; path: string; content: string; before?: string }

function exportFile(cwd: string, file: string, content: string): PendingWrite {
  const target = resolve(cwd, file), fromCwd = relative(cwd, target);
  const outside = isAbsolute(fromCwd) || fromCwd === '..' || fromCwd.startsWith(`..${sep}`);
  const root = outside ? parse(target).root : cwd;
  return { root, path: relative(root, target), content };
}

function inspectWrite(write: PendingWrite, force: boolean) {
  if (typeof write.content !== 'string' || typeof write.path !== 'string') throw new Error('工作台产物缺少文件路径或正文。');
  const target = assertSafeTargetWrite(write.root, write.path);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (!existing) return { target, existing, skip: false };
  if (!existing.isFile() || existing.nlink > 1) throw new Error(`拒绝覆盖链接或非普通文件：${write.path}`);
  const sameSize = (text?: string) => text !== undefined && Buffer.byteLength(text) === existing.size;
  const current = sameSize(write.content) || sameSize(write.before) ? readFileSync(target) : undefined;
  const skip = current?.equals(Buffer.from(write.content)) === true;
  if (!skip && !force && !(write.before !== undefined && current?.equals(Buffer.from(write.before)))) {
    throw new Error(`本地文件已存在且与基线不符，拒绝覆盖：${write.path}`);
  }
  return { target, existing, skip };
}

function writeFiles(writes: PendingWrite[], force = false) {
  const plans = writes.map(write => ({ write, ...inspectWrite(write, force) }));
  const keys = plans.map(({ target }) => process.platform === 'win32' ? target.toLowerCase() : target);
  if (keys.some((key, index) => keys.some((other, otherIndex) => index !== otherIndex && (other === key || other.startsWith(key + sep))))) {
    throw new Error('写入目标重复，或一个目标是另一目标的父目录；未写入文件。');
  }
  for (const { write, target, existing, skip } of plans) {
    if (skip) continue;
    mkdirSync(dirname(target), { recursive: true });
    if (assertSafeTargetWrite(write.root, write.path) !== target) throw new Error('写入目标已变化，请重新拉取。');
    const flags = constants.O_WRONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    const descriptor = openSync(target, flags | (existing ? 0 : constants.O_CREAT | constants.O_EXCL));
    try {
      const opened = fstatSync(descriptor);
      if (!opened.isFile() || opened.nlink > 1 || (existing && (opened.ino !== existing.ino || opened.dev !== existing.dev || opened.ctimeMs !== existing.ctimeMs))) {
        throw new Error(`文件自检查后发生变化，拒绝写入：${write.path}`);
      }
      ftruncateSync(descriptor, 0);
      writeFileSync(descriptor, write.content, 'utf8');
    } finally { closeSync(descriptor); }
  }
  return plans.map(plan => plan.target);
}

function readDraftSource(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || relative(file, realpathSync(file))) throw new Error('草稿来源必须是普通文件，不能经过符号链接。');
  if (stat.size > fileLimit) throw new Error('草稿文件不能超过 120KB。');
  const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('草稿来源已变化。');
    const buffer = Buffer.alloc(fileLimit + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > fileLimit) throw new Error('草稿文件不能超过 120KB。');
    const data = buffer.subarray(0, length);
    if (data.includes(0) || !isUtf8(data)) throw new Error('只支持推送 UTF-8 文本草稿。');
    return data.toString('utf8');
  } finally { closeSync(descriptor); }
}

function gitBaseline(ctx: CliCommandContext, root: string, sha: string, path: string) {
  const result = spawnSync('git', ['cat-file', 'blob', `${sha}:${path}`], {
    cwd: root, env: { ...ctx.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: fileLimit, timeout: 3000, windowsHide: true,
  });
  const data = result.stdout;
  if (result.status === 0 && data && data.length <= fileLimit && !data.includes(0) && isUtf8(data)) return data.toString('utf8');
}

function draftTable(drafts: Draft[]) {
  return formatCliTable(['ID', '类型', '路径 / 标题', '版本', '状态', '来源'], drafts.map(draft => [
    draft.id, draft.kind, draft.path || draft.title, String(draft.revision), draft.status, draft.source?.type ?? '未记录',
  ]));
}

async function listDrafts(args: ParsedCliArgs, ctx: CliCommandContext) {
  const json = checkArgs(args, ctx);
  const result = await cliApiRequest<{ project: Project | null; drafts: Draft[] }>(`${api}?resource=drafts`, connection(args, ctx), ctx);
  return output(ctx, json, result, () => result.drafts.length ? draftTable(result.drafts) : '当前项目暂无草稿。');
}

async function pullDraft(args: ParsedCliArgs, ctx: CliCommandContext) {
  const json = checkArgs(args, ctx, ['apply', 'out', 'force'], 1);
  const { draft } = await cliApiRequest<{ draft: Draft }>(`${api}?resource=draft&id=${encodeURIComponent(args.positionals[0])}`, connection(args, ctx), ctx);
  const before = draft.before || '', label = draft.path || `${draft.kind}-${draft.id}.md`;
  const diff = createTwoFilesPatch(`a/${label}`, `b/${label}`, before, draft.content);
  const apply = args.flags.apply === true, out = valueOf(args, 'out');
  const writes: PendingWrite[] = [];
  if (apply) {
    if (draft.kind !== 'file' || !draft.path) throw new Error('只有带仓库相对路径的文件草稿才能 --apply；其他草稿可用 --out 导出。');
    writes.push({ root: ctx.cwd, path: draft.path, content: draft.content, before });
  }
  if (out) writes.push(exportFile(ctx.cwd, out, draft.content));
  const written = writeFiles(writes, args.flags.force === true);
  const outputPath = out ? written.at(-1) : undefined;
  return output(ctx, json, { draft, diff, applied: apply, outputPath }, () => [draftTable([draft]),
    ...(apply ? [`已应用到工作区（未运行验证）：${written[0]}`] : []), ...(out ? [`草稿正文已导出：${outputPath}`] : []),
    ...(writes.length ? [] : [diff]),
  ].join('\n'));
}

async function pushDraft(args: ParsedCliArgs, ctx: CliCommandContext) {
  const json = checkArgs(args, ctx, ['path', 'title'], 1);
  const local = detectLocalGitMeta(ctx.cwd), file = resolve(ctx.cwd, args.positionals[0]);
  const path = assertSafeRelativeRepoPath(valueOf(args, 'path') ?? relative(local.rootDir, file));
  const content = readDraftSource(file);
  const body = {
    action: 'push-draft', path, title: valueOf(args, 'title') ?? `本地文件：${path}`, content,
    before: local.commitSha ? gitBaseline(ctx, local.rootDir, local.commitSha, path) : undefined,
    baseSha: /^[a-f\d]{40}$/i.test(local.commitSha ?? '') ? local.commitSha : undefined, branch: local.branch,
  } satisfies CliPushDraftInput;
  const result = await cliApiRequest<{ draft: Draft }>(api, { ...connection(args, ctx), method: 'POST', body }, ctx);
  return output(ctx, json, result, () => `已推送待审阅草稿，未发布到远端仓库。\n${draftTable([result.draft])}`);
}

export const draftsCommand: CliCommandModule = {
  name: 'drafts', summary: '列出、预览或推送草稿；只有 --apply 会应用到仓库目标。',
  usage: ['repocare drafts list [--json]', 'repocare drafts pull <draftId> [--apply] [--out <file>] [--force] [--json]',
    'repocare drafts push <localFile> [--path <repoRelPath>] [--title <title>] [--json]',
    '--out 导出草稿正文；覆盖不同于基线的内容需显式指定 --force。'],
  run(args, ctx) {
    switch (args.subcommand) {
      case 'list': return listDrafts(args, ctx);
      case 'pull': return pullDraft(args, ctx);
      case 'push': return pushDraft(args, ctx);
      default: throw new Error('请选择草稿操作：repocare drafts list、pull 或 push。');
    }
  },
};

export const pullTaskCommand: CliCommandModule = {
  name: 'pull-task', summary: '预览或导出调查任务候选补丁，按需应用到工作区，不运行验证。',
  usage: ['repocare pull-task <taskId> [--patch-id <id>] [--apply] [--out <patchFile>] [--json]'],
  async run(args, ctx) {
    const json = checkArgs(args, ctx, ['patch-id', 'apply', 'out'], 1);
    const taskId = args.positionals[0], patchId = valueOf(args, 'patch-id');
    const { patches } = await cliApiRequest<{ patches: AgentArtifact[] }>(`${api}?resource=task&id=${encodeURIComponent(taskId)}`, connection(args, ctx), ctx);
    const candidates = patches.filter(artifact => artifact.kind === 'patch');
    const patch = patchId ? candidates.find(item => item.id === patchId) : candidates.filter(item => !item.superseded).sort((left, right) =>
      Date.parse(right.createdAt) - Date.parse(left.createdAt) || (right.revision ?? 0) - (left.revision ?? 0))[0];
    if (!patch) throw new Error(patchId ? '该任务中没有指定的补丁。' : '该任务暂无未废弃的候选补丁。');
    const files = patch.files ?? [], apply = args.flags.apply === true, out = valueOf(args, 'out');
    if (apply && !files.length) throw new Error('补丁缺少结构化文件内容，不能安全应用；请先导出差异审阅。');
    const diff = files.length ? files.map(file => {
      if (typeof file.path !== 'string' || typeof file.before !== 'string' || typeof file.after !== 'string') throw new Error('补丁缺少文件路径、基线或候选正文。');
      return createTwoFilesPatch(file.created ? '/dev/null' : `a/${file.path}`, `b/${file.path}`, file.before, file.after);
    }).join('\n') : patch.diff;
    if (!diff) throw new Error('候选补丁没有可导出的差异。');
    const writes: PendingWrite[] = apply ? files.map(file => ({ root: ctx.cwd, path: file.path, before: file.before, content: file.after })) : [];
    if (out) writes.push(exportFile(ctx.cwd, out, diff));
    const written = writeFiles(writes);
    const appliedPaths = apply ? files.map(file => file.path) : [], outputPath = out ? written.at(-1) : undefined;
    return output(ctx, json, { taskId, patchId: patch.id, title: patch.title, diff, applied: apply, appliedPaths, outputPath }, () =>
      writes.length ? [...(apply ? [`已应用候选补丁（未运行验证）：${appliedPaths.join('、')}`] : []), ...(out ? [`差异已导出：${outputPath}`] : [])].join('\n') : diff);
  },
};

function currentWorkspace(cwd: string) {
  for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
    const marker = lstatSync(resolve(dir, '.git'), { throwIfNoEntry: false });
    if (marker?.isFile() || marker?.isDirectory()) return probeLocalGitDirectory(dir);
    if (dirname(dir) === dir) throw new Error('请在本机 Git 工作树中执行此命令。');
  }
}

function checkoutGit(root: string, args: string[], allowMissing = false) {
  // 固定工作树和执行目录，避免环境变量重定向 Git 或仓库内同名程序被选中。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_/i.test(key) || /^GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)$/i.test(key)));
  const result = spawnSync('git', ['-C', root, '-c', 'core.fsmonitor=false',
    '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args], {
    cwd: dirname(process.execPath), encoding: 'utf8', windowsHide: true, timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, NODE_ENV: process.env.NODE_ENV, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '', NoDefaultCurrentDirectoryInExePath: '1' },
  });
  if (result.error || (result.status !== 0 && !(allowMissing && result.status === 1))) {
    throw new Error(`Git 操作失败：${stripVTControlCharacters(result.stderr?.trim() || result.error?.message || '请检查当前工作树。')}`);
  }
  return result;
}

function checkoutIssueBranch(root: string, branch: string) {
  if (!branch || branch.startsWith('-') || /[\p{Cc}]/u.test(branch) ||
      checkoutGit(root, ['check-ref-format', '--branch', branch]).stdout.trimEnd() !== branch) {
    throw new Error('桥接任务的推荐分支名无效。');
  }
  const exists = checkoutGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], true).status === 0;
  // 工作树切换可能运行属性指定的外部过滤器；只读取配置键名，并为本次调用禁用这些驱动。
  const keys = checkoutGit(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], true)
    .stdout.split('\0').filter(Boolean);
  if (keys.some(key => /[=\r\n]/.test(key))) throw new Error('无法安全解析 Git 文件过滤器配置。');
  const filters = [...new Set(keys)].flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
  checkoutGit(root, [...filters, 'checkout', '--no-guess', '--no-recurse-submodules', '--no-overwrite-ignore',
    ...(exists ? [] : ['-b']), branch, '--']);
}

async function bridgeIssue(args: ParsedCliArgs, ctx: CliCommandContext) {
  const checkout = args.subcommand === 'checkout';
  const json = checkArgs(args, ctx, checkout ? ['apply'] : []);
  const state = await cliApiRequest<WorkspaceConnections>(`${api}?resource=bridge`, connection(args, ctx), ctx);
  const task = state.activeBridge;
  if (task?.status !== 'active' || task.direction !== 'remote-to-local') {
    const message = '当前没有挂起的远端 Issue 任务。';
    return output(ctx, json, { ...state, ...(checkout && { applied: false }), message }, () =>
      checkout ? message : [connectionTable(state), message].join('\n'));
  }

  const branch = task.suggestedBranch;
  // 只有可直接粘贴的分支名才组成终端命令，其余分支通过带参数校验的 CLI 入口切换。
  const checkoutCommand = /^[\p{L}\p{N}_][\p{L}\p{N}._/+-]*$/u.test(branch)
    ? `git checkout -b ${branch}` : 'repocare bridge checkout --apply';
  const applied = checkout && args.flags.apply === true;
  if (applied) checkoutIssueBranch(currentWorkspace(ctx.cwd).rootPath, branch);
  return output(ctx, json, { ...state, checkoutCommand, ...(checkout && { applied }) }, () => [
    ...(checkout ? [] : [connectionTable(state)]),
    `${task.remoteFullName} · Issue ${issueLabel(task)}`, task.summaryZh,
    applied ? `当前本地分支：${branch}` : `推荐分支：${checkoutCommand}`,
  ].filter(Boolean).join('\n'));
}

async function bridgePush(args: ParsedCliArgs, ctx: CliCommandContext) {
  const json = checkArgs(args, ctx, ['target-repo', 'target-branch', 'prefix'], 0, BRIDGE_MAX_FILES);
  const auth = connection(args, ctx);
  const workspace = currentWorkspace(ctx.cwd);
  const canUpload = await getUploadPathFilter();
  const explicit = args.positionals.length > 0;
  const files: CliBridgePromoteInput['files'] = [];
  const skipped: string[] = [];

  if (explicit) {
    const paths = args.positionals.map(input => {
      const path = relative(workspace.rootPath, resolve(ctx.cwd, input)).split(sep).join('/');
      if (!canUpload(path)) throw new Error(`无法上传该路径，请选择仓库内允许同步的文件：${input}`);
      return path;
    });
    if (new Set(paths).size !== paths.length) throw new Error('桥接文件路径重复。');
    for (const path of paths) {
      const { beforeContent, afterContent, security } = readLocalFileForBridge(workspace.rootPath, path);
      if (Buffer.byteLength(beforeContent) > fileLimit || Buffer.byteLength(afterContent) > fileLimit) {
        throw new Error(`变更前后的文件均须不超过 120 KiB：${path}`);
      }
      files.push({ path, beforeContent, afterContent, securityScore: security.score, securityPassed: security.passed });
    }
  } else {
    // 单遍轻量查询 Git 工作树状态，仅对前 BRIDGE_MAX_FILES 个可推送文件执行一次基线读取与本地静态检查，避免双倍全仓 AST 扫描。
    const repo = openRepository(workspace.rootPath);
    const { changes } = workingStatus(repo);
    let overflowCount = 0;
    for (const change of changes) {
      if (change.skipReason) {
        skipped.push(`${change.path}（${change.skipReason}）`);
        continue;
      }
      if (change.kind === 'deleted') {
        skipped.push(`${change.path}（已删除文件暂不支持文件草稿桥接）`);
        continue;
      }
      if (change.kind === 'renamed') {
        skipped.push(`${change.previousPath ? `${change.previousPath} -> ` : ''}${change.path}（重命名文件暂不支持单文件草稿移动）`);
        continue;
      }
      if (!canUpload(change.path)) {
        skipped.push(`${change.path}（敏感凭据或受保护路径已排除）`);
        continue;
      }
      if (files.length >= BRIDGE_MAX_FILES) {
        overflowCount++;
        continue;
      }
      try {
        const { beforeContent, afterContent, security } = readLocalFileForBridge(workspace.rootPath, change.path);
        if (Buffer.byteLength(beforeContent) > fileLimit || Buffer.byteLength(afterContent) > fileLimit) {
          skipped.push(`${change.path}（变更前后大小超过 120 KiB）`);
          continue;
        }
        files.push({
          path: change.path,
          beforeContent,
          afterContent,
          securityScore: security.score,
          securityPassed: security.passed,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : '无法作为 UTF-8 文本读取';
        skipped.push(`${change.path}（${reason}）`);
      }
    }
    if (overflowCount > 0) {
      skipped.push(`其余 ${overflowCount} 个变更文件超出单次桥接上限（最多 ${BRIDGE_MAX_FILES} 个），可分批指定路径推送`);
    }
  }

  if (!files.length) {
    const baseMessage = '当前工作树没有可推送的新增或修改的 UTF-8 文本文件。';
    const skipSummary = skipped.length
      ? ['已跳过的变更项：', ...skipped.map(item => `  - ${item}`)].join('\n')
      : '';
    const fullMessage = skipSummary ? `${baseMessage}\n${skipSummary}` : baseMessage;
    if (json && skipSummary) ctx.stderr(skipSummary);
    return output(ctx, json, { draftIds: [], files: [], skipped, message: baseMessage }, () => fullMessage);
  }
  const latest = probeLocalGitDirectory(workspace.rootPath);
  if (latest.branch !== workspace.branch || latest.headSha !== workspace.headSha) {
    throw new Error('读取文件期间本地分支或 HEAD 已变化，请重试。');
  }
  const body = {
    action: 'bridge-promote', repoName: workspace.repoName, localBranch: workspace.branch, localHeadSha: workspace.headSha,
    targetRepoUrl: valueOf(args, 'target-repo'), targetBranch: valueOf(args, 'target-branch'), titlePrefix: valueOf(args, 'prefix'), files,
  } satisfies CliBridgePromoteInput;
  const result = await cliApiRequest<CliBridgePromoteResponse>(api, { ...auth, method: 'POST', body }, ctx);
  const sent = files.map(({ path, securityScore, securityPassed }) => ({ path, securityScore, securityPassed }));
  if (json && skipped.length) {
    ctx.stderr(['部分工作树变更未纳入本次草稿推送：', ...skipped.map(item => `  - ${item}`)].join('\n'));
  }
  return output(ctx, json, { ...result, files: sent, ...(skipped.length ? { skipped } : {}) }, () => [
    `已为 ${result.targetRepoUrl} 创建 ${result.draftIds.length} 份待审草稿。`,
    formatCliTable(['文件', '本地静态评分', '静态检查'], sent.map(file =>
      [file.path, String(file.securityScore), file.securityPassed ? '通过' : '需审阅'])),
    ...(skipped.length ? ['已跳过文件提醒：', ...skipped.map(item => `  - ${item}`)] : []),
    ...result.warnings,
  ].join('\n'));
}

export const dualBridgeCommand: CliCommandModule = {
  name: 'bridge', summary: '查看双域配对，接取远端 Issue，将本机改动送入 GitHub 或 Gitee 待审草稿箱。',
  usage: ['repocare bridge status [--json]', 'repocare bridge checkout [--apply] [--json]',
    'repocare bridge push [file1 file2 ...] [--target-repo <url>] [--target-branch <branch>] [--prefix <titlePrefix>] [--json]',
    `checkout 默认预览推荐分支；push 省略路径时自动选择最多 ${BRIDGE_MAX_FILES} 个不超过 120 KiB 的变更文本文件。`],
  run(input, ctx) {
    // 兼容把桥接动词保留在首个位置参数中的旧版终端入口。
    const args = input.subcommand ? input : { ...input, subcommand: input.positionals[0], positionals: input.positionals.slice(1) };
    switch (args.subcommand) {
      case 'status':
      case 'checkout': return bridgeIssue(args, ctx);
      case 'push': return bridgePush(args, ctx);
      default: throw new Error('请选择桥接操作：repocare bridge status、checkout 或 push。');
    }
  },
};

export const bridgeCommands: CliCommandModule[] = [
  loginCommand, logoutCommand, whoamiCommand, statusCommand, openCommand, syncCommand, dualBridgeCommand, draftsCommand, pullTaskCommand,
];
