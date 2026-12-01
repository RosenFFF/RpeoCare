import type { VerificationAssessment, VerificationContext, VerificationEcosystem, VerificationFramework } from './maintenance-verification';
import type { ExtractedApiEndpoint, SecurityGuardReport } from './studio';
import type { RemoteProvider } from './zones';

/**
 * 本地开发空间（Local Zone 2.0）全链路闭环共享契约：
 * 涵盖最近本机仓库记录、受控安全写盘、原子补丁包导出、受控 Git 敏捷操作（分支/暂存/回滚/Stash/提交）、
 * 近期本地 Commit 复盘、多源 Diff 联合爆炸半径、实时工程安全门禁（Pre-PR Gate）、
 * AI × 开源规范融合 Commit 起草与原地风险微补丁快修，以及多语言（Node/Python/Go/Rust）双版同测试对照验证。
 */

/** 本地双版同测试对照支持的语言生态（超集兼容远端验证生态，额外原生支持 Go 与 Rust） */
export type LocalVerificationEcosystem = VerificationEcosystem | 'go' | 'rust';

/** 本地双版同测试对照支持的测试运行器框架 */
export type LocalVerificationFramework = VerificationFramework | 'go-test' | 'cargo-test';

/** 最近连接过的本机 Git 工作区历史条目 */
export interface RecentLocalWorkspaceEntry {
  rootPath: string;
  fullName: string;
  repoName: string;
  branch: string;
  headSha: string;
  detectedRemoteUrl?: string;
  detectedProvider?: RemoteProvider;
  lastOpenedAt: string;
  /** 实时探测目录与 .git 是否仍然存在 */
  exists?: boolean;
}

/** 受控将候选修改或起草文档写回本机 Git 工作树（不自动 git add / commit） */
export interface LocalControlledWriteInput {
  /** 仓库内安全相对路径（POSIX 斜杠分隔） */
  path: string;
  /** 要写入的 UTF-8 文本内容（<= 120 KiB） */
  content: string;
  /** 写入来源，供界面回执与 AI 贡献可信溯源审计追踪 */
  source: 'studio-patch' | 'studio-test' | 'audit-remediation' | 'local-discard' | 'local-quick-fix' | 'local-test-draft';
  /** 若目标文件在工作树已存在，须经用户确认后显式传 true 才允许覆盖 */
  allowOverwrite?: boolean;
  /** 可选乐观锁：读取时的工作树文件 SHA-256，防止覆盖外部编辑器的并发修改 */
  expectedBeforeSha256?: string;
}

/** 受控写回本机工作树的执行结果 */
export interface LocalControlledWriteResult {
  path: string;
  action: 'created' | 'updated';
  bytesWritten: number;
  afterSha256: string;
  diff: string;
  security: SecurityGuardReport;
  writtenAt: string;
}

/** 将多个本机工作树变更打包导出为标准 git apply 原子补丁包 */
export interface LocalPatchBundleResult {
  repoName: string;
  branch: string;
  headSha: string;
  fileCount: number;
  paths: string[];
  patch: string;
  patchSha256: string;
  generatedAt: string;
  securityPassed: boolean;
  diffNewFindingCount: number;
}

/** 本机 Git 提交身份（user.name / user.email）就绪探测状态 */
export interface LocalGitIdentityStatus {
  configured: boolean;
  userName?: string;
  userEmail?: string;
}

/** 本地 Git 分支摘要条目 */
export interface LocalBranchSummary {
  name: string;
  current: boolean;
  headSha: string;
  shortSha: string;
  subject: string;
  committedAt: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
}

/** 本地 Git Stash 贮藏栈条目 */
export interface LocalStashEntry {
  index: number;
  ref: string;
  branch?: string;
  message: string;
  createdAt: string;
}

/** 本地仓库分支、贮藏栈与身份总览 */
export interface LocalGitOverview {
  currentBranch: string;
  headSha: string;
  detached: boolean;
  branches: LocalBranchSummary[];
  stashes: LocalStashEntry[];
  identity: LocalGitIdentityStatus;
}

