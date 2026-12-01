import { spawnSync } from 'node:child_process';
import {
  accessSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync,
  lstatSync, mkdirSync, openSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CliBridgeOverview, CliCommandContext, CliCommandModule, CliDoctorItem } from '../../contracts/cli-bridge';
import type { ParsedRemoteRepository } from '../../contracts/zones';
import { tryParseGitRemoteUrl } from '../../server/remote/url';
import {
  assertSafeTargetWrite, cliApiRequest, detectLocalGitMeta, readActiveDesktopBridge, readCliConfig,
  resolveCliConfigPath, resolveDesktopBridgePath, resolveOutputFormat, resolveWebEndpoint, writeCliConfig,
} from '../context';
import { formatDoctorOutput } from '../formatters';

const workflowPath = '.github/workflows/repocare-ci.yml';
const hookPath = '.githooks/pre-push';
const benchmarkPath = 'public/evidence/benchmark-index.json';
const initUsage = 'repocare init [--ci github] [--hooks pre-push] [--config] [--dry-run] [--force] [--json]';
const doctorUsage = 'repocare doctor [--probe-web] [--web-url <url>] [--format <table|json|markdown>] [--json]';
const completionUsage = 'repocare completion <bash|zsh|powershell>';

function isFile(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function isToolCheckout(cwd: string) {
  return relative(resolve(__dirname, '../../..'), cwd) === ''
    && (isFile(join(cwd, 'bin/repocare.cjs')) || isFile(join(cwd, 'scripts/repocare-cli.ts')));
}

function redactCliTokens(text: string, tokenPrefix?: string) {
  const publicPart = tokenPrefix?.match(/^(rc_cli_[a-f0-9]{1,8})(?:\.{3}|…)?$/i)?.[1];
  return text.replace(/rc_cli_[\w-]+/gi, match => match === publicPart ? match : 'rc_cli_…');
}

function githubWorkflow(cwd: string, sourceCheckout: boolean) {
  const node = isFile(join(cwd, 'package.json'));
  const python = isFile(join(cwd, 'pyproject.toml'));
  const ecosystem = [node && 'Node.js', python && 'Python'].filter(Boolean).join(' + ') || '通用仓库';
  return `name: RepoCare CI (${ecosystem})

on: [push, pull_request, workflow_dispatch]
permissions:
  contents: read
  security-events: write
  actions: read

jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: 检出待检查仓库
        uses: actions/checkout@v6
        with:
          path: project
          persist-credentials: false
${sourceCheckout ? '' : `      - name: 检查受信任的 RepoCare 工具来源
        env:
          TOOL_REPO: \${{ vars.REPOCARE_REPOSITORY }}
          TOOL_COMMIT: \${{ vars.REPOCARE_COMMIT }}
        run: |
          [[ "$TOOL_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$TOOL_COMMIT" =~ ^[0-9a-f]{40}$ ]] || {
            echo '::error::请设置仓库变量 REPOCARE_REPOSITORY 与已审阅的 40 位 REPOCARE_COMMIT'; exit 1;
          }
`}      - name: 单独检出受信任的 CLI
        uses: actions/checkout@v6
        with:
          repository: ${sourceCheckout ? '${{ github.repository }}' : '${{ vars.REPOCARE_REPOSITORY }}'}
          ref: ${sourceCheckout ? '${{ github.event.pull_request.base.sha || github.sha }}' : '${{ vars.REPOCARE_COMMIT }}'}
          path: tool
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: '24'
          package-manager-cache: false
${python ? `      - uses: actions/setup-python@v6
        with:
          python-version: '3.12'
` : ''}      - name: 从锁文件安装 CLI 依赖（不安装待检查项目）
        working-directory: tool
        run: npm ci --ignore-scripts --no-audit --no-fund
      - name: 为 npx 注册离线入口（仅检查 project 目录）
        run: |
          mkdir -p node_modules/.bin
          cat > node_modules/.bin/repocare <<'SH'
          #!/bin/sh
          set -eu
          cd "$GITHUB_WORKSPACE/project"
          exec node "$GITHUB_WORKSPACE/tool/bin/repocare.cjs" "$@"
          SH
          chmod +x node_modules/.bin/repocare
          echo 'npm_config_offline=true' >> "$GITHUB_ENV"
      - name: 治理体检
        run: npx repocare audit . --format github
      - name: AST 安全扫描（SARIF 2.1.0）
        id: scan
        run: npx repocare scan . --format sarif --fail-on-high > repocare-security.sarif
      - name: 上传 SARIF（发现高危项仍保留报告）
        if: \${{ !cancelled() && steps.scan.outcome != 'skipped' && hashFiles('repocare-security.sarif') != '' }}
        uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: repocare-security.sarif
          checkout_path: \${{ github.workspace }}/project
      - name: 离线复核回执证据
        if: \${{ !cancelled() && steps.scan.outcome != 'skipped' }}
        run: |
          if [ -f project/.repocare/receipt.json ]; then
            npx repocare verify .repocare/receipt.json --strict-pass
          elif [ -f project/receipt.json ]; then
            npx repocare verify receipt.json --strict-pass
          elif [ -f project/${benchmarkPath} ]; then
            echo '::notice::仅复核基准索引的一致性；不据此判定当前补丁通过。'
            npx repocare verify ${benchmarkPath}
          else
            echo '::error::缺少回执；请提供 .repocare/receipt.json 或 receipt.json。'
            exit 1
          fi
`;
}

function prePushHook(sourceCheckout: boolean) {
  return `#!/bin/sh
set -eu
export npm_config_offline=true
root=$(git rev-parse --show-toplevel)
cd "$root"
run_repocare() {
${sourceCheckout ? '  node "$root/bin/repocare.cjs" "$@"' : `  if [ -x ./node_modules/.bin/repocare ]; then
    PATH="$PWD/node_modules/.bin:$PATH" ./node_modules/.bin/repocare "$@"
  elif command -v repocare >/dev/null 2>&1; then
    repocare "$@"
  else
    echo '找不到已安装的 RepoCare CLI；未执行推送前检查。' >&2
    return 1
  fi`}
}
run_repocare audit .
run_repocare scan . --fail-on-high
`;
}

type InitFile = { path: string; status: 'created' | 'updated' | 'skipped' | 'preview'; preview?: string };

function writeScaffold(path: string, content: string, executable: boolean, force: boolean) {
  mkdirSync(dirname(path), { recursive: true });
  const flags = constants.O_WRONLY | constants.O_CREAT | (force ? 0 : constants.O_EXCL)
    | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  const descriptor = openSync(path, flags, executable ? 0o755 : 0o644);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`拒绝覆写非普通文件或硬链接：${path}`);
    ftruncateSync(descriptor);
    writeFileSync(descriptor, content, 'utf8');
    if (executable && process.platform !== 'win32') fchmodSync(descriptor, (stat.mode & 0o777) | 0o100);
  } finally {
    closeSync(descriptor);
  }
}

