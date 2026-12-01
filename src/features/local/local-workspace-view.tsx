'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowDown, ArrowLeftRight, ArrowRight, ArrowUp, ArrowUpRight,
  Check, CircleDot, Copy, Download, FileCheck2, FileCode2,
  FlaskConical, FolderGit2, FolderOpen, GitBranch, GitCommitHorizontal,
  GitCompareArrows, History, Link2, Monitor, Network,
  RefreshCw, ShieldCheck, Terminal, Unplug,
} from 'lucide-react';
import type { DesktopImportRepoResult } from '@/contracts/desktop';
import { BRIDGE_MAX_FILES } from '@/contracts/cli-bridge';
import { isCliSnapshotWorkspace, normalizeRepositoryKey, WORKSPACE_ZONE_META } from '@/contracts/zones';
import type {
  LocalCockpitPulse,
  LocalGitActionInput, LocalGitActionResult, LocalGitOverview,
  LocalIndexResyncResult,
  LocalPatchBundleResult,
  LocalWorkingTreeSnapshot, LocalWorkspaceState, PromoteLocalChangesInput,
  PromoteLocalChangesResult, RecentLocalWorkspaceEntry, WorkspaceBridgeTask,
} from '@/contracts/zones';
import { api, useWorkbench } from '@/features/workbench/client';
import { BranchStashToolbar, CockpitPulseStrip } from './cockpit-pulse-strip';
import { CommitTimelineDeck } from './commit-timeline-deck';
import { DeliveryCockpit } from './delivery-cockpit';
import { ChangeList } from './change-list';
import { FilePreview } from './file-preview';
import { MaintainerReviewPanel } from './maintainer-review-panel';
import { LocalPairedVerificationDeck } from './paired-verification-deck';
import { ProvenanceDrawer } from './provenance-drawer';
import { copyViaSelection, downloadTextFile, errorText, inferRunnerCommandForTestFile, UnifiedDiff } from './lib/diff';
import { stageChatHandoff } from './lib/ide-link';
import type { LocalVerificationEvidence } from './paired-verification-deck';
import { useLocalTree, type LocalResponse, type Runtime } from './use-local-tree';
import './local-workspace-view.css';

const LOCAL = '/api/workbench/local';
const LOCAL_GIT = '/api/workbench/local/git';
const LOCAL_PULSE = '/api/workbench/local/pulse';
const BRIDGE = '/api/workbench/bridge';
type Operation = 'connect' | 'pick' | 'link' | 'close' | 'promote' | 'disconnect' | 'export-patch' | 'git-op' | 'resync';
type CopyText = (value: string, label: string) => void;
type InspectorViewMode = 'worktree' | 'commits';

function DirectoryForm({ busy, server = false, onConnect }: {
  busy: Operation | null; server?: boolean; onConnect: (directory: string) => void;
}) {
  const [directory, setDirectory] = useState('');
  const field = useRef<HTMLInputElement>(null);
  return <form className="lcw-connect-form" onSubmit={event => {
    event.preventDefault();
    const value = directory.trim();
    if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(value)) {
      field.current?.setCustomValidity(server ? '请输入服务端仓库的绝对路径。' : '请输入本机 Git 仓库的绝对路径。');
      field.current?.reportValidity();
      return;
    }
    onConnect(value);
  }}>
    <label className="lcw-field"><span>{server ? '服务端 Git 仓库的绝对路径' : '输入本机 Git 仓库绝对路径（支持子目录自动吸附根目录）'}</span>
      <input ref={field} value={directory} onChange={event => {
        event.target.setCustomValidity('');
        setDirectory(event.target.value);
      }} placeholder={server ? '/srv/repos/my-repo' : 'C:\\Projects\\my-repo 或 /Users/me/my-repo'}
        autoComplete="off" spellCheck={false} required maxLength={600} disabled={!!busy} />
    </label>
    <button className="lcw-btn lcw-primary" disabled={!!busy || !directory.trim()}>
      {busy === 'connect' ? '正在连接…' : server ? '连接服务端目录' : '连接目录'}<ArrowRight size={15} aria-hidden="true" />
    </button>
  </form>;
}

function CliCommand({ command, label, copy }: { command: string; label: string; copy: CopyText }) {
  return <div className="lcw-command">
    <code>{command}</code>
    <button type="button" className="lcw-btn lcw-small" aria-label={'复制' + label}
      onClick={() => copy(command, label)}><Copy size={13} aria-hidden="true" />复制</button>
  </div>;
}

function RepoCommands({ copy }: { copy: CopyText }) {
  return <dl className="lcw-cli-commands">
    <div><dt>同步本机代码与体检快照</dt>
      <dd><CliCommand command="repocare sync local ." label="快照同步命令" copy={copy} /></dd></div>
    <div><dt>将变更和 AST 静态评分推送至远端草稿箱</dt>
      <dd><CliCommand command="repocare bridge push" label="草稿推送命令" copy={copy} /></dd></div>
  </dl>;
}