/** 受控本地 Git 敏捷操作输入（全部强制 shell: false 与 core.hooksPath=NUL） */
export type LocalGitActionInput =
  | { action: 'switch-branch'; branch: string }
  | { action: 'create-branch'; branch: string; fromRef?: string; checkout?: boolean }
  | { action: 'stage-files'; paths?: string[]; all?: boolean }
  | { action: 'unstage-files'; paths?: string[]; all?: boolean }
  | { action: 'discard-files'; paths: string[]; includeUntracked?: boolean }
  | { action: 'stage-hunk'; path: string; hunkPatch: string }
  | { action: 'unstage-hunk'; path: string; hunkPatch: string }
  | { action: 'discard-hunk'; path: string; hunkPatch: string }
  | { action: 'stash-push'; message?: string; includeUntracked?: boolean }
  | { action: 'stash-pop'; index?: number }
  | {
      action: 'commit';
      message: string;
      paths?: string[];
      /** 可选关联的本机双版对照验证记录 ID（服务端将强制校验指纹与回归状态） */
      localVerificationId?: string;
      /** 仅在明确确认跳过非回归类工程门禁阻断时传入，回归硬阻断不可静默绕过 */
      forceOverrideGate?: boolean;
      /** 是否自动附带 DCO 签章（Signed-off-by: user.name <user.email>） */
      signoff?: boolean;
    };

/** 受控本地 Git 敏捷操作回执 */
export interface LocalGitActionResult {
  action: LocalGitActionInput['action'];
  ok: boolean;
  summary: string;
  branch: string;
  headSha: string;
  commitSha?: string;
  /** 不可逆丢弃操作前由 git stash create 生成的恢复快照 SHA（若可创建） */
  recoveryStashSha?: string;
  affectedPaths?: string[];
  completedAt: string;
}

/** 本地近期提交历史条目（支持识别 Ahead 尚未推送至上游的提交） */
export interface LocalCommitLogEntry {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  committedAt: string;
  /** 是否尚未推送至上游远端跟踪分支 */
  unpushed: boolean;
  filesChanged: number;
  additions: number;
  deletions: number;
}

/** 单次本地提交涉及的文件变更摘要 */
export interface LocalCommitFileChange {
  path: string;
  previousPath?: string;
  kind: 'modified' | 'added' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
}

/** 单次本地提交深度复盘快照（含 Unified Diff、AST 安全护栏与可导出补丁） */
export interface LocalCommitInspection {
  commit: LocalCommitLogEntry;
  parentSha?: string;
  files: LocalCommitFileChange[];
  diff: string;
  diffTruncated: boolean;
  security: SecurityGuardReport;
  patch: string;
}

/** 多文件未提交 Git Diff 联合爆炸半径（Live Diff Blast Radius）报告 */
export interface DiffBlastRadiusReport {
  /** 参与架构依赖图计算的本机未提交源码变更路径 */
  changedPaths: string[];
  /** 未提交的非源码文件（如 Markdown / 配置 / 锁文件） */
  nonCodeChangedPaths: string[];
  riskScore: number;
  riskLevel: 'critical' | 'moderate' | 'safe';
  /** 1-Hop 直接引用任一变更文件的上游模块（不含变更文件自身） */
  directDependents: string[];
  /** 2-Hop+ 级联传导波及的上游模块（不含变更文件与 1-Hop 模块） */
  transitiveDependents: string[];
  /** 变更模块直接导入的下游基座模块 */
  downstreamDependencies: string[];
  /** 本次未提交变更触及的跨层逆向依赖边 */
  reverseEdgesTouched: Array<{ from: string; to: string }>;
  /** 受本次未提交改动波及的对外 API 路由端点 */
  affectedEndpoints: ExtractedApiEndpoint[];
  /** 建议优先运行回归验证的仓库内关联测试文件路径 */
  recommendedTestFiles: string[];
  /** 验证焦点与回归关注提示 */
  verificationFocus: string[];
}

/** 本机提交前工程安全门禁（Pre-PR Engineering Gate）单项状态 */
export type LocalGateCheckStatus = 'pass' | 'needs_attention' | 'blocker' | 'unknown';