export const initCommand: CliCommandModule = {
  name: 'init', summary: '初始化 CLI 配置与仓库门禁。Gitee 仓库默认生成 pre-push 钩子，其他仓库默认生成 GitHub Actions。', usage: [initUsage],
  run(args, ctx) {
    const { flags } = args;
    const dryRun = flags['dry-run'] === true, force = flags.force === true;
    const files: InitFile[] = [], hints: string[] = [];
    try {
      if (args.positionals.length || Object.keys(flags).some(key => !['ci', 'hooks', 'config', 'force', 'dry-run', 'json'].includes(key))
        || (flags.ci !== undefined && flags.ci !== 'github') || (flags.hooks !== undefined && flags.hooks !== 'pre-push')
        || ['config', 'force', 'dry-run', 'json'].some(key => flags[key] !== undefined && flags[key] !== true)) {
        throw new Error(`用法：${initUsage}`);
      }
      const defaults = flags.ci === undefined && flags.hooks === undefined && flags.config === undefined;
      const fetchRemotes = defaults ? gitRemotes(ctx).filter(remote => remote.direction === 'fetch') : [];
      const primary = fetchRemotes.find(remote => remote.name === 'origin')
        ?? fetchRemotes.find(remote => remote.name === 'upstream') ?? fetchRemotes[0];
      const giteeDefaults = primary?.repository.provider === 'gitee';
      const sourceCheckout = isToolCheckout(ctx.cwd);
      function generate(path: string, target: string, build: () => { content: string; write: () => void }) {
        const exists = !!lstatSync(target, { throwIfNoEntry: false });
        if (exists && !force) {
          files.push({ path, status: 'skipped' });
          hints.push(`${path} 已存在；如需覆写请使用 --force。`);
          return;
        }
        const { content, write } = build();
        if (dryRun) files.push({ path, status: 'preview', preview: content });
        else {
          write();
          files.push({ path, status: exists ? 'updated' : 'created' });
        }
      }
      function scaffold(relative: string, content: string) {
        const target = assertSafeTargetWrite(ctx.cwd, relative);
        generate(relative, target, () => ({ content, write: () => writeScaffold(target, content, relative === hookPath, force) }));
      }
      if ((defaults && !giteeDefaults) || flags.ci === 'github') {
        scaffold(workflowPath, githubWorkflow(ctx.cwd, sourceCheckout));
        if (!sourceCheckout) hints.push('CI 首次运行前，请设置 REPOCARE_REPOSITORY（owner/repo）和 REPOCARE_COMMIT（已审阅的完整 SHA）。');
      }
      if (giteeDefaults || flags.hooks === 'pre-push') {
        scaffold(hookPath, prePushHook(sourceCheckout));
        if (giteeDefaults) hints.push('已识别 Gitee 远端仓库，默认使用本地推送前检查。');
        hints.push('审阅后可手动运行 git config core.hooksPath .githooks 启用钩子；未更改 Git 配置。');
      }
      if (defaults || flags.config === true) {
        const path = resolveCliConfigPath(ctx.env);
        generate(path, path, () => {
          if (resolve(path).split(sep).some(part => /^(?:\.git|git~1)$/i.test(part))) throw new Error('禁止将 CLI 配置写入 Git 元数据目录。');
          const configRelative = relative(ctx.cwd, path);
          if (!isAbsolute(configRelative) && configRelative.split(sep)[0] !== '..') assertSafeTargetWrite(ctx.cwd, configRelative);
          const resolved = resolveWebEndpoint({}, ctx.env);
          return { content: JSON.stringify({ webUrl: redactCliTokens(resolved.webUrl) }, null, 2), write: () => writeCliConfig({ webUrl: resolved.webUrl }, ctx.env) };
        });
        hints.push('可运行 repocare doctor --probe-web 检查 CLI 与 Web 或 Desktop 工作台的连接。');
      }
      if (flags.json) ctx.stdout(JSON.stringify({ ok: true, dryRun, files, hints }));
      else {
        const labels = { created: '已创建', updated: '已覆写', skipped: '已跳过', preview: '预览（未写入）' };
        for (const file of files) ctx.stdout(`${labels[file.status]}：${file.path}${file.preview ? `\n${file.preview}` : ''}`);
        for (const hint of hints) ctx.stdout(hint);
      }
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : '初始化失败';
      if (flags.json) ctx.stdout(JSON.stringify({ ok: false, dryRun, files, hints, error: message }));
      else ctx.stderr(message);
      return 1;
    }
  },
};

