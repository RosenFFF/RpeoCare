import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CliCommandModule } from '../../contracts/cli-bridge';
import type { WorkspaceZone } from '../../contracts/zones';
import { readActiveDesktopBridge, resolveWebEndpoint } from '../context';

export type LaunchableModuleTarget =
  | 'desktop' | 'web' | 'studio' | 'map' | 'overview' | 'remote'
  | 'evidence' | 'audit' | 'issues' | 'pulls' | 'drafts'
  | 'cli' | 'docs' | 'local' | 'chat' | 'gitee' | 'flip';

export interface ModuleLaunchResult {
  ok: boolean;
  target: LaunchableModuleTarget;
  action: 'spawned-desktop' | 'focused-desktop' | 'spawned-web' | 'opened-view';
  routePath: string;
  url: string;
  pid?: number;
  workerPids?: number[];
  dryRun: boolean;
  summary: string;
}

const repoRoot = resolve(__dirname, '../../..');
const modules = {
  desktop: { path: '/overview', aliases: ['桌面', '桌面端'] },
  web: { path: '/overview', aliases: ['网页', '浏览器'] },
  studio: { path: '/studio', aliases: ['codestudio', '架构', '架构台'] },
  map: { path: '/overview', aliases: ['3d', '维护地图'] },
  overview: { path: '/overview', aliases: ['总览'] },
  remote: { path: '/overview', aliases: ['远端', '社区'] },
  evidence: { path: '/evidence', aliases: ['证据', '反例', '基准'] },
  audit: { path: '/audit', aliases: ['体检'] },
  issues: { path: '/issues', aliases: ['issue'] },
  pulls: { path: '/pull-requests', aliases: ['prs', 'pr'] },
  drafts: { path: '/improvements', aliases: ['草稿', '草稿箱'] },
  cli: { path: '/settings?section=cli', aliases: ['设置'] },
  docs: { path: '/docs', aliases: ['文档', '手册'] },
  local: { path: '/local', aliases: ['tree', '工作树', '本地', '安检'] },
  chat: { path: '/chat', aliases: ['对话', '助手', 'ai'] },
  gitee: { path: '/settings?section=gitee', aliases: ['码云'] },
  flip: { path: '/overview', aliases: ['翻转'] },
} satisfies Record<LaunchableModuleTarget, { path: string; aliases: string[] }>;

const targets = Object.keys(modules) as LaunchableModuleTarget[];

/** CLI open 命令与 TUI /open 共用的可打开目标清单（含 tree 别名） */
export const OPEN_PAGE_TARGETS = [
  'overview', 'map', 'audit', 'issues', 'pulls', 'drafts', 'studio',
  'evidence', 'cli', 'docs', 'local', 'tree', 'chat', 'gitee', 'remote', 'flip',
] as const;

export function parseModuleTarget(raw: string | undefined): LaunchableModuleTarget {
  const name = raw?.trim().toLowerCase();
  const target = targets.find(key => key === name || modules[key].aliases.includes(name ?? ''));
  if (!target) throw new Error('未知模块，可选模块：' + targets.join('、') + '。');
  return target;
}

export function resolveModuleRoute(target: LaunchableModuleTarget, zone?: WorkspaceZone): string {
  if (target === 'flip') return zone === 'local' ? '/local' : '/overview';
  return modules[target].path;
}

export function resolveOpenTarget(rawPage: string | undefined, zoneFlag?: unknown): {
  target: LaunchableModuleTarget;
  routePath: string;
  protocolUrl: string;
} {
  const pageName = (rawPage ?? 'overview').trim().toLowerCase();
  let target: LaunchableModuleTarget;
  try {
    target = parseModuleTarget(pageName);
  } catch {
    throw new Error('可打开的页面：' + OPEN_PAGE_TARGETS.join('、'));
  }
  if (target === 'desktop' || target === 'web') {
    throw new Error('可打开的页面：' + OPEN_PAGE_TARGETS.join('、'));
  }
  let zone: WorkspaceZone = 'remote';
  if (target === 'flip' && zoneFlag !== undefined) {
    if (zoneFlag !== 'local' && zoneFlag !== 'remote') throw new Error('--zone 仅支持 local 或 remote。');
    zone = zoneFlag;
  } else if (zoneFlag !== undefined && target !== 'flip') {
    throw new Error('--zone 仅适用于 repocare open flip。');
  }
  const routePath = resolveModuleRoute(target, zone);
  const protocolUrl = target === 'flip'
    ? 'repocare://flip'
    : 'repocare://open?path=' + encodeURIComponent(routePath);
  return { target, routePath, protocolUrl };
}

