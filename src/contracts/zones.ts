import type { SecurityGuardReport } from './studio';
export type {
  AiContributionProvenance,
  DiffBlastRadiusReport,
  LocalBranchSummary,
  LocalCockpitPulse,
  LocalCommandExecutionStep,
  LocalCommitDraftInput,
  LocalCommitDraftResult,
  LocalCommitFileChange,
  LocalCommitInspection,
  LocalCommitLogEntry,
  LocalCommitSplitGroup,
  LocalCommitSplitPlan,
  LocalContributionContract,
  LocalControlledWriteInput,
  LocalControlledWriteResult,
  LocalEngineeringGateCheckId,
  LocalEngineeringGateItem,
  LocalEngineeringGateReport,
  LocalGateCheckStatus,
  LocalGitActionInput,
  LocalGitActionResult,
  LocalGitIdentityStatus,
  LocalGitOverview,
  LocalIndexFreshness,
  LocalIndexResyncResult,
  LocalPairedVerificationInput,
  LocalPairedVerificationRecord,
  LocalPatchBundleResult,
  LocalPrDescriptionDraft,
  LocalPrDescriptionInput,
  LocalPreReviewCategory,
  LocalPreReviewFinding,
  LocalPreReviewReport,
  LocalQuickFixInput,
  LocalQuickFixResult,
  LocalRegressionDiagnosis,
  LocalStashEntry,
  LocalTestDraftInput,
  LocalTestDraftResult,
  LocalVerificationCandidateCommand,
  LocalVerificationDiscovery,
  LocalVerificationEcosystem,
  LocalVerificationFramework,
  LocalVerificationIsolationMode,
  LocalVerificationPreference,
  LocalWriteAuditEntry,
  RecentLocalWorkspaceEntry,
} from './local-dev';

/** 工作区顶层分区标识：本地开发空间 vs 远端开源协同空间 */
export type WorkspaceZone = 'local' | 'remote';

/** 支持的远端开源代码托管平台 */
export type RemoteProvider = 'github' | 'gitee';

/** 规范化解析后的远端仓库地址元信息 */
export interface ParsedRemoteRepository {
  provider: RemoteProvider;
  owner: string;
  name: string;
  fullName: string;
  url: string;
}

/** 脱敏后的 Gitee 账户连接摘要（供前端展示授权与写权限状态） */
export interface GiteeAccountSummary {
  login: string;
  name: string;
  avatarUrl?: string;
  canWrite: boolean;
  updatedAt: string;
}

/** CLI 远程同步快照的兼容路径前缀（旧版持久化记录兼容用） */
export const CLI_SNAPSHOT_ROOT_PREFIX = '(CLI 远程同步)';

/** 本地开发分区持久化的本机仓库工作区记录 */
export interface LocalWorkspaceState {
  /** 本机真实目录绝对路径 */
  rootPath: string;
  /** 工作区来源：真实本机挂载工作树 vs CLI 远程同步快照 */
  source?: 'mounted' | 'cli-snapshot';
  /** 展示名称（如 owner/repo 或目录名） */
  fullName: string;
  /** 目录短名 */
  repoName: string;
  /** 最近读取的本地分支名 */
  branch: string;
  /** 最近读取的本地 HEAD SHA（40 位十六进制或快照摘要） */
  headSha: string;
  /** 从 .git/config 自动识别出的 GitHub / Gitee 规范化仓库 URL */
  detectedRemoteUrl?: string;
  /** 自动识别出的远端平台类型 */
  detectedProvider?: RemoteProvider;
  /** 自动识别出的远端名称（如 origin / upstream） */
  detectedRemoteName?: string;
  /** 最近一次本地开源合规体检运行 ID */
  latestAuditRunId?: string;
  /** 最近同步时间 */
  updatedAt: string;
  /** 若用户选择了仓库子目录，标记已自动向上定位至 Git 根目录 */
  resolvedFromSubdir?: boolean;
}

/** 统一判断本地工作区记录是否为 CLI 远程同步快照（无宿主机目录） */
export function isCliSnapshotWorkspace(
  workspace?: Pick<LocalWorkspaceState, 'rootPath' | 'source'> | null,
): boolean {
  if (!workspace) return false;
  return workspace.source === 'cli-snapshot' || workspace.rootPath.startsWith(CLI_SNAPSHOT_ROOT_PREFIX);
}

