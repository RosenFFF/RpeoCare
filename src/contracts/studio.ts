import type { McpInvocationRecord } from './mcp';
import type { RagIndexSummary, RagQueryTrace } from './rag';
import type { DiffBlastRadiusReport } from './local-dev';
import type { WorkspaceBridgeTask } from './zones';

/**
 * AI 代码开发辅助工作台（RepoCare CodeStudio）共享类型契约。
 */

/** 五大核心开发辅助任务模式 */
export type StudioTaskMode = 'chat' | 'architecture' | 'api-docs' | 'unit-tests' | 'code-review';

/** 代码项目来源类型 */
export type ProjectSourceKind = 'github' | 'gitee' | 'sample' | 'local';

/** 内置或本地工程中的代码文件节点 */
export interface StudioProjectFile {
  path: string;
  language: string;
  size: number;
  content: string;
}

/** 内置可秒级体验的示例工程元信息 */
export interface SampleProjectDescriptor {
  id: string;
  repoUrl: string;
  fullName: string;
  branch: string;
  sha: string;
  title: string;
  stack: string;
  description: string;
  fileCount: number;
  highlights: string[];
}

/** AI 生成内容的安全合规与幻觉核验结果 */
export interface SecurityGuardFinding {
  id: string;
  severity: 'high' | 'medium' | 'low';
  rule: string;
  message: string;
  suggestion: string;
  linePreview?: string;
  /** 命中的真实源码文件路径（若可定位） */
  filePath?: string;
  /** 命中的真实源码行号（1-based） */
  line?: number;
  /** 推荐替换的安全代码写法示例 */
  fixPreview?: string;
  /** 在工作树增量检查中，区分本次改动新增风险与未改动历史行存量风险 */
  diffScope?: 'added' | 'legacy';
}

export interface SecurityGuardReport {
  passed: boolean;
  score: number;
  findings: SecurityGuardFinding[];
  /** 引用的文件路径中有多少真实存在于当前代码快照中 */
  referencedPaths: { path: string; verified: boolean }[];
  verifiedReferenceRate: number;
}

/** 从路由或关联模块源码 AST 提取出的真实入参字段约束 */
export interface ExtractedSchemaField {
  name: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  required: boolean;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  enumValues?: string[];
  format?: string;
}

/** 提取出的 API 接口端点结构 */
export interface ExtractedApiEndpoint {
  method: string;
  path: string;
  sourceFile: string;
  line: number;
  endLine?: number;
  summary: string;
  params: string[];
  responseHint: string;
  /** 从源码 Zod / Pydantic / 参数解析中提取的 Query 字段级契约 */
  querySchema?: ExtractedSchemaField[];
  /** 从源码 Zod / Pydantic 提取的 JSON Body 字段级契约 */
  bodySchema?: ExtractedSchemaField[];
  /** 路由内是否检出显式会话/令牌鉴权守卫线索 */
  hasAuthGuard?: boolean;
}

/** 单元测试被测目标函数与建议断言描述 */
export interface StudioTestTarget {
  symbol: string;
  kind: 'handler' | 'function' | 'class';
  line: number;
  assertions: string[];
}

/** 单测沙箱单条断言用例执行结果 */
export interface StudioSandboxTestCaseResult {
  id: string;
  title: string;
  category: 'contract' | 'boundary' | 'security' | 'dos-guard';
  status: 'passed' | 'failed';
  durationMs: number;
  inputSummary: string;
  expectedSummary: string;
  actualSummary: string;
  fixHint?: string;
}

/** 单测沙箱整体运行报告 */
export interface StudioSandboxTestReport {
  targetFile: string;
  framework: 'node:test' | 'pytest';
  total: number;
  passed: number;
  failed: number;
  /** 静态规则通过百分比，不是运行时测试覆盖率。 */
  coverageEstimate: number;
  totalDurationMs: number;
  cases: StudioSandboxTestCaseResult[];
}

/** API 在线发包联调沙箱响应 */
export interface StudioApiSimulationResponse {
  method: string;
  path: string;
  status: number;
  statusText: string;
  durationMs: number;
  headers: Record<string, string>;
  responseBody: unknown;
  securityVerdict: {
    safe: boolean;
    badge: string;
    detail: string;
  };
}

/** 源码一键热修复响应 */
export interface StudioApplyPatchResponse {
  patchedFile: StudioProjectFile;
  commitSha: string;
  ragIndex: RagIndexSummary | null;
  securityReport: SecurityGuardReport;
  /** 若用户在本地直连模式下确认受控写回磁盘，标记为 true */
  writtenToDisk?: boolean;
  /** 写回磁盘后相对 HEAD 的最新差异 */
  diskWriteDiff?: string;
}

/** 生成的交付产物（可一键保存到草稿与交付中心） */
export interface StudioArtifact {
  kind: 'architecture-doc' | 'api-spec' | 'unit-test' | 'code-review' | 'patch-note';
  title: string;
  targetPath: string;
  language: 'markdown' | 'typescript' | 'python' | 'yaml' | 'diff';
  content: string;
  mermaidCode?: string;
  /** 可选的请求调用时序图 Mermaid 代码 */
  mermaidSequence?: string;
  /** 架构分层与高耦合模块摘要 */
  architectureSummary?: {
    totalModules: number;
    totalEdges: number;
    hotspots: { path: string; layer: string; inbound: number; outbound: number }[];
  };
  endpoints?: ExtractedApiEndpoint[];
  /** 自动生成的标准 OpenAPI 3.0 YAML 文本 */
  openapiYaml?: string;
  /** 单元测试提取出的被测函数与断言列表 */
  testTargets?: StudioTestTarget[];
  /** 代码审查针对目标文件自动生成的安全修复版完整源码 */
  patchedCode?: string;
  /** 修复前原始源码（供画板直接渲染修改前后 Unified Diff 视图） */
  originalCode?: string;
  /** 修复对应的源文件路径 */
  patchedFilePath?: string;
}