function probe(command: string, args: string[], env: NodeJS.ProcessEnv, cwd = dirname(process.execPath)) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return result.status === 0 ? `${result.stdout} ${result.stderr}`.trim() : undefined;
}

function gitRemotes(ctx: CliCommandContext) {
  const output = probe('git', ['-C', ctx.cwd, 'remote', '-v'], ctx.env);
  const remotes = [];
  for (const line of output?.split(/\r?\n/) ?? []) {
    const match = /^([^\t]+)\t(.+) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(line);
    if (!match) continue;
    const repository = tryParseGitRemoteUrl(match[2]);
    if (repository) remotes.push({ name: match[1], direction: match[3], repository });
  }
  return remotes;
}

function remoteLabel(repository: ParsedRemoteRepository) {
  return `${repository.provider === 'gitee' ? 'Gitee' : 'GitHub'} ${repository.url}`;
}

function gitItem(ctx: CliCommandContext): CliDoctorItem {
  const id = 'git-cli', label = 'Git 工具与仓库';
  const version = probe('git', ['--version'], ctx.env);
  if (!version) return { id, label, status: 'fail', detail: '无法运行 git --version，请检查 PATH。' };
  const meta = detectLocalGitMeta(ctx.cwd);
  const inside = !!meta.commitSha || probe('git', ['rev-parse', '--is-inside-work-tree'], ctx.env, ctx.cwd) === 'true';
  const commit = meta.commitSha?.match(/^[a-f0-9]{7,12}/i)?.[0];
  const gitVersion = version.match(/\d+(?:\.\d+)+/)?.[0] ?? '可用';
  if (!inside) return { id, label, status: 'warn', detail: `Git ${gitVersion}；当前目录不在 Git 工作区内。` };
  const remotes = new Set(gitRemotes(ctx).map(({ repository }) => remoteLabel(repository)));
  const remote = [...remotes].join('、') || '未识别到受支持的远端';
  return { id, label, status: 'ok', detail: `Git ${gitVersion}；本地工作树 ${meta.rootDir}（${commit ?? '暂无提交'}）；远端仓库：${remote}。` };
}