/** 规范化远端仓库 URL 比较键（去除首尾空白、末尾斜杠与 .git 后缀并转小写） */
export function normalizeRepositoryKey(value?: string | null): string {
  return value?.trim().replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase() ?? '';
}

/** 本地 Git 工作树单个变更文件状态 */
export type LocalFileChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface LocalChangedFile {
  /** 仓库内安全相对路径（POSIX 斜杠分隔） */
  path: string;
  /** 重命名前路径（若为 renamed） */
  previousPath?: string;
  /** 变更类型 */
  kind: LocalFileChangeKind;
  /** 是否已进入暂存区（Index） */
  staged: boolean;
  /** 是否在工作树存在未暂存修改 */
  unstaged: boolean;
  /** 当前文件字节大小（已删除文件为 0） */
  size: number;
  /** 是否允许安全文本桥接（非二进制、非符号链接、<= 120KB） */
  bridgeable: boolean;
  /** 若不可桥接，说明具体原因 */
  skipReason?: string;
  /** 相对 HEAD 新增行数 */
  additions?: number;
  /** 相对 HEAD 删除行数 */
  deletions?: number;
  /** 单文件增量 Diff 与存量安全护栏风险摘要 */
  riskSummary?: {
    diffNewCount: number;
    legacyCount: number;
    highestDiffSeverity: 'high' | 'medium' | 'low' | 'clean';
    highestOverallSeverity: 'high' | 'medium' | 'low' | 'clean';
    score: number;
  };
}

/** 本地 Git 工作树实时透视快照 */
export interface LocalWorkingTreeSnapshot {
  workspace: LocalWorkspaceState;
  isGitRepo: boolean;
  clean: boolean;
  ahead: number;
  behind: number;
  remotes: Array<{
    name: string;
    url: string;
    normalizedUrl?: string;
    provider?: RemoteProvider;
  }>;
  files: LocalChangedFile[];
  /** 当前选中文件或全工作区的截断 Unified Diff 预览 */
  diffPreview: string;
  diffTruncated: boolean;
  /** 选中单文件时的详细检查信息 */
  focusedFile?: {
    path: string;
    beforeContent: string;
    afterContent: string;
    diff: string;
    security: SecurityGuardReport;
    /** 暂存区相对 HEAD 的差异（若文件存在已暂存变更） */
    stagedDiff?: string;
    /** 工作树相对暂存区/HEAD 的未暂存差异 */
    unstagedDiff?: string;
    /** 本次变更相对 HEAD 的新增行号集合（1-based） */
    addedLines?: number[];
    /** 位于本次新增行上的新引入风险条数 */
    diffNewFindingCount?: number;
    /** 位于未改动历史行上的存量风险条数 */
    legacyFindingCount?: number;
    /** 当前工作树文件内容的 SHA-256 指纹（用于受控写回并发校验） */
    afterSha256?: string;
  };
  warnings: string[];
  inspectedAt: string;
}

/** 跨区一键双向桥接挂起任务（例如从远端 GitHub/Gitee Issue 拉入本地接单开发） */
export interface WorkspaceBridgeTask {
  id: string;
  direction: 'remote-to-local' | 'local-to-remote';
  provider: RemoteProvider;
  remoteRepoUrl: string;
  remoteFullName: string;
  issueNumber?: number;
  /** Gitee 原始字母数字 Issue 标识（如 I8ABCD），若适用 */
  externalIssueIdent?: string;
  issueTitle?: string;
  issueUrl?: string;
  summaryZh?: string;
  suggestedBranch: string;
  relatedPaths: string[];
  /** 从远端维护调查或复现计划自动带入的建议测试命令 */
  prefillTargetCommand?: string;
  /** 从远端维护调查或复现计划自动带入的预期故障信号 */
  prefillFailureSignal?: string;
  /** 从远端维护调查自动汇总的根因与调查摘要 */
  investigationSummary?: string;
  /** 关联的远端维护调查任务 ID（若存在） */
  sourceTaskId?: string;
  createdAt: string;
  status: 'active' | 'promoted';
}