export type LocalEngineeringGateCheckId =
  | 'gitignore-hygiene'
  | 'sensitive-files'
  | 'lockfile-consistency'
  | 'merge-conflict-markers'
  | 'working-tree-secrets'
  | 'large-binary-guard'
  | 'license-compatibility';

/** 本机提交前工程安全门禁单项结果 */
export interface LocalEngineeringGateItem {
  id: LocalEngineeringGateCheckId;
  title: string;
  status: LocalGateCheckStatus;
  summary: string;
  affectedPaths: string[];
  suggestion?: string;
}

/** 本机提交前工程安全门禁汇总报告 */
export interface LocalEngineeringGateReport {
  inspectedAt: string;
  readyForPr: boolean;
  blockerCount: number;
  attentionCount: number;
  passCount: number;
  items: LocalEngineeringGateItem[];
}

/** 本地 Studio / RAG 分析快照与当前磁盘工作树的新鲜度对齐状态 */
export interface LocalIndexFreshness {
  syncedHeadSha?: string;
  currentHeadSha: string;
  stale: boolean;
  dirtyFileCount: number;
  syncedFileCount: number;
  lastSyncedAt?: string;
}

/** 开源社区准入合同：从本地仓库静态抽取的 CI 命令、PR 模板、CODEOWNERS、DCO 与许可证兼容状态 */
export interface LocalContributionContract {
  inspectedAt: string;
  ciWorkflows: Array<{
    file: string;
    commands: string[];
    skippedCount: number;
  }>;
  ciCandidateCommands: Array<{
    command: string;
    workflowFile: string;
    ecosystem: LocalVerificationEcosystem;
    framework: LocalVerificationFramework;
  }>;
  prTemplate?: {
    path: string;
    sections: string[];
    rawExcerpt: string;
  };
  codeowners?: {
    path: string;
    ruleCount: number;
    matchedOwners: Array<{
      owner: string;
      paths: string[];
    }>;
  };
  dcoRequired: boolean;
  dcoSource?: string;
  repoLicense?: {
    spdx: string;
    file: string;
    category: 'permissive' | 'weak-copyleft' | 'strong-copyleft' | 'unknown';
  };
  licenseCheck: {
    status: LocalGateCheckStatus;
    summary: string;
    addedDependencies: Array<{
      name: string;
      manifest: string;
      license?: string;
      compatible: boolean;
      reason?: string;
    }>;
  };
}

/** 本地开发主控台同屏工程态势脉冲（聚合工程门禁、爆炸半径、开源准入合同、索引新鲜度与待推送计数） */
export interface LocalCockpitPulse {
  inspectedAt: string;
  engineeringGate: LocalEngineeringGateReport;
  blastRadius: DiffBlastRadiusReport | null;
  contributionContract?: LocalContributionContract;
  indexFreshness: LocalIndexFreshness;
  gitIdentity: LocalGitIdentityStatus;
  stashCount: number;
  unpushedCount: number;
}

/** 一键重同步本地磁盘最新源码至 Studio / RAG 索引的返回回执 */
export interface LocalIndexResyncResult {
  syncedAt: string;
  headSha: string;
  branch: string;
  importedFiles: number;
  auditRunId: string;
  pulse: LocalCockpitPulse;
}

/** AI × 开源规范融合：智能起草本地 Commit 提交说明的输入 */
export interface LocalCommitDraftInput {
  /** 限定纳入本次提交说明分析的文件路径；留空优先使用已暂存文件，无暂存时使用全部可桥接变更 */
  paths?: string[];
  preferredType?: 'auto' | 'feat' | 'fix' | 'refactor' | 'docs' | 'test' | 'chore' | 'perf';
  /** 若当前存在关联的挂起远端 Issue，是否自动附加 Fixes/Refs 关联脚注 */
  attachIssue?: boolean;
  /** 可选关联通过的本机双版同测试验证 ID，用于生成真实测试证据脚注 */
  localVerificationId?: string;
  /** 是否自动附加 DCO 签章（Signed-off-by） */
  signoff?: boolean;
  /** 开发者补充的意图说明 */
  customHint?: string;
}