function runnerItem(ctx: CliCommandContext): CliDoctorItem {
  const env = { ...ctx.env, NODE_OPTIONS: '', PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1', PYTEST_ADDOPTS: '', PYTEST_PLUGINS: '', PYTHONPATH: '', PYTHONDONTWRITEBYTECODE: '1' };
  const node = probe(process.execPath, ['--test', '--help'], env) !== undefined;
  const localTsx = (process.platform === 'win32' ? ['tsx.cmd', 'tsx.exe', 'tsx'] : ['tsx']).some(name => {
    const path = join(ctx.cwd, 'node_modules', '.bin', name);
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  });
  const builtinTsx = isFile(join(resolve(__dirname, '../../..'), 'node_modules/tsx/dist/cli.mjs'));
  const tsxAvailable = localTsx || builtinTsx;
  const tsxLabel = localTsx ? '本地已安装' : builtinTsx ? '可用（RepoCare 内置）' : '未找到';
  const python = probe('python', ['--version'], env) ?? probe('python3', ['--version'], env);
  const pytest = probe('pytest', ['--version'], env);
  return {
    id: 'test-runners', label: '测试运行器', status: !node && !tsxAvailable ? 'fail' : python && pytest ? 'ok' : 'warn',
    detail: `node --test：${node ? '可用' : '不可用'}；tsx：${tsxLabel}；Python：${python ? '可用' : '未找到'}；pytest：${pytest ? '可用' : '未找到'}（Python 工具链可选，未执行仓库测试）。`,
  };
}

function evidenceItem(cwd: string): CliDoctorItem {
  const id = 'benchmark-evidence', label = '基准证据索引';
  const path = join(cwd, benchmarkPath);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      const expected = isToolCheckout(cwd);
      return { id, label, status: expected ? 'fail' : 'ok', detail: expected ? `缺少内置索引 ${benchmarkPath}。` : '当前仓库不含内置基准索引，独立仓库无需提供。' };
    }
    if (stat.isFile()) {
      accessSync(path, constants.R_OK);
      return { id, label, status: 'ok', detail: `${benchmarkPath} 可读；未执行回执复核。` };
    }
  } catch {}
  return { id, label, status: 'fail', detail: `${benchmarkPath} 不是可读的普通文件。` };
}

function configItem(path: string, token?: string): CliDoctorItem {
  const id = 'cli-config', label = 'CLI 配置与令牌';
  const validPrefix = !!token?.startsWith('rc_cli_') && token.length > 'rc_cli_'.length;
  const auth = validPrefix ? '已配置令牌 rc_cli_…（仅显示前缀）' : token ? '令牌格式不正确' : '未配置令牌，可使用离线命令';
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { id, label, status: validPrefix ? 'ok' : 'warn', detail: `尚无本地配置；${auth}。` };
    if (stat.isFile()) {
      accessSync(path, constants.R_OK);
      if (resolveWebEndpoint({}, { NODE_ENV: process.env.NODE_ENV, REPOCARE_CONFIG_PATH: path }).source !== 'config') {
        return { id, label, status: 'fail', detail: '本地配置内容无效；请检查格式或重新初始化。' };
      }
      return { id, label, status: validPrefix ? 'ok' : 'warn', detail: `本地配置可读；${auth}。` };
    }
  } catch {}
  return { id, label, status: 'fail', detail: '本地配置不可读或无效；请检查路径与工作台地址。' };
}

