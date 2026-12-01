import type { AuditAgentActionPlan, AuditRun, CheckResult } from './audit';
import type { SecurityGuardReport, StudioTaskMode } from './studio';
import type {
  Draft,
  Project,
  VerificationStepResult,
} from './workbench';
import type {
  GiteeAccountSummary,
  LocalWorkspaceState,
  PromoteLocalChangesResult,
  WorkspaceBridgeTask,
} from './zones';
import type {
  RequirementOutcome,
  VerificationEcosystem,
  VerificationFramework,
} from './maintenance-verification';
import type { EvidenceContext, EvidenceJob } from '@/shared/lib/maintenance-verification';

/** CLI 支持的结构化与人类可读输出格式 */
export type CliOutputFormat = 'table' | 'json' | 'markdown' | 'sarif' | 'github';

/** CLI 访问令牌权限范围 */
export type CliTokenScope = 'read' | 'sync';

/** Web 端展示的已签发 CLI 访问令牌元数据（严禁包含明文令牌或原始哈希） */
export interface CliTokenRecord {
  id: string;
  label: string;
  tokenPrefix: string;
  scopes: CliTokenScope[];
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
}

/** 签发新 CLI 令牌时的单次响应（仅在创建瞬间返回一次 plainToken） */
export interface CliTokenCreatedResponse {
  token: CliTokenRecord;
  plainToken: string;
}

/** CLI 向 Web 工作台同步事件的类别 */
export type CliSyncKind =
  | 'audit-sync'
  | 'receipt-sync'
  | 'scan-sync'
  | 'draft-push'
  | 'draft-pull'
  | 'task-pull'
  | 'agent-chat'
  | 'local-import'
  | 'bridge-promote';

/** Web 与 CLI 共享的双向联动审计事件记录 */
export interface CliSyncEvent {
  id: string;
  kind: CliSyncKind;
  repoUrl: string;
  branch?: string;
  commitSha?: string;
  title: string;
  summary: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral';
  tokenId?: string;
  tokenLabel?: string;
  /** 关联生成的 Web 体检任务 ID */
  auditRunId?: string;
  /** 关联生成或操作的 Web 草稿 ID 列表 */
  draftIds?: string[];
  /** 关联的维护任务 ID */
  taskId?: string;
  createdAt: string;
}

/** 本地 CLI 配置文件结构（默认存储于 ~/.repocare/cli-config.json 或 REPOCARE_CONFIG_PATH） */
export interface CliLocalConfig {
  schemaVersion: 1;
  webUrl: string;
  token?: string;
  defaultFormat?: CliOutputFormat;
  updatedAt: string;
}

/** 本地终端执行双版同测试对照的输入清单（供 repocare run-pair 使用） */
export interface CliPairManifest {
  repoUrl?: string;
  branch?: string;
  /** 40 位十六进制固定基准 SHA；本地未提交目录可缺省由脚本自动计算确定性快照摘要 */
  baseSha?: string;
  framework: VerificationFramework;
  ecosystem?: VerificationEcosystem;
  title: string;
  quote?: string;
  /** 目标代码在仓库内的逻辑相对路径（如 src/parser.ts） */
  productionPath: string;
  /** 基线源码文件路径（相对于清单所在目录或当前工作目录） */
  baselineFile: string;
  /** 候选补丁后源码文件路径 */
  patchedFile: string;
  /** 两版共享测试文件路径 */
  sharedTestFile: string;
  /** 写入隔离临时工作区时的共享测试相对路径 */
  sharedTestPath?: string;
  /** 预计在基线失败、候选通过的目标测试命令 */
  targetCommand: string;
  /** 基线失败输出中必须出现的断言信号子串 */
  failureSignal: string;
  /** 预计在两版均通过的正常行为回归命令列表 */
  regressionCommands?: string[];
  /** 每版连续独立执行轮数（1..5，默认 3） */
  attempts?: number;
}

/** repocare run-pair 产出的标准可离线复核且可同步至 Web 的双版回执 */
export interface CliPairReceipt {
  schemaVersion: 1;
  id: string;
  generatedAt: string;
  provenance: 'cli-local-runner';
  repoUrl: string;
  branch: string;
  title: string;
  ecosystem: VerificationEcosystem;
  framework: VerificationFramework;
  productionPath: string;
  beforeContent: string;
  afterContent: string;
  patchDiff: string;
  sharedTestCode: string;
  recordedState: RequirementOutcome;
  regressed: boolean;
  expectedDecisionTone: 'success' | 'danger' | 'warning' | 'unknown';
  metrics: {
    attemptsPerVersion: number;
    baselineDurationMs: number;
    patchedDurationMs: number;
    changedFiles: number;
    diffLines: number;
  };
  context: EvidenceContext;
  jobs: (EvidenceJob & {
    attemptHistory: {
      index: number;
      environmentFingerprint: string;
      steps?: VerificationStepResult[];
    }[];
  })[];
}

/** CLI 向 Web 同步本地治理体检载荷 */
export interface CliSyncAuditInput {
  action: 'sync-audit';
  repoUrl?: string;
  repoName: string;
  branch?: string;
  commitSha?: string;
  checks: CheckResult[];
  warnings?: string[];
  treeTruncated?: boolean;
  plan?: AuditAgentActionPlan;
}