/** 将本地工作树变更一键桥接转入远端受控草稿箱的请求负载 */
export interface PromoteLocalChangesInput {
  paths: string[];
  targetRepoUrl?: string;
  targetBranch?: string;
  titlePrefix?: string;
  bridgeTaskId?: string;
  /** 可选：关联的本机 HEAD vs 工作树隔离双版同测试对照记录 ID */
  localVerificationId?: string;
  /** 可选：保持远端协同分区当前绑定的项目不被静默覆盖 */
  keepRemoteProject?: boolean;
}

/** 将本地已提交的 Commit（例如轨道 A 刚提交但未推送至上游的提交）一键桥接转入远端受控草稿箱 */
export interface PromoteLocalCommitInput {
  commitSha: string;
  targetRepoUrl?: string;
  targetBranch?: string;
  titlePrefix?: string;
  bridgeTaskId?: string;
  keepRemoteProject?: boolean;
}

/** 本地工作树变更转入远端受控草稿箱的返回结果 */
export interface PromoteLocalChangesResult {
  targetRepoUrl: string;
  provider: RemoteProvider;
  baseSha: string;
  draftIds: string[];
  securityPassed: boolean;
  warnings: string[];
  /** 是否已关联通过的本机隔离双版同测试对照记录 */
  verifiedByLocalPair?: boolean;
}

/** 双域空间轮转方向：切往本地工坊 vs 切往远端社区 */
export type ZoneTransitionDirection = 'to-local' | 'to-remote';

/** 双叠实体卡片切换器的静态展示与快捷键元数据 */
export interface WorkspaceZoneMeta {
  id: WorkspaceZone;
  badge: 'LOCAL' | 'REMOTE';
  label: string;
  shortLabel: string;
  subtitle: string;
  shortcut: string;
  flipShortcut: string;
  defaultHref: '/local' | '/overview';
  tone: 'pine' | 'indigo';
}

export const WORKSPACE_ZONE_META: Record<WorkspaceZone, WorkspaceZoneMeta> = {
  local: {
    id: 'local',
    badge: 'LOCAL',
    label: '本地开发',
    shortLabel: '本地工坊',
    subtitle: '本机 Git 工作树与 AST 安检',
    shortcut: 'Alt + 1',
    flipShortcut: 'Alt + Z',
    defaultHref: '/local',
    tone: 'pine',
  },
  remote: {
    id: 'remote',
    badge: 'REMOTE',
    label: '远端协同',
    shortLabel: '远端社区',
    subtitle: 'GitHub / Gitee 社区与受控交付',
    shortcut: 'Alt + 2',
    flipShortcut: 'Alt + Z',
    defaultHref: '/overview',
    tone: 'indigo',
  },
};

/** 在本地开发分区与远端协同分区之间翻转切换 */
export function flipWorkspaceZone(zone: WorkspaceZone): WorkspaceZone {
  return zone === 'local' ? 'remote' : 'local';
}

/** 根据目标分区推导双层画板与叠卡的空间运动方向 */
export function resolveZoneTransitionDirection(nextZone: WorkspaceZone): ZoneTransitionDirection {
  return nextZone === 'local' ? 'to-local' : 'to-remote';
}

/** 双卡排列模式：随激活分区轮转，或固定本地分区在上。 */
export type SpatialWheelMode = "swap" | "fixed";

/** 空间母轨上、下两张卡片各自对应的分区。 */
export interface SpatialWheelOrder { top: WorkspaceZone; bottom: WorkspaceZone; }

/** 默认将激活分区排在上方；固定模式下本地在上、远端在下。 */
export function resolveSpatialWheelOrder(activeZone: WorkspaceZone, mode: SpatialWheelMode = "swap"): SpatialWheelOrder {
  if (mode === "fixed") {
    return { top: "local", bottom: "remote" };
  }
  return { top: activeZone, bottom: flipWorkspaceZone(activeZone) };
}

/** 生成空间切入铭牌文案，仅在项目名称去除首尾空白后有内容且不含连接占位词时附上名称。 */
export function formatSpatialHudMessage(zone: WorkspaceZone, projectLabel?: string | null): string {
  const message = `已轮转切入 · ${WORKSPACE_ZONE_META[zone].label}空间`;
  const cleanLabel = projectLabel?.trim();
  if (!cleanLabel || cleanLabel.includes("尚未连接") || cleanLabel.includes("连接本机")) {
    return message;
  }
  return `${message} · ${cleanLabel}`;
}