function DirectoryPanel({ id, switching, busy, runtime, recentWorkspaces = [], currentRootPath, copy, onConnect, onPick, onOpenProjectModal }: {
  id: string; switching: boolean; busy: Operation | null; runtime: Runtime;
  recentWorkspaces?: RecentLocalWorkspaceEntry[]; currentRootPath?: string;
  copy: CopyText; onConnect: (directory: string) => void; onPick: () => void; onOpenProjectModal?: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (switching) panel.current?.querySelector<HTMLElement>(runtime.kind === 'loopback' ? 'input' : '[data-entry]')?.focus();
  }, [runtime.kind, switching]);

  if (runtime.kind === 'remote') return <section id={id} ref={panel} className="lcw-card lcw-cli-guide">
    <header className="lcw-cli-heading"><span className="lcw-mark" aria-hidden="true"><Terminal size={22} /></span>
      <div><h2>通过 RepoCare CLI 桥接本机工作树</h2>
        <p>仓库在你的电脑上。远端站点无法读取本机目录，请在本机终端连接当前工作区。</p></div>
    </header>
    <ol className="lcw-cli-steps">
      <li><h3>登录当前站点</h3>
        <p>前往 <Link href="/settings?section=cli" data-entry>设置 → CLI 终端联动</Link> 签发可同步与推送的令牌，将命令中的 <code>{'<TOKEN>'}</code> 替换为该令牌。</p>
        <CliCommand command={'repocare login --web-url ' + runtime.origin + ' --token <TOKEN>'} label="登录命令" copy={copy} />
      </li>
      <li><h3>进入本机 Git 仓库目录，按需执行</h3><RepoCommands copy={copy} />
        <p>同步后返回此页刷新快照。已推送的变更可在<Link href="/improvements">远端草稿箱</Link>审阅。</p>
      </li>
    </ol>
    <details className="lcw-advanced"><summary>高级 · 服务端受控目录挂载</summary>
      <p>适用于已设置 <code>REPOCARE_ALLOW_LOCAL_WORKSPACE=true</code> 的私有部署。请输入服务进程可访问的仓库路径；容器部署请使用容器内的挂载路径。</p>
      <DirectoryForm server busy={busy} onConnect={onConnect} />
    </details>
  </section>;

  const desktop = runtime.kind === 'desktop';
  const availableRecent = recentWorkspaces.filter(item => item.exists !== false && item.rootPath !== currentRootPath);

  return <section id={id} ref={panel} className="lcw-card lcw-connect" data-switching={switching}>
    <div className="lcw-connect-body">
      <span className="lcw-mark" aria-hidden="true"><FolderOpen size={24} /></span>
      <h2>{switching ? '连接另一个本机目录' : '连接本机 Git 仓库'}</h2>
      <p>连接后可管理本地分支与暂存区、复盘近期 Commit、查看同屏 6 项提交门禁与改动爆炸半径、运行多语言双版同测试对照，并一键生成符合开源规范的本地 Commit 或远端原子 PR 草稿。</p>
      {desktop ? <div className="lcw-actions">
        <button data-entry className="lcw-btn lcw-primary" disabled={!!busy} onClick={onPick}>
          <FolderOpen size={15} aria-hidden="true" />{busy === 'pick' ? '正在导入…' : '选择本机 Git 仓库文件夹'}
        </button>
      </div> : <DirectoryForm busy={busy} onConnect={onConnect} />}
      {desktop ? <details className="lcw-advanced"><summary>手动输入目录路径</summary>
        <DirectoryForm busy={busy} onConnect={onConnect} />
      </details> : <p className="lcw-cli-hint">也可通过 <Link href="/settings?section=cli">CLI 终端联动</Link> 在同一台电脑上同步工作区。</p>}

      {availableRecent.length > 0 && <div className="lcw-recent-inline">
        <span className="lcw-recent-label">最近打开：</span>
        <div className="lcw-recent-chips">
          {availableRecent.slice(0, 5).map(item => (
            <button
              key={item.rootPath}
              type="button"
              className="lcw-btn lcw-small"
              disabled={!!busy}
              title={item.rootPath}
              onClick={() => onConnect(item.rootPath)}
            >
              <FolderGit2 size={13} aria-hidden="true" />
              <span>{item.fullName || item.repoName}</span>
              <small>({item.branch})</small>
            </button>
          ))}
        </div>
      </div>}

      {onOpenProjectModal && <div className="lcw-actions"><button className="lcw-btn lcw-plain" disabled={!!busy} onClick={onOpenProjectModal}>项目连接与历史管理</button></div>}
    </div>
    {!switching && <div className="lcw-tree-art" aria-hidden="true"><span><FolderGit2 /></span><i /><i /><i /></div>}
  </section>;
}

function IssueBanner({
  task,
  currentBranch,
  overview,
  canMutateGit,
  busy,
  copy,
  onGitAction,
  onEnterTaskMode,
  onFocusFile,
  onClose,
}: {
  task: WorkspaceBridgeTask;
  currentBranch?: string;
  overview: LocalGitOverview | null;
  canMutateGit: boolean;
  busy: Operation | null;
  copy: CopyText;
  onGitAction: (input: LocalGitActionInput) => Promise<boolean>;
  onEnterTaskMode?: (task: WorkspaceBridgeTask) => Promise<void>;
  onFocusFile: (path: string) => void;
  onClose: () => void;
}) {
  const number = task.externalIssueIdent || task.issueNumber;
  const suggested = task.suggestedBranch;
  const command = `git checkout -b ${suggested}`;
  const onSuggestedBranch = Boolean(suggested && currentBranch === suggested);
  const existingBranch = Boolean(suggested && overview?.branches.some(b => b.name === suggested));
  const hasRemotePrefill = Boolean(task.prefillTargetCommand || task.prefillFailureSignal);

  return <article className="lcw-card lcw-issue" aria-label="挂起远端 Issue">
    <div className="lcw-issue-source">
      <CircleDot size={15} aria-hidden="true" />
      <span>挂起远端接单 Issue · {task.provider === 'gitee' ? 'Gitee' : 'GitHub'} · {task.remoteFullName}</span>
      {onSuggestedBranch && (
        <span className="lcw-badge" data-tone="success">
          <Check size={11} aria-hidden="true" />已切入接单分支 {suggested}
        </span>
      )}
      {task.prefillTargetCommand && (
        <span className="lcw-badge" title="已从远端调查记录自动携带验证命令">
          <FlaskConical size={11} aria-hidden="true" />已带入远端复现命令
        </span>
      )}
    </div>
    <h2>Issue{number ? ` #${number}` : ''} {task.issueTitle}</h2>
    {task.summaryZh && <p>{task.summaryZh}</p>}
    {task.investigationSummary && task.investigationSummary !== task.summaryZh && (
      <p className="lcw-issue-investigation">远端维护调查摘要：{task.investigationSummary}</p>
    )}
    {task.prefillTargetCommand && (
      <div className="lcw-issue-prefill">
        <span>远端建议验证命令：<code>{task.prefillTargetCommand}</code></span>
        {task.prefillFailureSignal && <span>预期故障信号：<code>{task.prefillFailureSignal}</code></span>}
      </div>
    )}

    {task.relatedPaths.length > 0 && (
      <div className="lcw-issue-paths" aria-label="分诊定位的疑似关联源码文件">
        <span>疑似关联路径：</span>
        {task.relatedPaths.slice(0, 6).map(relPath => (
          <span key={relPath} className="lcw-issue-path-group">
            <button
              type="button"
              className="lcw-path-chip"
              onClick={() => onFocusFile(relPath)}
              title="在本地工作树检视器中聚焦此文件"
            >
              <FileCode2 size={12} aria-hidden="true" />
              <code>{relPath}</code>
            </button>
            <Link href={`/studio?file=${encodeURIComponent(relPath)}`} className="lcw-link-btn" title="在代码审查台打开此文件">
              去代码台
            </Link>
          </span>
        ))}
      </div>
    )}

    {suggested && (
      <div className="lcw-command">
        <code>{command}</code>
        <div className="lcw-command-btns">
          {canMutateGit && !onSuggestedBranch && (
            <button
              type="button"
              className="lcw-btn lcw-small lcw-primary"
              disabled={!!busy}
              onClick={() =>
                void onGitAction(
                  existingBranch
                    ? { action: 'switch-branch', branch: suggested }
                    : { action: 'create-branch', branch: suggested, checkout: true },
                )
              }
            >
              <GitBranch size={13} aria-hidden="true" />
              {existingBranch ? `切换至已有分支 ${suggested}` : `一键创建并切至 ${suggested}`}
            </button>
          )}
          <button type="button" className="lcw-btn lcw-small" onClick={() => copy(command, '分支命令')}>
            <Copy size={13} aria-hidden="true" />复制命令
          </button>
        </div>
      </div>
    )}

    <div className="lcw-actions">
      {canMutateGit && onEnterTaskMode && (!onSuggestedBranch || hasRemotePrefill) && (
        <button
          type="button"
          className="lcw-btn lcw-primary"
          disabled={!!busy}
          onClick={() => void onEnterTaskMode(task)}
        >
          <GitBranch size={14} aria-hidden="true" />
          {!onSuggestedBranch && hasRemotePrefill
            ? '一键切分支并填入调查测试命令'
            : hasRemotePrefill
              ? '一键填入远端调查验证命令'
              : '一键进入接单分支工作态'}
        </button>
      )}
      <Link href="/chat?bridge=1" className="lcw-btn">
        携此 Issue 进入智能体开发台<ArrowUpRight size={14} aria-hidden="true" />
      </Link>
      {task.issueUrl && (
        <a href={task.issueUrl} target="_blank" rel="noopener noreferrer" className="lcw-btn">
          查看远端原帖<ArrowUpRight size={14} aria-hidden="true" />
        </a>
      )}
      <button type="button" className="lcw-btn lcw-plain" disabled={!!busy} onClick={onClose}>
        {busy === 'close' ? '正在关闭…' : '关闭挂起'}
      </button>
    </div>
  </article>;
}