/** 智能起草本地 Commit 提交说明的输出 */
export interface LocalCommitDraftResult {
  subject: string;
  body: string;
  fullMessage: string;
  engineMode: 'ai-model' | 'heuristic';
  modelLabel?: string;
  /** 自动识别并遵循的仓库开源提交约定（如历史 Conventional Commits 作用域、CONTRIBUTING 规范） */
  detectedConventions: string[];
  includedPaths: string[];
  attachedIssueRef?: string;
  attachedVerificationSummary?: string;
  /** 若请求携带了 localVerificationId，指示其指纹是否仍与当前工作树严格匹配 */
  verificationMatched?: boolean;
  /** 若验证回执因过期、改动或未通过而未附带，说明具体原因 */
  verificationSkippedReason?: string;
}

/** 针对本地工作树增量静态安全风险发起原地微补丁快修预览的输入 */
export interface LocalQuickFixInput {
  path: string;
  findingId?: string;
  rule?: string;
  line?: number;
  message: string;
  suggestion?: string;
}

/** 原地微补丁快修预览结果（须由用户确认后再调用受控写盘落盘） */
export interface LocalQuickFixResult {
  path: string;
  expectedBeforeSha256: string;
  beforeContent: string;
  proposedContent: string;
  diff: string;
  explanation: string;
  /** ai-model: 大模型生成；regex-rule: 安全不改语义的确定性正则规则；none: 无安全自动修复仅提供建议 */
  engineMode: 'ai-model' | 'regex-rule' | 'none';
  /** 是否存在可直接受控写盘的安全自动修复补丁 */
  applicable: boolean;
  /** 当规则无法保证不改变程序语义或模型输出可疑时标记为仅建议模式 */
  advisoryOnly?: boolean;
  warning?: string;
  beforeScore: number;
  afterScore: number;
  remainingFindings: number;
  afterSecurity: SecurityGuardReport;
}

/** 本机双版对照验证的执行隔离模式 */
export type LocalVerificationIsolationMode = 'host-worktree' | 'docker-offline';

/** 按仓库持久化的本机双版验证命令偏好 */
export interface LocalVerificationPreference {
  targetCommand: string;
  regressionCommands: string[];
  expectedBaselineFailureSignal?: string;
  isolationMode: LocalVerificationIsolationMode;
  updatedAt: string;
}

/** 从本机仓库自动探测出的可运行受控测试候选命令 */
export interface LocalVerificationCandidateCommand {
  id: string;
  label: string;
  command: string;
  ecosystem: LocalVerificationEcosystem;
  framework: LocalVerificationFramework;
  source:
    | 'ci-workflow'
    | 'package-scripts'
    | 'recommended-test-file'
    | 'test-directory'
    | 'python-config'
    | 'go-module'
    | 'cargo-manifest';
  relatedPaths?: string[];
}

/** 本机双版同测试对照验证预检与命令发现结果 */
export interface LocalVerificationDiscovery {
  available: boolean;
  reason?: string;
  rootPath: string;
  repoName: string;
  branch: string;
  headSha: string;
  changedPaths: string[];
  /** 当前工作树全部变更的实时差异 SHA-256 指纹（用于前端精确比对历史验证记录是否已过期） */
  currentDiffFingerprint?: string;
  /** 本机执行边界诚实声明（说明宿主机临时工作树与 Docker 断网容器隔离的差异） */
  executionDisclaimer?: string;
  /** 本机 Docker 守护进程实时可用性探测（不可用时不允许静默降级） */
  dockerAvailable?: boolean;
  dockerReason?: string;
  /** 当前仓库上次验证成功记住的命令与隔离偏好 */
  savedPreference?: LocalVerificationPreference | null;
  candidates: LocalVerificationCandidateCommand[];
  recommendedRegressionCommands: string[];
}