function bindingState(record: object | null | undefined, description?: string) {
  if (record === null) return '未绑定';
  if (typeof record !== 'object') return '服务未提供';
  return typeof description === 'string' && description ? `已绑定 ${description}` : '已绑定';
}

function bindingDetail({ localProject, remoteProject, project }: CliBridgeOverview) {
  const local = bindingState(localProject, localProject?.rootPath || localProject?.fullName);
  const repository = remoteProject && tryParseGitRemoteUrl(remoteProject.repoUrl);
  const remote = bindingState(remoteProject, repository ? remoteLabel(repository) : '（平台未识别）');
  const details = [`本地工作树：${local}`, `远端仓库：${remote}`];
  const detected = localProject?.detectedRemoteUrl && tryParseGitRemoteUrl(localProject.detectedRemoteUrl);
  if (detected) details.push(`工作树的 Git 远端：${remoteLabel(detected)}`);
  // 旧工作台只报告单个项目，其地址不能证明工作树或远端分区已绑定。
  if (remoteProject === undefined && project && project.sourceKind !== 'sample') {
    const legacy = tryParseGitRemoteUrl(project.connectedRepoUrl || project.repoUrl);
    if (legacy) details.push(`工作台项目：${remoteLabel(legacy)}`);
  }
  return details.join('；');
}

async function webItem(endpoint: ReturnType<typeof resolveWebEndpoint>, online: boolean, desktopPid: number | undefined, ctx: CliCommandContext): Promise<CliDoctorItem> {
  const id = 'web-bridge', label = 'Web 工作台联动';
  const { webUrl, token } = endpoint;
  if (!online) return { id, label, status: 'ok', detail: `${webUrl}（未联网；可加 --probe-web 在线握手）。` };
  try {
    const overview = await cliApiRequest<CliBridgeOverview>('/api/cli', { webUrl, token, timeoutMs: 5000 }, ctx);
    if (typeof overview?.authenticated !== 'boolean') return { id, label, status: 'fail', detail: '响应不是有效的 CLI 总览。' };
    const authenticated = !!token && overview.authenticated && overview.authMode === 'cli-token';
    const auth = authenticated ? '服务在线，CLI 令牌认证通过。'
      : token ? '服务在线，但未通过 CLI 令牌认证；请重新登录。' : '服务在线；未配置令牌，未验证 CLI 身份。';
    const desktop = desktopPid
      ? `本机 Desktop 桥接 PID ${desktopPid}（${endpoint.source === 'desktop' ? '本次已使用' : '本次直接连接 Web'}）`
      : '未检测到本机 Desktop 桥接';
    return { id, label, status: authenticated ? 'ok' : token ? 'fail' : 'warn', detail: `${auth}本次会话的${bindingDetail(overview)}；${desktop}。` };
  } catch (error) {
    const status = error instanceof Error ? /^RepoCare Web 请求失败（HTTP (\d{3})）/.exec(error.message)?.[1] : undefined;
    return { id, label, status: 'fail', detail: status ? `服务返回 HTTP ${status}；请检查工作台与令牌权限。` : '握手失败；请检查地址、网络和工作台服务。' };
  }
}