function RepositoryIdentity({
  workspace,
  tree,
  overview,
  remoteUrl,
  pairingKnown,
  busy,
  copy,
  onGitAction,
  onLink,
  onDisconnect,
  onExportPatch,
}: {
  workspace: LocalWorkspaceState;
  tree: LocalWorkingTreeSnapshot | null;
  overview: LocalGitOverview | null;
  remoteUrl?: string;
  pairingKnown: boolean;
  busy: Operation | null;
  copy: CopyText;
  onGitAction: (input: LocalGitActionInput) => Promise<boolean>;
  onLink: () => void;
  onDisconnect: () => void;
  onExportPatch?: () => void;
}) {
  const remote = workspace.detectedRemoteUrl;
  const linked = pairingKnown && !!remote && normalizeRepositoryKey(remote) === normalizeRepositoryKey(remoteUrl);
  const snapshot = isCliSnapshotWorkspace(workspace);
  const syncedAt = new Date(workspace.updatedAt);
  const hasChanges = Boolean(tree && !tree.clean);

  return <section className="lcw-card lcw-identity" aria-label={snapshot ? 'CLI 远程同步快照工作区' : '本地仓库身份'}>
    <header className="lcw-repo">
      <span className="lcw-mark" aria-hidden="true"><FolderGit2 size={24} /></span>
      <div>{snapshot && <span className="lcw-kicker"><Terminal size={13} aria-hidden="true" />CLI 远程同步快照工作区</span>}
        <h2>{workspace.fullName || workspace.repoName}</h2>
        {snapshot ? Number.isFinite(syncedAt.valueOf()) && <p className="lcw-sync-time">最近同步 <time dateTime={workspace.updatedAt}>{syncedAt.toLocaleString('zh-CN', { hour12: false })}</time></p>
          : <button className="lcw-path" title="复制仓库绝对路径" aria-label={`复制仓库绝对路径 ${workspace.rootPath}`}
            onClick={() => copy(workspace.rootPath, '仓库路径')}><code>{workspace.rootPath}</code><Copy size={13} aria-hidden="true" /></button>}
        {workspace.resolvedFromSubdir && <p className="lcw-subdir-hint">已从所选子目录自动向上定位至 Git 仓库根目录。</p>}
      </div>
      {tree && <span className="lcw-badge" data-tone={tree.clean ? 'success' : 'warning'}>
        {tree.clean ? <><Check size={12} aria-hidden="true" />工作树干净</> : `${tree.files.length} 个变更文件`}
      </span>}
      <div className="lcw-identity-actions">
        {!snapshot && hasChanges && (
          <Link href="/studio?panel=explore&diffBlast=1" className="lcw-btn lcw-small" title="在 3D 架构沙盘透视未提交改动波及的模块与接口">
            <Network size={14} aria-hidden="true" />3D 改动影响面
          </Link>
        )}
        {!snapshot && hasChanges && onExportPatch && (
          <button type="button" className="lcw-btn lcw-small" disabled={!!busy} onClick={onExportPatch}>
            <Download size={14} aria-hidden="true" />{busy === 'export-patch' ? '正在打包…' : '导出 .patch'}
          </button>
        )}
        {!snapshot && <Link href="/audit?zone=local" className="lcw-btn lcw-small">
          <ShieldCheck size={14} aria-hidden="true" />本地合规体检
        </Link>}
        <button type="button" className="lcw-btn lcw-small lcw-disconnect-inline" disabled={!!busy} onClick={onDisconnect} title="断开当前挂载的本机目录（不影响磁盘文件）">
          <Unplug size={13} aria-hidden="true" />{busy === 'disconnect' ? '断开中…' : '断开'}
        </button>
      </div>
    </header>

    {!snapshot && overview && (
      <div className="lcw-identity-toolbar">
        <BranchStashToolbar
          overview={overview}
          hasDirtyChanges={hasChanges}
          busy={!!busy}
          onGitAction={onGitAction}
        />
      </div>
    )}

    <dl className="lcw-facts" data-snapshot={snapshot}>
      <div><dt><GitBranch size={13} aria-hidden="true" />当前分支</dt><dd>{workspace.branch || '—'}</dd></div>
      <div><dt><GitCommitHorizontal size={13} aria-hidden="true" />HEAD SHA</dt><dd title={workspace.headSha}>{(snapshot ? workspace.headSha : workspace.headSha?.slice(0, 8)) || '—'}</dd></div>
      {!snapshot && <><div><dt><ArrowUp size={13} aria-hidden="true" />领先上游</dt><dd>{tree?.ahead ?? '—'}</dd></div>
        <div><dt><ArrowDown size={13} aria-hidden="true" />落后上游</dt><dd>{tree?.behind ?? '—'}</dd></div></>}
    </dl>
    <div className="lcw-radar">
      <span className="lcw-dot" data-linked={linked} aria-hidden="true" />
      <strong>{!remote ? '未识别 GitHub / Gitee 远端' : !pairingKnown ? '远端配对状态待确认' : linked ? '已与远端协同分区配对' : '已识别 Git 远端，尚未配对'}</strong>
      {remote && <code>{workspace.detectedRemoteName ? `${workspace.detectedRemoteName} · ` : ''}{remote}</code>}
      {linked ? <Link className="lcw-btn lcw-small" href="/improvements">前往远端草稿箱<ArrowUpRight size={13} aria-hidden="true" /></Link>
        : remote && <button className="lcw-btn lcw-small" disabled={!!busy || !pairingKnown} onClick={onLink}>
          <Link2 size={13} aria-hidden="true" />{busy === 'link' ? '正在关联…' : '一键同步关联至远端分区'}
        </button>}
    </div>
  </section>;
}