/** 触发本机 HEAD 基线 vs 当前工作树双版同测试对照的确认输入 */
export interface LocalPairedVerificationInput {
  /** 目标验证命令（必须在受控测试运行器白名单内） */
  targetCommand: string;
  /** 目标行为说明 */
  requirementText?: string;
  /** 可选：若验证缺陷修复，指定预期在 HEAD 原版命中的断言故障信号；留空则以纯防退化回归模式核验两版通过性 */
  expectedBaselineFailureSignal?: string;
  /** 额外正常行为回归命令列表（在 HEAD 与工作树候选版中同步运行，出现任何原版通过->候选失败即硬阻断） */
  regressionCommands?: string[];
  /** 限定纳入候选版验证的工作树变更文件路径；留空默认纳入全部安全可同步的工作树变更 */
  paths?: string[];
  /** 执行隔离模式：默认宿主机临时工作树，可选本机 Docker 断网容器（Docker 不可用时报错不静默回退） */
  isolationMode?: LocalVerificationIsolationMode;
}

/** 单条测试命令在单侧临时工作树中的真实执行记录 */
export interface LocalCommandExecutionStep {
  command: string;
  role: 'target' | 'regression';
  exitCode: number | null;
  ok: boolean;
  timedOut: boolean;
  /** 区分调用方主动取消（AbortSignal）与真正的执行超时 */
  aborted?: boolean;
  durationMs: number;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  failureKind?: 'sandbox' | 'dependencies' | 'collection' | 'assertion' | 'timeout' | 'aborted' | 'unknown';
}

/** 本机 HEAD vs 当前工作树双版同测试对照的权威持久化记录 */
export interface LocalPairedVerificationRecord {
  id: string;
  repoName: string;
  rootPath: string;
  branch: string;
  headSha: string;
  /** 纳入本次对照的工作树变更统一差异 SHA-256 指纹（用于后续提交/转草稿时校验工作树未再次变动） */
  diffFingerprint: string;
  includedPaths: string[];
  mode: 'bugfix-proof' | 'regression-guard';
  ecosystem: LocalVerificationEcosystem;
  framework: LocalVerificationFramework;
  environmentFingerprint: string;
  /** 明确标明执行隔离级别：host-worktree（宿主机临时工作树）或 docker-offline（本机断网 Docker 容器） */
  executionIsolation?: LocalVerificationIsolationMode;
  /** 由 GET /api/workbench/local/verify 实时计算的指纹对齐状态 */
  matchesCurrentWorktree?: boolean;
  verdict: 'improved' | 'regression-clean' | 'regressed' | 'still-failing' | 'not-demonstrated' | 'blocked' | 'inconclusive';
  verdictTitle: string;
  verdictDetail: string;
  /** 是否触发原版通过而候选失败的回归硬阻断 */
  regressed: boolean;
  regressedCommands: string[];
  baselineSteps: LocalCommandExecutionStep[];
  candidateSteps: LocalCommandExecutionStep[];
  /** 复用核心纯函数判定器的标准上下文与评估摘要 */
  verificationContext: VerificationContext;
  assessment: VerificationAssessment;
  startedAt: string;
  finishedAt: string;
  totalDurationMs: number;
}

/** 受控写盘审计记录条目（区分人工修改与 AI 辅助写盘来源） */
export interface LocalWriteAuditEntry {
  id: string;
  filePath: string;
  source: LocalControlledWriteInput['source'];
  sha256: string;
  createdAt: string;
}

/** 面向开源社区维护者的 AI 贡献可信溯源单（服务端机械汇总真实证据，绝不伪造未执行的通过记录） */
export interface AiContributionProvenance {
  schemaVersion: 1;
  generatedAt: string;
  repoName: string;
  branch: string;
  headSha: string;
  remoteRepoUrl?: string;
  diffFingerprint: string;
  includedPaths: string[];
  humanModifiedPaths: string[];
  aiAssistedWrites: LocalWriteAuditEntry[];
  engineeringGate: {
    readyForPr: boolean;
    passCount: number;
    attentionCount: number;
    blockerCount: number;
    totalCount: number;
    blockers: string[];
  };
  pairedVerification?: {
    id: string;
    verdict: LocalPairedVerificationRecord['verdict'];
    verdictTitle: string;
    mode: LocalPairedVerificationRecord['mode'];
    executionIsolation: LocalVerificationIsolationMode;
    diffFingerprint: string;
    matchesCurrentWorktree: boolean;
    commands: Array<{
      command: string;
      role: 'target' | 'regression';
      baselineExitCode: number | null;
      candidateExitCode: number | null;
      ok: boolean;
    }>;
    finishedAt: string;
  };
  contributionCompliance: {
    dcoRequired: boolean;
    prTemplatePath?: string;
    repoLicense?: string;
    licenseStatus: LocalGateCheckStatus;
    matchedCodeowners: string[];
  };
  attestationStatement: string;
  markdownEvidenceBlock: string;
}