export const doctorCommand: CliCommandModule = {
  name: 'doctor', summary: '检查工具、配置、证据及 GitHub / Gitee 远端，可在线查看工作台双域绑定与 Desktop 桥接。', usage: [doctorUsage],
  async run(args, ctx) {
    const { flags } = args;
    const configPath = resolveCliConfigPath(ctx.env), config = readCliConfig(ctx.env);
    if (args.positionals.length || Object.keys(flags).some(key => !['probe-web', 'web-url', 'format', 'json'].includes(key))
      || (flags.format !== undefined && !['table', 'json', 'markdown'].some(format => format === flags.format))
      || (flags['web-url'] !== undefined && typeof flags['web-url'] !== 'string')) {
      if (flags.json || flags.format === 'json') ctx.stdout(JSON.stringify({ ok: false, error: `用法：${doctorUsage}` }));
      else ctx.stderr(`用法：${doctorUsage}`);
      return 1;
    }
    const format = resolveOutputFormat(flags, config.defaultFormat === 'json' || config.defaultFormat === 'markdown' ? config.defaultFormat : 'table');
    let endpoint: ReturnType<typeof resolveWebEndpoint> | undefined;
    try { endpoint = resolveWebEndpoint(flags, ctx.env); } catch {}
    const webUrl = endpoint?.webUrl ?? '（地址无效）';
    const bridge = readActiveDesktopBridge(ctx.env);
    const items: CliDoctorItem[] = [
      { id: 'node-runtime', label: 'Node.js 运行时', status: Number(process.versions.node.split('.')[0]) >= 24 ? 'ok' : 'warn', detail: `${process.version}（期望 Node.js 24 或更高版本）。` },
      gitItem(ctx), runnerItem(ctx),
      configItem(configPath, endpoint?.token ?? ctx.env.REPOCARE_TOKEN ?? config.token), evidenceItem(ctx.cwd),
      {
        id: 'desktop-bridge', label: 'Desktop 同机桥接', status: 'ok',
        detail: bridge
          ? `已自动发现运行中的 RepoCare Desktop（PID ${bridge.pid} · ${bridge.webUrl} · 令牌 ${bridge.tokenPrefix}）`
          : `未检测到运行中的本机 Desktop 实例（启动桌面端后可自动免密直连）。桥接文件：${resolveDesktopBridgePath(ctx.env)}`,
      },
      endpoint ? await webItem(endpoint, flags['probe-web'] === true, endpoint.desktopPid ?? bridge?.pid, ctx)
        : { id: 'web-bridge', label: 'Web 工作台联动', status: 'fail', detail: '工作台地址无效；请输入不含凭证、查询参数或片段的 HTTP(S) 地址。' },
    ];
    const ok = !items.some(item => item.status === 'fail');
    ctx.stdout(redactCliTokens(formatDoctorOutput({ ok, items, configPath, webUrl }, format), bridge?.tokenPrefix));
    return ok ? 0 : 1;
  },
};

const bridgeOptions = '--web-url --token --format --json';
const reportOptions = `--summary-file --push ${bridgeOptions}`;
const commands = {
  verify: `--strict-pass --create-draft --include-tests ${reportOptions}`,
  audit: `--plan --draft-out --force ${reportOptions}`,
  scan: `--diff --endpoints --mermaid --fail-on-high ${reportOptions}`,
  'run-pair': `--manifest --target-file --baseline --patched --test-file --shared-test-path --cmd --signal --regression-cmd --framework --attempts --title --out --push --create-draft --include-tests ${bridgeOptions}`,
  login: bridgeOptions, logout: '--json --format', whoami: bridgeOptions, status: bridgeOptions,
  sync: `project audit receipt local ${bridgeOptions}`, drafts: `list pull push ${bridgeOptions}`,
  bridge: `status checkout push ${bridgeOptions}`,
  'pull-task': `--patch-id --apply --out ${bridgeOptions}`, init: '--ci --hooks --config --dry-run --force --json',
  doctor: '--probe-web --web-url --format --json', completion: 'bash zsh powershell',
  chat: '--mode --effort --tui --tui-snapshot --no-tui --local-only --once --web-url --token',
  ask: '--prompt --mode --effort --file --local-only --web-url --token --json',
  open: 'overview map audit issues pulls drafts studio evidence cli docs local tree chat gitee remote flip --dry-run --json',
};
const subcommands = {
  'open flip': '--zone --dry-run --json',
  'sync project': `--repo-url --branch ${bridgeOptions}`, 'sync audit': commands.audit,
  'sync local': bridgeOptions, 'bridge status': bridgeOptions,
  'bridge checkout': `--apply ${bridgeOptions}`, 'bridge push': `--target-repo --target-branch --prefix ${bridgeOptions}`,
  'sync receipt': commands.verify, 'drafts list': bridgeOptions,
  'drafts pull': `--apply --out --force ${bridgeOptions}`, 'drafts push': `--path --title ${bridgeOptions}`,
};
const reportFormats = 'table json markdown sarif github';
const completions: Record<string, string> = {
  '@commands': `${Object.keys(commands).join(' ')} --help --version`,
  ...Object.fromEntries(Object.entries({ ...commands, ...subcommands }).map(([scope, words]) => [scope, `${words} --help`])),
  '*:--format': 'table json', 'verify:--format': reportFormats, 'audit:--format': reportFormats,
  'scan:--format': reportFormats, 'doctor:--format': 'table json markdown',
  'sync audit:--format': reportFormats, 'sync receipt:--format': reportFormats,
  'init:--ci': 'github', 'init:--hooks': 'pre-push',
  'open flip:--zone': 'local remote',
  'chat:--mode': 'explain review architecture test api', 'ask:--mode': 'explain review architecture test api',
  'run-pair:--framework': 'pytest unittest node-test vitest', 'run-pair:--attempts': '1 2 3 4 5',
};