function InspectionDeck({
  tree,
  pulse,
  pulseFailed,
  pulseLoading,
  onRetryPulse,
  workspaceRevision,
  overview,
  resyncing,
  path,
  loading,
  error,
  busy,
  task,
  reviewHref,
  runtimeKind,
  externalInjectedCommands,
  externalInjectedFailureSignal,
  copy,
  onFocus,
  onRefreshTree,
  onResyncIndex,
  onGitAction,
  onPromote,
  onPromoteCommit,
  onExportPatch,
  onDownloadRawPatch,
  onNotify,
}: {
  tree: LocalWorkingTreeSnapshot;
  pulse: LocalCockpitPulse | null;
  pulseFailed: boolean;
  pulseLoading: boolean;
  onRetryPulse: () => void;
  workspaceRevision: number;
  overview: LocalGitOverview | null;
  resyncing: boolean;
  path: string;
  loading: boolean;
  error: string;
  busy: Operation | null;
  task?: WorkspaceBridgeTask;
  reviewHref?: string;
  runtimeKind?: Runtime['kind'];
  externalInjectedCommands?: string[] | null;
  externalInjectedFailureSignal?: string | null;
  copy: CopyText;
  onFocus: (path: string) => void;
  onRefreshTree: () => void;
  onResyncIndex: () => void;
  onGitAction: (input: LocalGitActionInput) => Promise<boolean>;
  onPromote: (input: PromoteLocalChangesInput) => Promise<boolean>;
  onPromoteCommit?: (commitSha: string, subject: string) => Promise<boolean>;
  onExportPatch: (paths?: string[]) => void;
  onDownloadRawPatch: (filename: string, patchContent: string, summary: string) => void;
  onNotify: (text: string, tone?: 'success' | 'error') => void;
}) {
  const router = useRouter();
  const [viewMode, setViewMode] = useState<InspectorViewMode>('worktree');
  const [selection, setSelection] = useState<string[]>([]);
  const [verificationEvidence, setVerificationEvidence] = useState<LocalVerificationEvidence>({
    latestRecord: null,
    verifyFingerprintMatched: false,
    blockingRegressedVerify: null,
  });
  const [injectedTestCommands, setInjectedTestCommands] = useState<string[] | null>(null);
  const [injectedFailureSignal, setInjectedFailureSignal] = useState<string | null>(null);
  const [provenanceOpen, setProvenanceOpen] = useState(false);
  const tabBaseId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (externalInjectedCommands?.length) {
      setInjectedTestCommands(externalInjectedCommands);
    }
  }, [externalInjectedCommands]);

  useEffect(() => {
    if (externalInjectedFailureSignal !== undefined && externalInjectedFailureSignal !== null) {
      setInjectedFailureSignal(externalInjectedFailureSignal);
    }
  }, [externalInjectedFailureSignal]);

  const canMutateLocal = runtimeKind !== 'remote';
  const paths = selection.filter(selected => tree.files.some(file => file.bridgeable && file.path === selected));
  const target = tree.workspace.detectedRemoteUrl || '';
  const issue = task && (!target || normalizeRepositoryKey(task.remoteRepoUrl) === normalizeRepositoryKey(target)) ? task : undefined;
  const matchingVerify = verificationEvidence.verifyFingerprintMatched
    ? verificationEvidence.latestRecord
    : null;
  const gateBlocked = Boolean(pulse && pulse.engineeringGate.blockerCount > 0);
  const impactedPaths = pulse?.blastRadius
    ? [...pulse.blastRadius.directDependents, ...pulse.blastRadius.transitiveDependents]
    : [];

  useEffect(() => {
    setSelection(previous => {
      const current = previous.filter(selected => tree.files.some(file => file.bridgeable && file.path === selected));
      return current.length === previous.length ? previous : current;
    });
  }, [tree.files]);

  function toggle(filePath: string) {
    setSelection(previous => {
      if (previous.includes(filePath)) return previous.filter(item => item !== filePath);
      return previous.length < BRIDGE_MAX_FILES ? [...previous, filePath] : previous;
    });
  }

  function selectAllBridgeable() {
    setSelection(tree.files.filter(f => f.bridgeable).slice(0, BRIDGE_MAX_FILES).map(f => f.path));
  }

  function handleApplyRecommendedTests(testFiles: string[]) {
    const cmds = testFiles.map(inferRunnerCommandForTestFile);
    setInjectedTestCommands(cmds);
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    document.getElementById('lcw-paired-verify-section')?.scrollIntoView({ behavior, block: 'nearest' });
    onNotify(`已将 ${cmds.length} 个关联测试命令填入下方双版验证舱。`, 'success');
  }

  function handleApplyDirectCommands(commands: string[], sourceLabel: string) {
    if (!commands.length) return;
    setInjectedTestCommands([...commands]);
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    document.getElementById('lcw-paired-verify-section')?.scrollIntoView({ behavior, block: 'nearest' });
    onNotify(`已将 ${commands.length} 条${sourceLabel}填入下方双版验证舱。`, 'success');
  }

  function handleSendWorktreeToChat() {
    const scopePaths = paths.length > 0 ? paths : tree.files.slice(0, 8).map(f => f.path);
    stageChatHandoff({
      posture: 'code-review',
      attachedFile: path || scopePaths[0],
      prompt: [
        `请结合当前本地工作树（分支 ${tree.workspace.branch}，HEAD ${tree.workspace.headSha.slice(0, 8)}）的未提交改动协助审查与优化：`,
        `涉及变更文件：${scopePaths.join('、')}`,
        issue ? `关联远端 Issue #${issue.externalIssueIdent || issue.issueNumber}：${issue.issueTitle}` : '',
        '请重点核查边界条件、潜在回归风险与需要补充的回归测试。',
      ].filter(Boolean).join('\n'),
    });
    router.push('/chat?handoff=1&zone=local');
  }

  function handleInspectorTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const available: InspectorViewMode[] = canMutateLocal ? ['worktree', 'commits'] : ['worktree'];
    const current = available.indexOf(viewMode);
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? available.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + available.length) % available.length;
    const next = available[nextIndex];
    setViewMode(next);
    requestAnimationFrame(() => tabRefs.current[nextIndex]?.focus());
  }

  const inspectedTime = new Date(tree.inspectedAt);
  return <>
    {tree.warnings.map((warning, index) => <p className="lcw-notice" data-tone="warning" key={index}>{warning}</p>)}

    {canMutateLocal && (
      <CockpitPulseStrip
        pulse={pulse}
        pulseFailed={pulseFailed}
        pulseLoading={pulseLoading}
        onRetryPulse={onRetryPulse}
        resyncing={resyncing}
        onResyncIndex={onResyncIndex}
        onFocusFile={targetPath => {
          setViewMode('worktree');
          onFocus(targetPath);
        }}
        onApplyRecommendedTests={handleApplyRecommendedTests}
        onApplyCiCommands={commands => handleApplyDirectCommands(commands, ' CI 同款测试命令')}
      />
    )}

    <header className="lcw-section-head lcw-inspector-topbar">
      <div className="lcw-mode-segmented" role="tablist" aria-label="本地检视模式" onKeyDown={handleInspectorTabKeyDown}>
        <button
          ref={element => { tabRefs.current[0] = element; }}
          type="button"
          role="tab"
          id={`${tabBaseId}-worktree-tab`}
          aria-controls={`${tabBaseId}-worktree-panel`}
          aria-selected={viewMode === 'worktree'}
          tabIndex={viewMode === 'worktree' ? 0 : -1}
          onClick={() => setViewMode('worktree')}
        >
          <GitCompareArrows size={14} aria-hidden="true" />
          <span>未提交工作树</span>
          <span className="lcw-pill-num">{tree.files.length}</span>
        </button>
        {canMutateLocal && (
          <button
            ref={element => { tabRefs.current[1] = element; }}
            type="button"
            role="tab"
            id={`${tabBaseId}-commits-tab`}
            aria-controls={`${tabBaseId}-commits-panel`}
            aria-selected={viewMode === 'commits'}
            tabIndex={viewMode === 'commits' ? 0 : -1}
            onClick={() => setViewMode('commits')}
          >
            <History size={14} aria-hidden="true" />
            <span>近期本地提交</span>
            {tree.ahead > 0 && <span className="lcw-pill-num is-accent">{tree.ahead} 待推</span>}
          </button>
        )}
      </div>
      <div className="lcw-topbar-right">
        {canMutateLocal && !tree.clean && (
          <button type="button" className="lcw-btn lcw-small" onClick={() => setProvenanceOpen(true)}>
            <FileCheck2 size={13} aria-hidden="true" />可信溯源单 / PR 模板
          </button>
        )}
        {!Number.isNaN(inspectedTime.valueOf()) && (
          <small>上次读取 <time dateTime={tree.inspectedAt}>{inspectedTime.toLocaleTimeString('zh-CN', { hour12: false })}</time></small>
        )}
      </div>
    </header>

    {viewMode === 'worktree' ? (
      <div id={`${tabBaseId}-worktree-panel`} role="tabpanel" aria-labelledby={`${tabBaseId}-worktree-tab`} tabIndex={0}>
        <div className="lcw-card lcw-inspector">
        <ChangeList
          files={tree.files}
          aheadCount={tree.ahead}
          path={path}
          paths={paths}
          issuePaths={issue?.relatedPaths}
          impactedPaths={impactedPaths}
          locked={!!busy}
          canMutateGit={canMutateLocal}
          onFocus={onFocus}
          onToggle={toggle}
          onSelectAllBridgeable={selectAllBridgeable}
          onClearSelection={() => setSelection([])}
          onGitAction={onGitAction}
          onSwitchToCommits={() => setViewMode('commits')}
          onSendContextToChat={handleSendWorktreeToChat}
        />
        <FilePreview
          tree={tree}
          path={path}
          loading={loading}
          error={error}
          canQuickFix={canMutateLocal}
          gitBusy={!!busy}
          onGitAction={onGitAction}
          onRefreshAfterFix={onRefreshTree}
          onNotify={onNotify}
        />
        </div>
      </div>
    ) : (
      <div id={`${tabBaseId}-commits-panel`} role="tabpanel" aria-labelledby={`${tabBaseId}-commits-tab`} tabIndex={0}>
        <CommitTimelineDeck
          rootPath={tree.workspace.rootPath}
          headSha={tree.workspace.headSha}
          mounted={Boolean(tree.workspace && !isCliSnapshotWorkspace(tree.workspace))}
          renderDiff={(diff, truncated) => <UnifiedDiff diff={diff} truncated={truncated} />}
          onDownloadPatch={onDownloadRawPatch}
          onPromoteCommit={canMutateLocal ? onPromoteCommit : undefined}
          promotingCommit={busy === 'promote'}
        />
      </div>
    )}

    {canMutateLocal && (
      <MaintainerReviewPanel
        rootPath={tree.workspace.rootPath}
        clean={tree.clean}
        selectedPaths={paths}
        canMutateLocal={canMutateLocal}
        onFocusFile={targetPath => {
          setViewMode('worktree');
          onFocus(targetPath);
        }}
        onRefreshAfterWrite={onRefreshTree}
        onInjectTestCommand={command => handleApplyDirectCommands([command], '补测推荐命令')}
        onNotify={onNotify}
      />
    )}

    {canMutateLocal && (
      <LocalPairedVerificationDeck
        tree={tree}
        workspaceRevision={workspaceRevision}
        selectedPaths={paths}
        injectedTestCommands={injectedTestCommands}
        injectedFailureSignal={injectedFailureSignal}
        onFocusFile={targetPath => {
          setViewMode('worktree');
          onFocus(targetPath);
        }}
        onEvidenceChange={setVerificationEvidence}
        onNotify={onNotify}
      />
    )}

    <DeliveryCockpit
      tree={tree}
      selectedPaths={paths}
      task={issue}
      contributionContract={pulse?.contributionContract}
      matchingVerify={matchingVerify}
      verifyFingerprintMatched={verificationEvidence.verifyFingerprintMatched}
      blockingRegressedVerify={verificationEvidence.blockingRegressedVerify}
      gateBlocked={gateBlocked}
      gateUnknown={canMutateLocal && pulseFailed}
      identity={overview?.identity ?? pulse?.gitIdentity}
      reviewHref={reviewHref}
      busy={!!busy}
      loading={loading}
      error={error}
      copy={copy}
      onSelectPaths={nextPaths => setSelection(nextPaths.slice(0, BRIDGE_MAX_FILES))}
      onOpenProvenance={canMutateLocal ? () => setProvenanceOpen(true) : undefined}
      onGitAction={onGitAction}
      onPromote={async input => {
        const delivered = await onPromote(input);
        if (delivered) setSelection([]);
        return delivered;
      }}
      onExportPatch={onExportPatch}
      onNotify={onNotify}
      onCommittedSwitchTimeline={() => {
        setSelection([]);
        setViewMode('commits');
      }}
    />

    {canMutateLocal && (
      <ProvenanceDrawer
        open={provenanceOpen}
        repoName={tree.workspace.repoName}
        selectedPaths={paths}
        localVerificationId={matchingVerify?.id}
        onClose={() => setProvenanceOpen(false)}
        onCopy={copy}
        onNotify={onNotify}
      />
    )}
  </>;
}