/** 按上游 PR 模板起草 PR 描述的请求参数 */
export interface LocalPrDescriptionInput {
  paths?: string[];
  localVerificationId?: string;
  includeProvenance?: boolean;
  customHint?: string;
}

/** 按上游 PR 模板生成的 PR 描述（严格分离语义说明与服务端锁定的客观证据块） */
export interface LocalPrDescriptionDraft {
  title: string;
  semanticBody: string;
  verifiedEvidenceBlock: string;
  fullMarkdown: string;
  templatePath?: string;
  matchedCodeowners: string[];
  engineMode: 'ai-model' | 'template-heuristic';
  modelLabel?: string;
  provenance: AiContributionProvenance;
}

/** 模拟上游维护者本地 Pre-Review 发现类别 */
export type LocalPreReviewCategory = 'scope-creep' | 'breaking-export' | 'missing-test' | 'convention' | 'risk';

/** 模拟上游维护者本地 Pre-Review 单项审阅意见 */
export interface LocalPreReviewFinding {
  id: string;
  severity: 'blocker' | 'warning' | 'suggestion';
  category: LocalPreReviewCategory;
  path: string;
  line?: number;
  title: string;
  detail: string;
  suggestion: string;
  source: 'static-analyzer' | 'ai-model';
}

/** 模拟上游维护者本地 Pre-Review 汇总报告 */
export interface LocalPreReviewReport {
  inspectedAt: string;
  headSha: string;
  engineMode: 'ai-model' | 'static-only';
  modelLabel?: string;
  summary: string;
  blockerCount: number;
  warningCount: number;
  suggestionCount: number;
  missingTestPaths: string[];
  findings: LocalPreReviewFinding[];
}

/** 双版对照回归/失败后的 AI 根因诊断报告 */
export interface LocalRegressionDiagnosis {
  verificationId: string;
  inspectedAt: string;
  engineMode: 'ai-model' | 'log-heuristic';
  modelLabel?: string;
  summary: string;
  likelyRootCause: string;
  implicatedFiles: Array<{
    path: string;
    line?: number;
    reason: string;
  }>;
  dependencyChain: string[];
  failedAssertions: string[];
  suggestedActions: string[];
}

/** 针对未覆盖改动生成最小测试草案的输入 */
export interface LocalTestDraftInput {
  sourcePath: string;
  hint?: string;
}

/** 最小单元测试草案生成结果（需用户审阅后通过受控写盘落盘并跑双版对照） */
export interface LocalTestDraftResult {
  sourcePath: string;
  targetTestPath: string;
  exists: boolean;
  expectedBeforeSha256?: string;
  proposedContent: string;
  diff: string;
  recommendedCommand: string;
  explanation: string;
  engineMode: 'ai-model' | 'template-heuristic';
  modelLabel?: string;
  applicable: boolean;
  warning?: string;
}

/** AI 智能拆分原子提交中的单个提交分组 */
export interface LocalCommitSplitGroup {
  id: string;
  title: string;
  commitType: 'feat' | 'fix' | 'refactor' | 'docs' | 'test' | 'chore' | 'perf';
  scope: string;
  paths: string[];
  suggestedMessage: string;
  rationale: string;
}

/** AI 智能拆分原子提交规划结果 */
export interface LocalCommitSplitPlan {
  inspectedAt: string;
  engineMode: 'ai-model' | 'graph-heuristic';
  modelLabel?: string;
  totalFiles: number;
  groups: LocalCommitSplitGroup[];
  ungroupedPaths: string[];
}