function unixCompletion(zsh: boolean) {
  const cases = Object.entries(completions).map(([key, words]) => `      '${key}') choices=(${words}); break ;;`).join('\n');
  const state = zsh
    ? 'local arg_index=$((CURRENT - 1)) cmd="${words[2]-}" sub="${words[3]-}" prev="${words[CURRENT-1]-}"'
    : 'local arg_index=$COMP_CWORD cmd="${COMP_WORDS[1]-}" sub="${COMP_WORDS[2]-}" prev="${COMP_WORDS[COMP_CWORD-1]-}"';
  return `${zsh ? '#compdef repocare\n' : ''}_repocare() {
  ${state}
  local key candidate
  local -a keys choices
  choices=()
  if (( arg_index <= 1 )); then keys=('@commands')
  elif (( arg_index == 2 )); then keys=("$cmd")
  else keys=("\${cmd} \${sub}:$prev" "\${cmd}:$prev" "*:$prev" "$cmd $sub" "$cmd"); fi
  for key in "\${keys[@]}"; do
    case "$key" in
${cases}
    esac
  done
${zsh ? '  compadd -a choices || _files' : `  COMPREPLY=()
  for candidate in "\${choices[@]}"; do
    [[ $candidate == "\${COMP_WORDS[COMP_CWORD]-}"* ]] && COMPREPLY+=("$candidate")
  done
  return 0`}
}
${zsh ? `if [[ $funcstack[1] == _repocare ]]; then
  _repocare "$@"
else
  (( $+functions[compdef] )) || { autoload -Uz compinit && compinit -D; }
  compdef _repocare repocare
fi` : 'complete -o default -F _repocare repocare'}
`;
}

function powerShellCompletion() {
  const entries = Object.entries(completions).map(([key, words]) => `    '${key}' = '${words}'`).join('\n');
  return `Register-ArgumentCompleter -Native -CommandName repocare -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $choices = @{
${entries}
  }
  $prior = @($commandAst.CommandElements | Select-Object -Skip 1 | Where-Object { $_.Extent.EndOffset -lt $cursorPosition } | ForEach-Object { $_.Extent.Text })
  if ($prior.Count -eq 0) { $keys = @('@commands') }
  elseif ($prior.Count -eq 1) { $keys = @($prior[0]) }
  else { $keys = @("$($prior[0]) $($prior[1]):$($prior[-1])", "$($prior[0]):$($prior[-1])", "*:$($prior[-1])", "$($prior[0]) $($prior[1])", $prior[0]) }
  foreach ($key in $keys) {
    if (!$choices.ContainsKey($key)) { continue }
    foreach ($candidate in $choices[$key].Split(' ')) {
      if ($candidate.StartsWith([string]$wordToComplete, [StringComparison]::OrdinalIgnoreCase)) {
        [System.Management.Automation.CompletionResult]::new($candidate, $candidate, 'ParameterValue', $candidate)
      }
    }
    break
  }
}
`;
}

export const completionCommand: CliCommandModule = {
  name: 'completion', summary: '输出 Bash、Zsh 或 PowerShell 的静态补全脚本。', usage: [completionUsage],
  run(args, ctx) {
    const shell = args.subcommand?.toLowerCase();
    if ((shell !== 'bash' && shell !== 'zsh' && shell !== 'powershell') || args.positionals.length || Object.keys(args.flags).length) {
      ctx.stderr(`用法：${completionUsage}`);
      return 1;
    }
    ctx.stdout(shell === 'powershell' ? powerShellCompletion() : unixCompletion(shell === 'zsh'));
    return 0;
  },
};

export const toolingCommands: CliCommandModule[] = [initCommand, doctorCommand, completionCommand];