export function LocalWorkspaceView({ onNotify, onOpenProjectModal }: {
  onNotify?: (message: string) => void; onOpenProjectModal?: () => void;
}) {
  const { data: workbench, error: workbenchError, refresh: refreshWorkbench } = useWorkbench();
  const { state, read, accept, notifyWorkbench } = useLocalTree();
  const { workspace, tree, recentWorkspaces, loading, path, error } = state;
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [switching, setSwitching] = useState(false);
  const [busy, setBusy] = useState<Operation | null>(null);
  const [gitOverview, setGitOverview] = useState<LocalGitOverview | null>(null);
  const [pulse, setPulse] = useState<LocalCockpitPulse | null>(null);
  const [pulseFailed, setPulseFailed] = useState(false);
  const [pulseLoading, setPulseLoading] = useState(false);
  const [taskInjectedCommands, setTaskInjectedCommands] = useState<string[] | null>(null);
  const [taskInjectedFailureSignal, setTaskInjectedFailureSignal] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: 'success' | 'error'; reviewHref?: string } | null>(null);
  const lock = useRef(false);
  const extrasAbortRef = useRef<AbortController | null>(null);
  const switchButton = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const task = workbench?.activeBridge?.status === 'active' ? workbench.activeBridge : undefined;
  const snapshot = tree === null && isCliSnapshotWorkspace(workspace);
  const rootPath = workspace?.rootPath;
  const headSha = workspace?.headSha;
  const runtimeKind = runtime?.kind;

  useEffect(() => {
    const { hostname, origin } = window.location;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    setRuntime({ kind: window.repocareDesktop?.isDesktop === true ? 'desktop' : loopback ? 'loopback' : 'remote', origin });
  }, []);

  const loadCockpitExtras = useCallback(async () => {
    extrasAbortRef.current?.abort();
    const controller = new AbortController();
    extrasAbortRef.current = controller;
    const { signal } = controller;
    if (!rootPath || snapshot || runtimeKind === 'remote') {
      setGitOverview(null);
      setPulse(null);
      setPulseFailed(false);
      setPulseLoading(false);
      return;
    }
    setPulseLoading(true);
    setPulseFailed(false);
    try {
      const [gitResult, pulseResult] = await Promise.allSettled([
        fetch(`${LOCAL_GIT}?root=${encodeURIComponent(rootPath)}&head=${encodeURIComponent(headSha ?? '')}`, { cache: 'no-store', signal }),
        fetch(`${LOCAL_PULSE}?root=${encodeURIComponent(rootPath)}&head=${encodeURIComponent(headSha ?? '')}`, { cache: 'no-store', signal }),
      ]);
      if (signal.aborted) return;
      if (gitResult.status === 'fulfilled') {
        const value = await gitResult.value.json().catch(() => null);
        if (gitResult.value.ok && value && 'overview' in value) setGitOverview(value.overview as LocalGitOverview | null);
        else setGitOverview(null);
      } else {
        setGitOverview(null);
      }
      if (pulseResult.status !== 'fulfilled') throw pulseResult.reason;
      const pulseResponse = pulseResult.value;
      const pulseValue = await pulseResponse.json().catch(() => null);
      if (!pulseResponse.ok || !pulseValue || !('pulse' in pulseValue)) {
        throw new Error(pulseValue?.error || `读取提交前工程门禁失败（HTTP ${pulseResponse.status}）。`);
      }
      setPulse(pulseValue.pulse as LocalCockpitPulse | null);
      setPulseFailed(false);
    } catch {
      if (signal.aborted) return;
      setPulse(null);
      setPulseFailed(true);
    }
    finally {
      if (!signal.aborted) setPulseLoading(false);
      if (extrasAbortRef.current === controller) extrasAbortRef.current = null;
    }
  }, [headSha, rootPath, runtimeKind, snapshot]);

  useEffect(() => {
    setGitOverview(null);
    setPulse(null);
    setPulseFailed(false);
    setPulseLoading(false);
    extrasAbortRef.current?.abort();
  }, [rootPath]);

  useEffect(() => {
    void loadCockpitExtras();
    return () => extrasAbortRef.current?.abort();
  }, [loadCockpitExtras]);

  function announce(text: string, tone: 'success' | 'error' = 'success', reviewHref?: string) {
    setNotice({ text, tone, reviewHref });
    onNotify?.(text);
  }
  async function run(operation: Operation, action: () => Promise<void>) {
    if (lock.current) return false;
    lock.current = true;
    setBusy(operation);
    setNotice(null);
    try {
      await action();
      return true;
    } catch (cause) {
      announce(errorText(cause), 'error');
      return false;
    } finally {
      lock.current = false;
      setBusy(null);
    }
  }
  async function copy(value: string, label: string) {
    try {
      if (window.repocareDesktop?.isDesktop === true) {
        if (!await window.repocareDesktop.copyText(value)) throw new Error();
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else if (!copyViaSelection(value)) throw new Error();
      announce(`${label}已复制。`);
    } catch { announce('复制失败，可选中文字手动复制。', 'error'); }
  }
  function connected(result: LocalResponse) {
    if (!result.workspace) throw new Error(result.error || '未能连接本机目录。');
    extrasAbortRef.current?.abort();
    setGitOverview(null);
    setPulse(null);
    setPulseFailed(false);
    accept(result);
    setSwitching(false);
    notifyWorkbench();
    const subdirHint = result.workspace.resolvedFromSubdir ? '（已自动定位至 Git 根目录）' : '';
    announce(`已连接${runtime?.kind === 'remote' ? '服务端' : '本机'}仓库 ${result.workspace.fullName}${subdirHint}。`);
    requestAnimationFrame(() => switchButton.current?.focus());
  }
  async function mount(directory: string) {
    const result = await api<LocalResponse>(LOCAL, { directory });
    connected(result);
  }
  async function disconnect() {
    await run('disconnect', async () => {
      const result = await api<LocalResponse>(LOCAL, {}, 'DELETE');
      accept({ workspace: null, tree: null, recentWorkspaces: result.recentWorkspaces });
      setGitOverview(null);
      setPulse(null);
      setPulseFailed(false);
      setPulseLoading(false);
      extrasAbortRef.current?.abort();
      setSwitching(false);
      notifyWorkbench();
      await refreshWorkbench();
      announce('已断开当前本机目录连接（原磁盘文件未受任何改动）。');
    });
  }
  async function handleGitAction(input: LocalGitActionInput) {
    return run('git-op', async () => {
      const res = await api<{
        actionResult: LocalGitActionResult;
        workspace: LocalWorkspaceState;
        tree: LocalWorkingTreeSnapshot;
        overview: LocalGitOverview;
      }>(LOCAL_GIT, input);
      accept({ workspace: res.workspace, tree: res.tree }, path);
      setGitOverview(res.overview);
      notifyWorkbench();
      void loadCockpitExtras();
      void refreshWorkbench();
      announce(res.actionResult.summary, 'success');
    });
  }
  function handleResyncIndex() {
    void run('resync', async () => {
      const { resync } = await api<{ resync: LocalIndexResyncResult }>(LOCAL_PULSE, { action: 'resync-index' });
      setPulse(resync.pulse);
      setPulseFailed(false);
      setPulseLoading(false);
      notifyWorkbench();
      await refreshWorkbench();
      announce(`已重新同步 ${resync.importedFiles} 个磁盘源码文件至代码台与 RAG 分析索引。`, 'success');
    });
  }
  function exportPatch(selectedPaths?: string[]) {
    void run('export-patch', async () => {
      const { bundle } = await api<{ bundle: LocalPatchBundleResult }>(LOCAL, {
        action: 'export-patch',
        ...(selectedPaths?.length ? { paths: selectedPaths } : {}),
      });
      const safeName = (bundle.repoName || 'repo').replace(/[^A-Za-z0-9_.-]/g, '-');
      downloadTextFile(`${safeName}-${bundle.headSha.slice(0, 7)}.patch`, bundle.patch);
      announce(`已导出包含 ${bundle.fileCount} 个文件的标准 git apply 补丁包（SHA-256: ${bundle.patchSha256.slice(0, 12)}…）。`);
    });
  }
  async function pickDirectory() {
    if (window.repocareDesktop?.isDesktop !== true) return;
    const picked: DesktopImportRepoResult = await window.repocareDesktop.pickAndImportLocalRepo();
    if (picked.canceled) return;
    if (picked.error) throw new Error(picked.error);
    const current = await api<LocalResponse>(LOCAL);
    if (current.workspace && (current.workspace.rootPath === picked.directory
      || (picked.auditRunId && picked.auditRunId === current.workspace.latestAuditRunId))) connected(current);
    else if (picked.directory) await mount(picked.directory);
    else throw new Error('桌面端未返回目录，请输入仓库绝对路径连接。');
  }
  function linkRemote() {
    if (!workspace?.detectedRemoteUrl) return;
    const { detectedRemoteUrl: repoUrl, branch } = workspace;
    void run('link', async () => {
      const result = await api<{ remoteProject?: { repoUrl: string } }>(BRIDGE, { action: 'link-remote', repoUrl, branch });
      if (normalizeRepositoryKey(result.remoteProject?.repoUrl) !== normalizeRepositoryKey(repoUrl)) throw new Error('未能确认关联结果，请重新读取协同状态。');
      notifyWorkbench();
      announce('已关联至远端协同分区。');
    });
  }
  function closeBridge() {
    void run('close', async () => {
      const result = await api<{ bridge?: WorkspaceBridgeTask | null }>(BRIDGE, {}, 'DELETE');
      if (result.bridge !== null) throw new Error('未能确认挂起任务已关闭，请重新读取协同状态。');
      notifyWorkbench();
      announce('已关闭挂起 Issue。');
    });
  }
  function promote(input: PromoteLocalChangesInput) {
    return run('promote', async () => {
      const { result } = await api<{ result: PromoteLocalChangesResult }>(BRIDGE, { action: 'promote-local', ...input });
      if (!result?.draftIds?.length) throw new Error('服务未返回已创建的草稿记录，请刷新草稿箱核对。');
      notifyWorkbench();
      const warnings = result.warnings?.join(' ') || '';
      const reviewHref = `/improvements?draft=${encodeURIComponent(result.draftIds[0])}`;
      announce(`已将 ${result.draftIds.length} 份受控文件草稿按原子批次转入「草稿与交付」。${warnings}`, 'success', reviewHref);
    });
  }
  function promoteCommit(commitSha: string, subject: string) {
    return run('promote', async () => {
      const { result } = await api<{ result: PromoteLocalChangesResult }>(BRIDGE, {
        action: 'promote-commit',
        commitSha,
        titlePrefix: subject || undefined,
        bridgeTaskId: task?.id,
      });
      if (!result?.draftIds?.length) throw new Error('服务未返回已创建的草稿记录，请刷新草稿箱核对。');
      notifyWorkbench();
      const warnings = result.warnings?.join(' ') || '';
      const reviewHref = `/improvements?draft=${encodeURIComponent(result.draftIds[0])}`;
      announce(`已将本地提交 ${commitSha.slice(0, 8)} 的 ${result.draftIds.length} 份文件草稿按原子批次转入「草稿与交付」。${warnings}`, 'success', reviewHref);
    });
  }

  async function handleEnterTaskMode(activeTask: WorkspaceBridgeTask) {
    const suggested = activeTask.suggestedBranch;
    const onSuggested = Boolean(suggested && workspace?.branch === suggested);
    const existingBranch = Boolean(suggested && gitOverview?.branches.some(b => b.name === suggested));

    if (suggested && !onSuggested) {
      const ok = await handleGitAction(
        existingBranch
          ? { action: 'switch-branch', branch: suggested }
          : { action: 'create-branch', branch: suggested, checkout: true },
      );
      if (!ok) return;
    }

    if (activeTask.prefillTargetCommand) {
      setTaskInjectedCommands([activeTask.prefillTargetCommand]);
    }
    if (activeTask.prefillFailureSignal) {
      setTaskInjectedFailureSignal(activeTask.prefillFailureSignal);
    }
    if (activeTask.prefillTargetCommand || activeTask.prefillFailureSignal) {
      const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
      document.getElementById('lcw-paired-verify-section')?.scrollIntoView({ behavior, block: 'nearest' });
      announce(`已进入 Issue #${activeTask.externalIssueIdent || activeTask.issueNumber} 工作态，并将远端调查测试命令预填至双版对照舱。`, 'success');
    }
  }

  return <div className="lcw">
    <header className="lcw-head">
      <div>
        <span className="lcw-kicker"><Monitor size={14} aria-hidden="true" />本地开发主控台 · Local Dev Cockpit</span>
        <h1>本地工作树与变更安检舱</h1>
      </div>
      <div className="lcw-tools">
        {(workspace || (state.ready && runtime?.kind === 'remote')) && <button className="lcw-btn" disabled={loading || !!busy} onClick={() => { void read(error ? '' : path); void loadCockpitExtras(); void refreshWorkbench(); }}>
          <RefreshCw size={14} aria-hidden="true" />{loading ? '正在读取…' : snapshot || !workspace ? '刷新同步快照' : '刷新工作树'}
        </button>}
        {workspace && <button ref={switchButton} className="lcw-btn" aria-expanded={switching} aria-controls={switching ? panelId : undefined}
          disabled={!!busy} onClick={() => { setNotice(null); setSwitching(previous => !previous); }}>
          <FolderOpen size={14} aria-hidden="true" />{switching ? '收起连接面板' : runtime?.kind === 'remote' ? '连接其他工作树' : '切换本地目录'}
        </button>}
        <Link className="lcw-btn lcw-zone-flip-link" href={WORKSPACE_ZONE_META.remote.defaultHref} aria-keyshortcuts="Alt+2">
          <ArrowLeftRight size={15} aria-hidden="true" />
          <span>切至{WORKSPACE_ZONE_META.remote.shortLabel}空间</span>
          <kbd aria-hidden="true">{WORKSPACE_ZONE_META.remote.shortcut}</kbd>
        </Link>
      </div>
    </header>
    {notice && <p className="lcw-notice" data-tone={notice.tone} role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.text}</p>}
    {workbenchError && <div className="lcw-notice" data-tone="error" role="alert">协同分区状态读取失败。{workbenchError}
      <button className="lcw-btn lcw-small" onClick={() => void refreshWorkbench()}>重读协同状态</button>
    </div>}
    {error && <div className="lcw-notice" data-tone="error" role="alert">
      <span>{error}</span>
      <div className="lcw-actions">
        <button className="lcw-btn lcw-small" disabled={loading || !!busy} onClick={() => void read('')}>重新读取工作树</button>
        {workspace && <button className="lcw-btn lcw-small" disabled={!!busy} onClick={() => void disconnect()}>
          <Unplug size={13} aria-hidden="true" />断开失效目录
        </button>}
      </div>
    </div>}
    {runtime && ((!workspace && state.ready) || switching) && (
      <DirectoryPanel
        id={panelId}
        switching={!!workspace && switching}
        busy={busy}
        runtime={runtime}
        recentWorkspaces={recentWorkspaces}
        currentRootPath={workspace?.rootPath}
        copy={copy}
        onConnect={directory => void run('connect', () => mount(directory))}
        onPick={() => void run('pick', pickDirectory)}
        onOpenProjectModal={onOpenProjectModal}
      />
    )}
    {workspace && (
      <RepositoryIdentity
        workspace={workspace}
        tree={tree}
        overview={gitOverview}
        remoteUrl={workbench?.remoteProject?.repoUrl}
        pairingKnown={!!workbench && !workbenchError}
        busy={busy}
        copy={copy}
        onGitAction={handleGitAction}
        onLink={linkRemote}
        onDisconnect={() => void disconnect()}
        onExportPatch={() => exportPatch()}
      />
    )}
    {snapshot && <section className="lcw-card lcw-snapshot-tools">
      <h2>使用已同步的快照</h2>
      <nav className="lcw-actions" aria-label="快照工作区入口">
        <Link href="/chat" className="lcw-btn lcw-primary">智能体开发台<ArrowUpRight size={14} aria-hidden="true" /></Link>
        <Link href="/studio" className="lcw-btn">3D 架构与代码审查<ArrowUpRight size={14} aria-hidden="true" /></Link>
        <Link href="/audit?zone=local" className="lcw-btn">本地合规体检报告<ArrowUpRight size={14} aria-hidden="true" /></Link>
      </nav>
      {!(switching && runtime?.kind === 'remote') && <div className="lcw-snapshot-update">
        <h3><Terminal size={15} aria-hidden="true" />从本机终端更新</h3>
        <p>此处展示上次同步的版本。在本机仓库目录执行相应命令，再刷新工作区。</p>
        <RepoCommands copy={copy} />
      </div>}
    </section>}
    {task && (
      <IssueBanner
        task={task}
        currentBranch={workspace?.branch}
        overview={gitOverview}
        canMutateGit={Boolean(workspace && !snapshot && runtime?.kind !== 'remote')}
        busy={busy}
        copy={copy}
        onGitAction={handleGitAction}
        onEnterTaskMode={handleEnterTaskMode}
        onFocusFile={focusPath => void read(focusPath, { previewOnly: true })}
        onClose={closeBridge}
      />
    )}
    {!state.ready && <div className="lcw-card lcw-placeholder" role="status"><FolderGit2 aria-hidden="true" /><strong>正在读取本地工作树…</strong></div>}
    {tree && workspace && (
      <InspectionDeck
        key={workspace.rootPath}
        tree={tree}
        pulse={pulse}
        pulseFailed={pulseFailed}
        pulseLoading={pulseLoading}
        onRetryPulse={() => void loadCockpitExtras()}
        workspaceRevision={state.workspaceRevision}
        overview={gitOverview}
        resyncing={busy === 'resync'}
        path={path}
        loading={loading}
        error={error}
        busy={busy}
        task={task}
        reviewHref={notice?.reviewHref}
        runtimeKind={runtime?.kind}
        externalInjectedCommands={taskInjectedCommands}
        externalInjectedFailureSignal={taskInjectedFailureSignal}
        copy={copy}
        onFocus={focus => void read(focus, { previewOnly: true })}
        onRefreshTree={() => {
          void read(path);
          void loadCockpitExtras();
          notifyWorkbench();
        }}
        onResyncIndex={handleResyncIndex}
        onGitAction={handleGitAction}
        onPromote={promote}
        onPromoteCommit={promoteCommit}
        onExportPatch={exportPatch}
        onDownloadRawPatch={(filename, patchContent, summary) => {
          downloadTextFile(filename, patchContent);
          announce(summary, 'success');
        }}
        onNotify={(msg, tone) => announce(msg, tone)}
      />
    )}
  </div>;
}