/** CLI 向 Web 同步双版同测试验证回执载荷 */
export interface CliSyncReceiptInput {
  action: 'sync-receipt';
  receipt: CliPairReceipt;
  /** 若为 true 且回执无回归，同时在当前连接仓库下生成待审阅文件草稿 */
  createDraft?: boolean;
  includeSharedTests?: boolean;
}

/** CLI 向 Web 同步本地 AST 安全扫描摘要载荷 */
export interface CliSyncScanInput {
  action: 'sync-scan';
  repoUrl?: string;
  repoName: string;
  branch?: string;
  commitSha?: string;
  scannedFiles: number;
  report: SecurityGuardReport;
}

/** CLI 向 Web 草稿中心推送单个本地文件草稿载荷 */
export interface CliPushDraftInput {
  action: 'push-draft';
  path: string;
  title: string;
  before?: string;
  content: string;
  baseSha?: string;
  branch?: string;
}

export type CliAgentMode = StudioTaskMode | 'explain' | 'review' | 'test' | 'api';

/** CLI 交互式 Agent 向工作台发起多轮工具检索与分析对话请求载荷 */
export interface CliAgentChatInput {
  action: 'agent-chat';
  prompt: string;
  mode?: CliAgentMode;
  repoName: string;
  repoUrl?: string;
  branch?: string;
  commitSha?: string;
  selectedPath?: string;
  preferLocalEngine?: boolean;
  history?: { role: 'user' | 'assistant'; content: string }[];
  files: { path: string; content: string }[];
}

/** CLI 交互式 Agent 对话响应结构 */
export interface CliAgentChatResponse {
  output: string;
  engineMode: 'llm' | 'local-engine';
  modelLabel: string;
  turns: number;
  toolCalls: number;
  verifiedFiles: string[];
  steps: {
    title: string;
    toolName?: string;
    status: 'running' | 'completed' | 'failed';
    summary?: string;
    durationMs?: number;
  }[];
  usageStats?: { inputTokens: number; outputTokens: number };
}

/** 跨区桥接单次最多允许提交的变更文件数（Web 工作树与 CLI bridge push 统一上限） */
export const BRIDGE_MAX_FILES = 20;

/** 本地可安全文本桥接或扫描的单文件最大字节数（120 KiB） */
export const LOCAL_BRIDGE_MAX_BYTES = 120 * 1024;

/** 桌面端原生目录选择器或 CLI 一键导入完整本地仓库载荷 */
export interface CliImportLocalRepoInput {
  action: 'import-local-repo';
  repoName: string;
  repoUrl?: string;
  /** 同机 Desktop 或同机已验证 CLI 同步时携带的宿主机真实工作树根路径 */
  localRootPath?: string;
  branch?: string;
  commitSha?: string;
  checks: CheckResult[];
  warnings?: string[];
  treeTruncated?: boolean;
  plan?: AuditAgentActionPlan;
  files: { path: string; content: string }[];
}

/** 跨端轻量实时状态同步摘要（供 SSE /api/workbench/stream 与焦点重验对比版本） */
export interface WorkbenchSyncDigest {
  revision: string;
  updatedAt: string;
  remoteRepoUrl: string | null;
  localRootPath: string | null;
  localHeadSha: string | null;
  activeBridgeId: string | null;
  activeDraftCount: number;
  latestCliEventId: string | null;
  latestAuditRunId: string | null;
}

/** CLI 通过 Bearer Token 将本机已修改文件连同本地静态安全报告一键桥接转入远端（GitHub / Gitee）草稿箱 */
export interface CliBridgePromoteInput {
  action: 'bridge-promote';
  repoName: string;
  localBranch: string;
  localHeadSha: string;
  targetRepoUrl?: string;
  targetBranch?: string;
  titlePrefix?: string;
  bridgeTaskId?: string;
  files: Array<{
    path: string;
    beforeContent: string;
    afterContent: string;
    securityScore: number;
    securityPassed: boolean;
  }>;
}

export type CliBridgePromoteResponse = PromoteLocalChangesResult & {
  event: CliSyncEvent;
};

/** Web /api/cli 总览响应（同时服务于 Web 设置页、Desktop 桥接与 CLI status/whoami） */
export interface CliBridgeOverview {
  authenticated: boolean;
  authMode: 'web-session' | 'cli-token' | 'none';
  project: Project | null;
  remoteProject?: Project | null;
  localProject?: LocalWorkspaceState | null;
  activeBridge?: WorkspaceBridgeTask | null;
  gitee?: GiteeAccountSummary | null;
  activeToken?: Pick<CliTokenRecord, 'id' | 'label' | 'tokenPrefix' | 'scopes'>;
  tokens: CliTokenRecord[];
  events: CliSyncEvent[];
  draftSummary: {
    totalActive: number;
    cliSyncedCount: number;
    recentDrafts: Pick<Draft, 'id' | 'title' | 'path' | 'kind' | 'status' | 'revision' | 'createdAt' | 'source'>[];
  };
  latestAuditRun?: Pick<AuditRun, 'id' | 'repoUrl' | 'branch' | 'status' | 'createdAt'>;
}

/** CLI doctor 环境诊断单项结果 */
export interface CliDoctorItem {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

/** 解析后的统一命令行参数结构 */
export interface ParsedCliArgs {
  command: string;
  subcommand?: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

/** 模块化 CLI 子命令统一执行契约 */
export interface CliCommandContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface CliCommandModule {
  name: string;
  summary: string;
  usage: string[];
  run: (args: ParsedCliArgs, ctx: CliCommandContext) => Promise<number> | number;
}