export function openSystemUrl(url: string, webTarget: string): void {
  // 与 openCommand 一致：Windows 仅展开一次带引号的环境变量，URL 不参与命令拼接。
  const opened = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/v:off', '/c', 'start', '""', '"%REPOCARE_OPEN_TARGET%"'], {
      windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore',
      env: { ...process.env, REPOCARE_OPEN_TARGET: url },
    })
    : spawnSync(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' });
  if (opened.error || opened.status !== 0) throw new Error(`无法打开工作台，请手动访问 ${webTarget}`);
}

export const openCommand: CliCommandModule = {
  name: 'open',
  summary: '在桌面端或浏览器中打开指定的工作台页面，或翻转双域卡片。',
  usage: [
    `repocare open [${OPEN_PAGE_TARGETS.join('|')}] [--dry-run] [--json]`,
    'repocare open flip [--zone <local|remote>] [--dry-run] [--json]（--zone 选择 Web 回退页面，默认 remote）',
  ],
  run({ flags, positionals }, ctx) {
    if (positionals.length > 1) {
      throw new Error('可打开的页面：' + OPEN_PAGE_TARGETS.join('、'));
    }
    const { routePath, protocolUrl } = resolveOpenTarget(positionals[0], flags.zone);
    const { webUrl, source } = resolveWebEndpoint(flags, ctx.env);
    const webTarget = webUrl + routePath;
    const dryRun = Boolean(flags['dry-run']);
    if (flags.json) ctx.stdout(JSON.stringify({ ok: true, routePath, protocolUrl, webUrl: webTarget, dryRun }));
    else if (dryRun) ctx.stdout(protocolUrl);
    else {
      const targetUrl = source === 'desktop' ? protocolUrl : webTarget;
      openSystemUrl(targetUrl, webTarget);
      ctx.stdout(`已打开 ${targetUrl}`);
    }
    return 0;
  },
};

async function startDetached(executable: string, args: string[], env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const child = spawn(executable, args, {
    cwd: repoRoot, detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env },
  });
  // 等待系统确认派生成功，同时接收找不到可执行文件等异步错误。
  await once(child, 'spawn');
  child.unref();
  return child;
}

/** 冷启动独立 Web 服务时，同步受控在后台拉起 audit-worker 与 agent-worker，防止网页队列任务卡在 queued */
async function startBackgroundWorkers(env: NodeJS.ProcessEnv): Promise<number[]> {
  const tsxCli = join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
  const tsconfigPath = join(repoRoot, 'tsconfig.json');
  if (!existsSync(tsxCli)) return [];
  const workerPids: number[] = [];
  for (const scriptName of ['scripts/audit-worker.ts', 'scripts/agent-worker.ts']) {
    const scriptPath = join(repoRoot, scriptName);
    if (!existsSync(scriptPath)) continue;
    try {
      const worker = await startDetached(process.execPath, [tsxCli, '--tsconfig', tsconfigPath, scriptPath], env);
      if (worker.pid) workerPids.push(worker.pid);
    } catch {
      // 单个后台 worker 启动异常不阻断主 Web 视图打开
    }
  }
  return workerPids;
}

function checkRunning(child: ChildProcess, name: string): void {
  if (child.exitCode != null || child.signalCode != null) {
    throw new Error(`${name}进程已退出（${child.exitCode ?? child.signalCode}）。`);
  }
}