/** Studio 执行阶段 */
export type StudioPipelineStage = 'planning' | 'rag-retrieval' | 'mcp-tools' | 'llm-streaming' | 'security-guard' | 'completed';

/** 多模态输入图片载荷 */
export interface StudioImageAttachment {
  name: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  /** Base64 Data URL，严格校验大小 */
  dataUrl: string;
  sizeBytes: number;
}

/** 单文件实时风险与导出符号摘要（用于空间画布直接点亮告警灯） */
export interface StudioFileRiskSummary {
  path: string;
  issueCount: number;
  highestSeverity: 'high' | 'medium' | 'low' | 'clean';
  topRule?: string;
  topMessage?: string;
  line?: number;
  exportedSymbols: string[];
}

/** 改动爆炸半径（Blast Radius）影响面计算报告 */
export interface BlastRadiusReport {
  targetPath: string;
  riskScore: number;
  riskLevel: 'critical' | 'moderate' | 'safe';
  /** 1-Hop 直接引用/调用此文件的上游模块 */
  directDependents: string[];
  /** 2-Hop+ 级联传导波及的顶层入口/UI/路由模块 */
  transitiveDependents: string[];
  /** 此文件自身依赖的下游底层模块 */
  downstreamDependencies: string[];
  /** 受此次修改波及的对外 API 接口列表 */
  affectedEndpoints: ExtractedApiEndpoint[];
  /** 修改后建议必须重跑验证的导出符号与测试焦点 */
  verificationFocus: string[];
}

/** Studio 工作区上下文快照响应 */
export interface StudioContextResponse {
  verifyingProject?: string;
  activeZone?: 'local' | 'remote';
  availableProjects?: {
    local?: { repoUrl: string; fullName: string; branch: string; sha: string } | null;
    remote?: { repoUrl: string; fullName: string; branch: string; sha: string; sourceKind: ProjectSourceKind } | null;
  };
  project: {
    repoUrl: string;
    fullName: string;
    branch: string;
    sha: string;
    sourceKind: ProjectSourceKind;
  } | null;
  files: { path: string; language: string; size: number }[];
  ragIndex: RagIndexSummary | null;
  modelConfigured: boolean;
  modelName?: string;
  endpointsPreview: ExtractedApiEndpoint[];
  /** 全仓模块拓扑快照（打开开发台即刻渲染，无需二次等待） */
  architectureGraph?: {
    nodes: {
      id: string;
      path: string;
      layer: string;
      district?: string;
      lines?: number;
      exportedCount?: number;
    }[];
    edges: {
      from: string;
      to: string;
      kind?: 'import' | 're-export' | 'dynamic-import';
      isReverseLayer?: boolean;
    }[];
    reverseEdgeCount?: number;
    cyclePaths?: string[][];
  };
  /** 全仓单文件实时风险热力摘要 */
  fileRisks?: StudioFileRiskSummary[];
  /** 跨模块项目体检最新状态摘要（供全局嵌入式 Agent 感知联动） */
  auditSummary?: {
    runId: string;
    passRate: number;
    pendingCount: number;
    pendingChecks: Array<{ id: string; title: string; category: string }>;
  } | null;
  /** 当前项目待审阅交付草稿总数 */
  draftCount?: number;
  /** 当连接本机真实 Git 工作树时，附带实时未提交变更统计与联合爆炸半径 */
  localWorkingTree?: {
    rootPath: string;
    branch: string;
    headSha: string;
    clean: boolean;
    changedCount: number;
    stagedCount: number;
    unstagedCount: number;
    untrackedCount: number;
    changedPaths: string[];
    diffBlastRadius?: DiffBlastRadiusReport | null;
  } | null;
  /** 当前挂起的跨区 Issue 桥接任务（供 Studio 与 Chat 实时联动） */
  activeBridge?: WorkspaceBridgeTask | null;
}

/** pi-Agent 自主多轮决策回路中的单个节点步骤 */
export interface StudioAgentStep {
  id: string;
  turn: number;
  kind: 'plan' | 'tool' | 'synthesis';
  title: string;
  toolName?: string;
  status: 'running' | 'completed' | 'failed';
  argsPreview?: string;
  resultSummary?: string;
  durationMs?: number;
  evidenceCount?: number;
  timestamp: string;
}

/** pi-Agent 自主执行完整回路统计摘要 */
export interface StudioAgentLoopSummary {
  runtime: '@mariozechner/pi-agent-core';
  turns: number;
  toolCalls: number;
  autonomousMode: 'cloud-llm-agent' | 'local-pi-agent';
  verifiedFiles: string[];
}

/** SSE 流式响应事件联合类型 */
export type StudioStreamEvent =
  | { type: 'stage'; stage: StudioPipelineStage; label: string; detail?: string }
  | { type: 'agent_step'; step: StudioAgentStep }
  | { type: 'agent_summary'; summary: StudioAgentLoopSummary }
  | { type: 'rag'; trace: RagQueryTrace }
  | { type: 'tool_call'; record: McpInvocationRecord }
  | { type: 'tool_result'; record: McpInvocationRecord }
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'security'; report: SecurityGuardReport }
  | { type: 'artifact'; artifact: StudioArtifact }
  | { type: 'done'; mode: 'llm' | 'local-engine'; modelLabel: string; durationMs: number; usage?: { inputTokens: number; outputTokens: number } }
  | { type: 'error'; message: string };