async function webReady(webUrl: string): Promise<boolean> {
  try {
    const response = await fetch(webUrl + '/api/health', { signal: AbortSignal.timeout(1500), redirect: 'manual' });
    // 独立 Web 服务没有后台 worker 时仍可展示页面，与桌面端沿用相同的就绪条件。
    if (response.status === 503) {
      const health = await response.json();
      return health?.status === 'degraded' && health.database === true;
    }
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

export async function launchRepoCareModule(
  targetInput: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    flags?: Record<string, string | boolean>;
    dryRun?: boolean;
    zone?: WorkspaceZone;
    silent?: boolean;
  },
): Promise<ModuleLaunchResult> {
  const target = parseModuleTarget(targetInput);
  const routePath = resolveModuleRoute(target, options?.zone);
  const env = options?.env ?? process.env;
  const desktop = readActiveDesktopBridge(env);
  const { webUrl } = resolveWebEndpoint(options?.flags ?? {}, env);
  const webTarget = webUrl + routePath;
  const useDesktop = target === 'desktop' || (target !== 'web' && desktop !== null);
  const url = useDesktop
    ? target === 'flip' ? 'repocare://flip' : 'repocare://open?path=' + encodeURIComponent(routePath)
    : webTarget;
  const dryRun = Boolean(options?.dryRun);
  const base = { ok: true, target, routePath, url, dryRun };

  if (target === 'desktop' && !desktop) {
    const result = { ...base, action: 'spawned-desktop' } as const;
    if (dryRun) return { ...result, summary: '将启动 RepoCare 桌面端并打开总览。' };

    // 从本项目安装的 electron 包读取二进制路径，避免在用户当前仓库中解析依赖。
    const requireFromProject = createRequire(join(repoRoot, 'package.json'));
    const electron: string = requireFromProject('electron');
    const child = await startDetached(electron, [join(repoRoot, 'desktop/main.mjs'), url], env);
    // 轮询等待桌面桥接文件生成，最长 12000ms，一旦检测到桥接就绪即刻返回
    const deadline = Date.now() + 12_000;
    for (;;) {
      if (readActiveDesktopBridge(env)) {
        return { ...result, pid: child.pid, summary: '已启动 RepoCare 桌面端，桌面桥接已就绪。' };
      }
      checkRunning(child, '桌面端');
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(100, remaining));
    }
    return { ...result, pid: child.pid, summary: '已启动 RepoCare 桌面进程，正在等待桌面桥接就绪。' };
  }

  if (target === 'web') {
    const result = { ...base, action: 'spawned-web' } as const;
    if (dryRun) return { ...result, summary: '将检查 Web 服务，按需启动 Web 与后台 Worker 后在浏览器中打开总览。' };
    if (await webReady(webUrl)) {
      openSystemUrl(url, webTarget);
      return { ...result, summary: '已在浏览器中打开现有 Web 服务的总览。' };
    }
    const endpoint = new URL(webUrl);
    const port = endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80');
    const mode = existsSync(join(repoRoot, '.next/BUILD_ID')) ? 'start' : 'dev';
    const child = await startDetached(process.execPath, [
      join(repoRoot, 'node_modules/next/dist/bin/next'), mode, '--hostname', '127.0.0.1', '--port', port,
    ], env);
    const workerPids = await startBackgroundWorkers(env);
    await delay(1000);
    checkRunning(child, 'Web 服务');
    openSystemUrl(url, webTarget);
    const workerNote = workerPids.length >= 2
      ? '（已同步拉起 audit-worker 与 agent-worker 后台队列）'
      : '（提示：未检测到完整后台 Worker，异步体检或调查任务请使用 npm run dev 启动）';
    return { ...result, pid: child.pid, workerPids, summary: `已启动 RepoCare Web 进程${workerNote}，并在浏览器中打开总览。` };
  }

  if (!dryRun) {
    // 若桌面端未运行且本地 Web 服务尚未启动，自动在后台拉起本地 Web 服务及后台 Worker 再打开目标模块页面
    if (!useDesktop && !(await webReady(webUrl))) {
      const endpoint = new URL(webUrl);
      if (['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
        const port = endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80');
        const mode = existsSync(join(repoRoot, '.next/BUILD_ID')) ? 'start' : 'dev';
        const child = await startDetached(process.execPath, [
          join(repoRoot, 'node_modules/next/dist/bin/next'), mode, '--hostname', '127.0.0.1', '--port', port,
        ], env);
        const workerPids = await startBackgroundWorkers(env);
        const waitEnd = Date.now() + 6000;
        while (Date.now() < waitEnd) {
          if (await webReady(webUrl)) break;
          checkRunning(child, 'Web 服务');
          await delay(250);
        }
        openSystemUrl(url, webTarget);
        const workerNote = workerPids.length >= 2 ? '及后台队列 Worker ' : '';
        return {
          ...base, action: 'opened-view', pid: child.pid, workerPids,
          summary: `已自动启动本地 Web 服务${workerNote}并在浏览器打开 ${routePath}。`,
        };
      }
    }
    try {
      openSystemUrl(url, webTarget);
    } catch (error) {
      if (!options?.silent) throw error;
      return { ...base, ok: false, action: 'opened-view', summary: error instanceof Error ? error.message : '无法打开目标视图。' };
    }
  }
  const prefix = dryRun ? '将' : '已';
  if (target === 'desktop') {
    return { ...base, action: 'focused-desktop', pid: desktop?.pid, summary: `${prefix}唤醒现有 RepoCare 桌面窗口。` };
  }
  if (target === 'flip' && useDesktop) {
    return {
      ...base, action: 'opened-view', ...(desktop && { pid: desktop.pid }),
      summary: `${prefix}触发桌面端双域空间翻转（repocare://flip）。`,
    };
  }
  return {
    ...base, action: 'opened-view', ...(desktop && { pid: desktop.pid }),
    summary: `${prefix}在${useDesktop ? '桌面端' : '浏览器'}打开 ${routePath}。`,
  };
}
