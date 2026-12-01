'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import {
  ChevronDown,
  Cpu,
  FileJson,
  PanelRightOpen,
  Upload,
  X,
} from 'lucide-react';
import type { McpInvocationRecord } from '@/contracts/mcp';
import type { RagQueryTrace } from '@/contracts/rag';
import type {
  BlastRadiusReport,
  ExtractedApiEndpoint,
  SecurityGuardReport,
  StudioAgentLoopSummary,
  StudioAgentStep,
  StudioApiSimulationResponse,
  StudioApplyPatchResponse,
  StudioArtifact,
  StudioContextResponse,
  StudioImageAttachment,
  StudioPipelineStage,
  StudioSandboxTestReport,
  StudioStreamEvent,
  StudioTaskMode,
} from '@/contracts/studio';
import {
  getStudioWorkspace,
  resolveStudioModule,
  studioModuleHref,
  type StudioModuleId,
} from '@/shared/lib/studio-navigation';
import { changed } from '@/features/workbench/client';
import { ProjectConnectionPrompt } from '@/features/workbench/project-connection';
import {
  detectBrowserAiCapabilities,
  disposeEdgeRerankWorker,
  edgeRerankRagHitsWorker,
  speakMarkdownSummary,
  startVoiceDictation,
  stopSpeakingSummary,
  type EdgeRerankWorkerReport,
} from './client-capabilities';
import type { ConstellationEdge, ConstellationNode } from './architecture-constellation';
import {
  CodeInspector,
  type CodeAuditFinding,
  type CodeHighlightRange,
} from './code-inspector';
import { ExploreGraphWorkspace } from './explore-graph-workspace';
import { InlineReviewStage } from './inline-review-stage';
import { LiveApiStage, LiveArchitectureStage } from './live-api-stage';
import { LiveTestStage } from './live-test-stage';
import { SecurityTelemetryDeck } from './security-telemetry-deck';
import { StudioCodeDrawer } from './studio-code-drawer';
import { StudioCommandDock, type QuickDiagnosticTask } from './studio-command-dock';
import { VisualPipelineBar } from './visual-pipeline-bar';
import './studio-view.css';

type WorkbenchMode = Exclude<StudioTaskMode, 'chat'>;

interface ArchitectureApiData {
  nodes?: Array<{ id: string; path: string; layer: string }>;
  edges?: Array<{ from: string; to: string }>;
}

const LAYER_LABELS: Record<string, string> = {
  ui: '交互视图',
  entry: 'API 路由',
  service: '业务存储',
  security: '安全护栏',
  test: '测试验证',
  other: '工程模块',
};

const MODULE_TASK_PRESETS: Record<
  StudioModuleId,
  {
    backendMode: WorkbenchMode;
    defaultPrompt: string;
    placeholder: string;
    quickTasks: QuickDiagnosticTask[];
  }
> = {
  review: {
    backendMode: 'code-review',
    defaultPrompt:
      '排查选中文件或全仓代码的安全隐患与边界缺陷，定位真实源码行并给出最小修复方案。',
    placeholder: '输入审查要求（如：检查 SQL 拼接与未限流查询并生成修复代码）…',
    quickTasks: [
      {
        id: 'rev-inject',
        label: '排查 XSS 与注入高危',
        prompt:
          '重点排查 SQL 字符串拼接、模板 DOM XSS、eval 与命令注入等安全漏洞，精准定位行号并给出修复补丁。',
      },
      {
        id: 'rev-auth',
        label: '查鉴权与硬编码密钥',
        prompt:
          '审查全部接口路由的鉴权检查、跨用户数据隔离及潜在硬编码密钥/密码泄漏风险，列出高危问题。',
      },
      {
        id: 'rev-robust',
        label: '检查异步异常与竞态',
        prompt:
          '审计异步错误处理、竞态覆盖风险、未限制返回条数的查询与资源释放疏漏，给出可落地修复 Diff。',
      },
    ],
  },
  explore: {
    backendMode: 'architecture',
    defaultPrompt:
      '梳理当前工程的模块分层与依赖调用关系，输出 Mermaid 架构图和关键耦合点优化建议。',
    placeholder: '输入架构梳理需求（如：生成分层 Mermaid 架构图与核心调用时序）…',
    quickTasks: [
      {
        id: 'arch-mermaid',
        label: '生成 Mermaid 架构图',
        prompt:
          '梳理当前工程的模块分层、路由入口与服务依赖流向，生成清晰可渲染的 Mermaid 架构图。',
      },
      {
        id: 'arch-coupling',
        label: '排查循环依赖热点',
        prompt:
          '分析当前代码依赖扇入与扇出，定位高耦合或跨层逆向引用文件并给出最小重构拆解方案。',
      },
      {
        id: 'arch-flow',
        label: '核心请求时序梳理',
        prompt:
          '追踪核心请求从路由接入、权限检验到数据持久化的完整数据流转路径与状态边界。',
      },
    ],
  },
  testing: {
    backendMode: 'unit-tests',
    defaultPrompt:
      '提取目标模块导出函数与路由接口，生成覆盖正常流与边界异常流的单元测试代码。',
    placeholder: '输入单测需求（如：针对当前模块导出函数编写边界与异常单元测试）…',
    quickTasks: [
      {
        id: 'test-core',
        label: '生成模块核心单测',
        prompt:
          '针对当前选中模块提取可测导出函数和业务分支，生成可直接运行的完整单元测试文件骨架。',
      },
      {
        id: 'test-edge',
        label: '补全鉴权与异常用例',
        prompt:
          '针对 API 路由编写非法入参、未登录越权、资源缺失及并发冲突等边界异常处理单元测试。',
      },
      {
        id: 'test-mock',
        label: '构造离线隔离夹具',
        prompt:
          '为依赖存储或外部接口的服务编写基于临时隔离数据的离线 Mock 夹具与确定性回归测试用例。',
      },
    ],
  },
  api: {
    backendMode: 'api-docs',
    defaultPrompt:
      '扫描后端路由端点，生成结构化 API 接口清单、参数说明与 OpenAPI YAML。',
    placeholder: '输入接口文档需求（如：扫描全部后端路由并导出 OpenAPI 3.0 YAML）…',
    quickTasks: [
      {
        id: 'api-list',
        label: '提取全仓 API 接口表',
        prompt:
          '扫描全部后端路由处理函数，生成包含 Method、路径、参数校验、鉴权要求和来源行号的接口表。',
      },
      {
        id: 'api-openapi',
        label: '导出 OpenAPI 3.0 YAML',
        prompt:
          '生成完整规范的 OpenAPI 3.0.3 YAML 接口文档，包含请求体 Schema、响应状态与错误码说明。',
      },
      {
        id: 'api-guard',
        label: '排查路由缺失校验',
        prompt:
          '审查全仓 API 路由是否存在缺少 Schema 入参校验、遗漏鉴权守卫或泄漏内部异常栈的隐患。',
      },
    ],
  },
};

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: '服务响应解析失败' }));
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : `请求失败 (${res.status})`);
  }
  return data as T;
}

function pathsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  const na = a.replace(/\\/g, '/');
  const nb = b.replace(/\\/g, '/');
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

function openAssistantWidget(question?: string) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('repocare-open-assistant', {
      detail: question ? { question } : undefined,
    }),
  );
}

export function StudioView({ onNotify }: { onNotify?: (message: string) => void }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const panelParam = searchParams.get('panel');
  const modeParam = searchParams.get('mode');
  const fileParam = searchParams.get('file');
  const openLinkedSource = searchParams.get('drawer') !== 'closed';

  const activeModule = resolveStudioModule(panelParam, modeParam);
  const activeWorkspace = getStudioWorkspace(activeModule);
  const activePreset = MODULE_TASK_PRESETS[activeModule];

  const [context, setContext] = useState<StudioContextResponse | null>(null);
  const [loadingContext, setLoadingContext] = useState(true);
  const [contextError, setContextError] = useState('');
  const contextRevision = useRef(0);
  const currentProjectKey = useRef('');

  // 右侧平滑滑出式源码侧边栏开关（用于单元测试、API 调试等非代码主屏模块按需查看源码）
  const [codeDrawerOpen, setCodeDrawerOpen] = useState(false);

  // 目标源码状态
  const [selectedPath, setSelectedPath] = useState<string>('');
  const [fileContent, setFileContent] = useState<string>('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [jumpHighlightRange, setJumpHighlightRange] = useState<CodeHighlightRange | null>(null);

  const [serverBlastRadius, setServerBlastRadius] = useState<BlastRadiusReport | null>(null);

  const [workerReport, setWorkerReport] = useState<EdgeRerankWorkerReport | null>(null);
  const [exploreRagTrace, setExploreRagTrace] = useState<RagQueryTrace | null>(null);

  const [graphData, setGraphData] = useState<{
    nodes: Array<ConstellationNode & { district?: string; lines?: number }>;
    edges: Array<ConstellationEdge & { isReverseLayer?: boolean }>;
  }>({ nodes: [], edges: [] });

  const [promptByModule, setPromptByModule] = useState<Record<StudioModuleId, string>>({
    review: MODULE_TASK_PRESETS.review.defaultPrompt,
    explore: MODULE_TASK_PRESETS.explore.defaultPrompt,
    testing: MODULE_TASK_PRESETS.testing.defaultPrompt,
    api: MODULE_TASK_PRESETS.api.defaultPrompt,
  });
  const [codeSnippet, setCodeSnippet] = useState('');
  const [preferLocalEngine, setPreferLocalEngine] = useState(false);
  const [imageAttachment, setImageAttachment] = useState<StudioImageAttachment | null>(null);

  const [running, setRunning] = useState(false);
  const [pipelineExpanded, setPipelineExpanded] = useState(false);
  const [activeStage, setActiveStage] = useState<StudioPipelineStage | null>(null);
  const [agentSteps, setAgentSteps] = useState<StudioAgentStep[]>([]);
  const [agentSummary, setAgentSummary] = useState<StudioAgentLoopSummary | null>(null);
  const [markdownOutput, setMarkdownOutput] = useState('');
  const [toolRecords, setToolRecords] = useState<McpInvocationRecord[]>([]);
  const [streamRagTrace, setStreamRagTrace] = useState<RagQueryTrace | null>(null);
  const [securityReport, setSecurityReport] = useState<SecurityGuardReport | null>(null);
  const [artifactsByModule, setArtifactsByModule] = useState<
    Partial<Record<StudioModuleId, { sourcePath: string; artifact: StudioArtifact }>>
  >({});
  const [runMeta, setRunMeta] = useState<{
    mode: string;
    modelLabel: string;
    durationMs: number;
  } | null>(null);
  const [runError, setRunError] = useState('');
  const [savingDraft, setSavingDraft] = useState(false);

  const [applyingPatch, setApplyingPatch] = useState(false);
  const [patchedSuccessFiles, setPatchedSuccessFiles] = useState<string[]>([]);
  const [ignoredFindingIds, setIgnoredFindingIds] = useState<Set<string>>(() => new Set());
  const [sandboxReport, setSandboxReport] = useState<StudioSandboxTestReport | null>(null);
  const [runningSandbox, setRunningSandbox] = useState(false);

  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const stopVoiceRef = useRef<(() => void) | null>(null);
  const abortStreamRef = useRef<AbortController | null>(null);

  // 本地源码导入弹窗
  const [localModalOpen, setLocalModalOpen] = useState(false);
  const [localProjectName, setLocalProjectName] = useState('');
  const [localFilesInput, setLocalFilesInput] = useState<Array<{ path: string; content: string }>>([
    {
      path: '', content: '',
    },
  ]);
  const [importingLocal, setImportingLocal] = useState(false);
  const localImportTriggerRef = useRef<HTMLButtonElement | null>(null);

  const currentPrompt = promptByModule[activeModule];
  const result = artifactsByModule[activeModule];
  const currentArtifact = result && (activeModule !== 'testing' || result.sourcePath === selectedPath)
    ? result.artifact : null;
  const selectedSandboxReport = sandboxReport?.targetFile === selectedPath ? sandboxReport : null;

  const setCurrentPrompt = useCallback(
    (val: string) => {
      setPromptByModule((prev) => ({ ...prev, [activeModule]: val }));
    },
    [activeModule],
  );

  const navigateToStudioModule = useCallback(
    (targetMod: StudioModuleId, path = selectedPath, openSource = false) => {
      setCodeDrawerOpen(false);
      router.push(studioModuleHref(targetMod, path, openSource));
    },
    [router, selectedPath],
  );

  const loadContext = useCallback(async () => {
    const revision = ++contextRevision.current;
    setLoadingContext(true);
    setContextError('');
    try {
      const res = await fetch('/api/workbench/studio', { cache: 'no-store' });
      const data = await res.json();
      if (revision !== contextRevision.current) return;
      if (!res.ok) throw new Error(data.error || '无法读取工作区上下文');
      const typed = data as StudioContextResponse;
      const key = typed.project ? `${typed.project.repoUrl}#${typed.project.branch}` : '';
      if (key !== currentProjectKey.current) {
        currentProjectKey.current = key;
        abortStreamRef.current?.abort();
        setRunError('');
        setFileContent('');
        setArtifactsByModule({});
        setMarkdownOutput('');
        setSecurityReport(null);
        setActiveStage(null);
        setAgentSteps([]);
        setAgentSummary(null);
        setStreamRagTrace(null);
        setWorkerReport(null);
        setExploreRagTrace(null);
        setToolRecords([]);
        setRunMeta(null);
        setPipelineExpanded(false);
        setJumpHighlightRange(null);
        setSandboxReport(null);
        setPatchedSuccessFiles([]);
        setIgnoredFindingIds(new Set());
        setCodeDrawerOpen(false);
      }
      setContext(typed);

      if (typed.architectureGraph && typed.architectureGraph.nodes.length > 0) {
        const formatNodeLabel = (rawPath: string) => {
          const segs = rawPath.replace(/\\/g, '/').split('/').filter(Boolean);
          const tail = segs[segs.length - 1] || rawPath;
          if (segs.length >= 2 && /^(route|page|index|layout)\.(ts|tsx|js|jsx|py|mjs)$/i.test(tail)) {
            const parent = segs[segs.length - 2];
            if (parent.startsWith('[') && segs.length >= 3) {
              return `${segs[segs.length - 3]}/${parent}/${tail}`;
            }
            return `${parent}/${tail}`;
          }
          return tail;
        };

        const nodes = typed.architectureGraph.nodes.map((n) => {
          const fullPath = n.path || n.id;
          return {
            id: fullPath,
            label: formatNodeLabel(fullPath),
            group: LAYER_LABELS[n.layer] || n.layer,
            path: fullPath,
            district: n.district,
            lines: n.lines,
          };
        });
        const nodeIds = new Set(nodes.map((n) => n.id));
        const edges = typed.architectureGraph.edges
          .map((e) => {
            const fn = typed.architectureGraph?.nodes.find((n) => n.id === e.from);
            const tn = typed.architectureGraph?.nodes.find((n) => n.id === e.to);
            return {
              from: fn?.path || e.from,
              to: tn?.path || e.to,
              label: e.isReverseLayer ? 'reverse-import' : e.kind || 'imports',
              isReverseLayer: e.isReverseLayer,
            };
          })
          .filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
        setGraphData({ nodes, edges });
      }

      if (typed.files.length > 0) {
        const preferredFile =
          typed.files.find(
            (f) => /lib\/security|security\/guard|routers\/inference|tasks\/route/i.test(f.path),
          ) ||
          typed.files.find(
            (f) => /service|router|handler/i.test(f.path) && /\.(ts|tsx|js|py)$/i.test(f.path),
          ) ||
          typed.files.find((f) => /\.(ts|tsx|js|py)$/i.test(f.path)) ||
          typed.files[0];

        setSelectedPath((prev) =>
          typed.files.some((f) => f.path === prev) ? prev : preferredFile.path,
        );
      } else {
        setSelectedPath('');
        setFileContent('');
      }
    } catch (error) {
      if (revision !== contextRevision.current) return;
      setContext(null);
      setContextError(error instanceof Error ? error.message : '加载上下文失败');
    } finally {
      if (revision === contextRevision.current) setLoadingContext(false);
    }
  }, []);

  useEffect(() => {
    void loadContext();
    void detectBrowserAiCapabilities();
    const onProjectChange = () => {
      void loadContext();
    };
    window.addEventListener('repocare-project-change', onProjectChange);
    return () => {
      window.removeEventListener('repocare-project-change', onProjectChange);
      stopVoiceRef.current?.();
      stopSpeakingSummary();
      abortStreamRef.current?.abort();
      disposeEdgeRerankWorker();
    };
  }, [loadContext]);

  useEffect(() => {
    if (!context || context.project) return;
    const refresh = () => { if (!document.hidden) void loadContext(); };
    const timer = context.verifyingProject ? window.setTimeout(refresh, 2000) : undefined;
    window.addEventListener('focus', refresh);
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', refresh); };
  }, [context, loadContext]);

  useEffect(() => {
    if (modeParam === 'chat') openAssistantWidget();
  }, [modeParam]);

  const linkedPath = fileParam ? context?.files.find((file) => pathsMatch(file.path, fileParam))?.path : undefined;
  useEffect(() => {
    if (linkedPath) {
      setSelectedPath(linkedPath);
      setCodeDrawerOpen(Boolean(openLinkedSource && activeModule !== 'review'));
      return;
    }
    if (!fileParam || !context?.project || loadingContext) return;
    let cancelled = false;
    void postJson<{ file: { path: string; language: string; size: number; content: string } }>(
      '/api/workbench/studio',
      { action: 'read-file', path: fileParam },
    )
      .then((res) => {
        if (cancelled || !res.file?.path) return;
        setContext((prev) =>
          prev && !prev.files.some((f) => pathsMatch(f.path, res.file.path))
            ? {
                ...prev,
                files: [
                  ...prev.files,
                  { path: res.file.path, language: res.file.language, size: res.file.size },
                ],
              }
            : prev,
        );
        setSelectedPath(res.file.path);
        setFileContent(res.file.content);
        setCodeDrawerOpen(Boolean(openLinkedSource && activeModule !== 'review'));
      })
      .catch(() => {
        if (!cancelled) {
          onNotify?.(`未能在当前工作区读取指定文件：${fileParam}`);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [linkedPath, fileParam, context?.project, loadingContext, openLinkedSource, activeModule, onNotify]);

  useEffect(() => {
    if (!localModalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLocalModalOpen(false);
        localImportTriggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [localModalOpen]);

  const projectRepoUrl = context?.project?.repoUrl;
  const projectSha = context?.project?.sha;
  const projectFileCount = context?.files.length || 0;
  const hasContextGraph = Boolean(
    context?.architectureGraph && context.architectureGraph.nodes.length > 0,
  );

  useEffect(() => {
    if (!projectRepoUrl || projectFileCount === 0) {
      setGraphData({ nodes: [], edges: [] });
      return;
    }
    if (hasContextGraph) return;

    let disposed = false;
    const fallbackNodes: ConstellationNode[] = (context?.files || [])
      .slice(0, 18)
      .map((file) => ({
        id: file.path,
        label: file.path.split('/').pop() || file.path,
        group: file.language,
        path: file.path,
      }));

    void postJson<{ data?: ArchitectureApiData }>('/api/mcp', {
      action: 'invoke-builtin',
      toolName: 'analyze_module_architecture',
      args: { diagramType: 'flowchart' },
    })
      .then((res) => {
        if (disposed) return;
        const rawNodes = res.data?.nodes || [];
        const rawEdges = res.data?.edges || [];
        if (rawNodes.length === 0) {
          setGraphData({ nodes: fallbackNodes, edges: [] });
          return;
        }
        const nodes: ConstellationNode[] = rawNodes.map((n) => ({
          id: n.path,
          label: n.path.split('/').pop() || n.path,
          group: LAYER_LABELS[n.layer] || n.layer,
          path: n.path,
        }));
        const nodeIds = new Set(nodes.map((n) => n.id));
        const edges: ConstellationEdge[] = rawEdges
          .filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to))
          .map((e) => ({ from: e.from, to: e.to, label: 'imports' }));
        setGraphData({ nodes, edges });
      })
      .catch(() => {
        if (!disposed) setGraphData({ nodes: fallbackNodes, edges: [] });
      });

    return () => {
      disposed = true;
    };
  }, [projectRepoUrl, projectSha, projectFileCount, hasContextGraph, context?.files]);

  useEffect(() => {
    if (!selectedPath || !projectRepoUrl) {
      setServerBlastRadius(null);
      return;
    }
    let cancelled = false;
    void postJson<{ report?: BlastRadiusReport; blastRadius?: BlastRadiusReport }>(
      '/api/workbench/studio',
      { action: 'blast-radius', targetPath: selectedPath },
    )
      .then((res) => {
        if (cancelled) return;
        const resolved = res.report || res.blastRadius || null;
        if (resolved && resolved.targetPath) setServerBlastRadius(resolved);
      })
      .catch(() => {
        if (!cancelled) setServerBlastRadius(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPath, projectRepoUrl, projectSha]);

  const refreshSelectedFileContent = useCallback(
    async (targetPath: string) => {
      if (!targetPath || !projectRepoUrl) {
        setFileContent('');
        return;
      }
      setLoadingFile(true);
      try {
        const res = await postJson<{ file: { content: string } }>('/api/workbench/studio', {
          action: 'read-file',
          path: targetPath,
        });
        setFileContent(res.file.content);
      } catch {
        setFileContent('// 暂无法读取该文件内容');
      } finally {
        setLoadingFile(false);
      }
    },
    [projectRepoUrl],
  );

  useEffect(() => {
    void refreshSelectedFileContent(selectedPath);
  }, [selectedPath, projectSha, refreshSelectedFileContent]);

  /** 选中目标文件并平滑滑出右侧源码/修复侧边栏 */
  function handleOpenFileInDrawer(filePath: string, line?: number) {
    const matched = context?.files.find((f) => pathsMatch(f.path, filePath));
    const resolvedPath = matched ? matched.path : filePath;
    setSelectedPath(resolvedPath);
    if (typeof line === 'number' && line > 0) {
      setJumpHighlightRange({ startLine: line, endLine: line + 3, score: 1 });
    } else {
      setJumpHighlightRange(null);
    }
    setCodeDrawerOpen(true);
  }

  const handleSemanticRadarSearch = useCallback(async (query: string) => {
    const q = query.trim();
    if (!q) {
      setExploreRagTrace(null);
      setWorkerReport(null);
      return { hitCount: 0 };
    }
    const res = await postJson<{ trace: RagQueryTrace }>('/api/workbench/studio', {
      action: 'rag-search',
      query: q,
      topK: 6,
    });
    setExploreRagTrace(res.trace);
    const reranked = await edgeRerankRagHitsWorker(q, res.trace.hits);
    setWorkerReport(reranked);
    const topFile = reranked.hits[0]?.filePath || res.trace.hits[0]?.filePath;
    if (topFile) setSelectedPath(topFile);
    return { hitCount: res.trace.hits.length, elapsedMs: reranked.elapsedMs };
  }, []);

  const handleRunSandboxTests = useCallback(
    async (overrideTargetPath?: string) => {
      const target =
        overrideTargetPath ||
        selectedPath ||
        context?.files.find((f) => /\.(ts|tsx|js|py)$/i.test(f.path))?.path;
      if (!target) return;

      setRunningSandbox(true);
      setRunError('');
      try {
        const res = await postJson<{ report: StudioSandboxTestReport }>('/api/workbench/studio', {
          action: 'run-test-sandbox',
          targetPath: target,
        });
        setSandboxReport(res.report);
      } catch (error) {
        setRunError(error instanceof Error ? error.message : '源码规则检查失败');
      } finally {
        setRunningSandbox(false);
      }
    },
    [context?.files, selectedPath],
  );

  async function handleApplyLivePatch(options: {
    targetPath?: string;
    content?: string;
    fixAll?: boolean;
  }) {
    if (applyingPatch) return;
    let writeToDisk = false;
    if (context?.localWorkingTree && !options.fixAll && typeof window !== 'undefined') {
      writeToDisk = window.confirm(
        `当前已连接本机 Git 工作树（${context.localWorkingTree.rootPath}）。\n是否同时将该安全修复补丁受控写回本机磁盘文件（不会自动 git commit，可在「工作树与安检」核对差异）？\n点击「取消」则仅更新代码台内存预览。`,
      );
    }
    setApplyingPatch(true);
    setRunError('');
    try {
      const res = await postJson<StudioApplyPatchResponse>('/api/workbench/studio', {
        action: 'apply-patch',
        targetPath: options.targetPath,
        content: options.content,
        fixAll: options.fixAll,
        ...(writeToDisk ? { writeToDisk: true } : {}),
      });
      setSecurityReport(res.securityReport);
      if (options.fixAll) {
        const allPaths = (context?.files || []).map((f) => f.path);
        setPatchedSuccessFiles(allPaths);
      } else if (res.patchedFile?.path) {
        setPatchedSuccessFiles((prev) => Array.from(new Set([...prev, res.patchedFile.path])));
        setSelectedPath(res.patchedFile.path);
      }
      if (res.writtenToDisk) {
        window.dispatchEvent(new Event('repocare-project-change'));
      }
      await loadContext();
      const verifyTarget = res.patchedFile?.path || selectedPath;
      await refreshSelectedFileContent(verifyTarget);
      onNotify?.(
        res.writtenToDisk
          ? `已受控写回本机工作树磁盘（${res.patchedFile.path}），当前安全评分：${res.securityReport.score}/100`
          : `已将修复补丁更新至工作台预览，当前安全健康评分：${res.securityReport.score}/100`,
      );
      void handleRunSandboxTests(verifyTarget);
    } catch (error) {
      setRunError(error instanceof Error ? error.message : '应用修复补丁失败');
    } finally {
      setApplyingPatch(false);
    }
  }

  const handleSimulateApi = useCallback(
    async (params: {
      ep: ExtractedApiEndpoint;
      query: Record<string, string>;
      body?: unknown;
    }): Promise<StudioApiSimulationResponse | null> => {
      setRunError('');
      try {
        const res = await postJson<{ simulation: StudioApiSimulationResponse }>(
          '/api/workbench/studio',
          {
            action: 'simulate-api',
            method: params.ep.method,
            path: params.ep.path,
            query: params.query,
            reqBody: params.body,
          },
        );
        return res.simulation;
      } catch (error) {
        setRunError(error instanceof Error ? error.message : '本地接口仿真失败');
        return null;
      }
    },
    [],
  );

  async function processImageFile(file: File) {
    const allowed = ['image/png', 'image/jpeg', 'image/webp'] as const;
    if (!allowed.includes(file.type as (typeof allowed)[number])) {
      setRunError('多模态附件仅支持 PNG、JPG、WEBP 格式图片。');
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      setRunError('图片体积请控制在 4MB 以内。');
      return;
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(file);
    });
    setImageAttachment({
      name: file.name,
      mimeType: file.type as 'image/png' | 'image/jpeg' | 'image/webp',
      dataUrl,
      sizeBytes: file.size,
    });
    setRunError('');
  }

  function toggleVoiceInput() {
    if (listening) {
      stopVoiceRef.current?.();
      stopVoiceRef.current = null;
      setListening(false);
      return;
    }
    setRunError('');
    setListening(true);
    const stop = startVoiceDictation({
      onTranscript: (text) => {
        if (text) setCurrentPrompt(text);
      },
      onError: (msg) => {
        setRunError(msg);
        setListening(false);
      },
      onEnd: () => {
        setListening(false);
        stopVoiceRef.current = null;
      },
    });
    if (!stop) setListening(false);
    else stopVoiceRef.current = stop;
  }

  function toggleSpeakResult() {
    if (speaking) {
      stopSpeakingSummary();
      setSpeaking(false);
      return;
    }
    const ok = speakMarkdownSummary(markdownOutput);
    if (!ok) {
      setRunError('当前浏览器暂不支持语音合成或没有可朗读的文本。');
      return;
    }
    setSpeaking(true);
  }

  async function handleRunStream(
    overridePrompt?: string,
    overrideTargetModule?: StudioModuleId,
    targetPath = selectedPath,
  ) {
    if (running) return;
    if (!context?.project) {
      setRunError('请先连接项目。');
      return;
    }
    const targetMod = overrideTargetModule || activeModule;
    const effectiveBackendMode = MODULE_TASK_PRESETS[targetMod].backendMode;
    const effectivePrompt = (
      overridePrompt !== undefined ? overridePrompt : promptByModule[targetMod]
    ).trim();

    if (overridePrompt !== undefined) {
      setPromptByModule((prev) => ({ ...prev, [targetMod]: overridePrompt }));
    }
    if (overrideTargetModule && overrideTargetModule !== activeModule) {
      setSelectedPath(targetPath);
      navigateToStudioModule(overrideTargetModule, targetPath);
    }

    abortStreamRef.current?.abort();
    const controller = new AbortController();
    abortStreamRef.current = controller;

    setJumpHighlightRange(null);
    setRunning(true);
    setRunError('');
    setActiveStage('planning');
    setAgentSteps([]);
    setAgentSummary(null);
    setMarkdownOutput('');
    setToolRecords([]);
    setStreamRagTrace(null);
    setWorkerReport(null);
    setSecurityReport(null);
    setArtifactsByModule((prev) => {
      const next = { ...prev };
      delete next[targetMod];
      return next;
    });
    setRunMeta(null);

    try {
      const response = await fetch('/api/workbench/studio/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          mode: effectiveBackendMode,
          prompt: effectivePrompt,
          selectedPath: targetPath || undefined,
          codeSnippet: codeSnippet.trim() ? codeSnippet.trim() : undefined,
          preferLocalEngine,
          image: imageAttachment || undefined,
        }),
      });

      if (!response.ok || !response.body) {
        const errBody = await response
          .json()
          .catch(() => ({ error: `请求失败 (${response.status})` }));
        throw new Error(errBody.error || '无法建立流式生成连接');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const block of parts) {
          const lines = block.split('\n').filter((line) => line.startsWith('data: '));
          for (const line of lines) {
            let payload: StudioStreamEvent;
            try {
              payload = JSON.parse(line.slice(6)) as StudioStreamEvent;
            } catch {
              continue;
            }
            if (payload.type === 'stage') {
              setActiveStage(payload.stage);
            } else if (payload.type === 'agent_step') {
              setAgentSteps((prev) => {
                const idx = prev.findIndex((item) => item.id === payload.step.id);
                if (idx === -1) return [...prev, payload.step];
                const next = [...prev];
                next[idx] = payload.step;
                return next;
              });
            } else if (payload.type === 'agent_summary') {
              setAgentSummary(payload.summary);
            } else if (payload.type === 'rag') {
              setStreamRagTrace(payload.trace);
              void edgeRerankRagHitsWorker(
                effectivePrompt || 'code',
                payload.trace.hits,
              ).then(setWorkerReport);
            } else if (payload.type === 'tool_call') {
              setToolRecords((prev) => [
                ...prev.filter((r) => r.id !== payload.record.id),
                payload.record,
              ]);
            } else if (payload.type === 'tool_result') {
              setToolRecords((prev) => {
                const idx = prev.findIndex(
                  (r) => r.toolName === payload.record.toolName && r.status === 'running',
                );
                if (idx === -1) return [...prev, payload.record];
                const next = [...prev];
                next[idx] = payload.record;
                return next;
              });
            } else if (payload.type === 'delta') {
              setMarkdownOutput((prev) => prev + payload.text);
            } else if (payload.type === 'security') {
              setSecurityReport(payload.report);
            } else if (payload.type === 'artifact') {
              setArtifactsByModule((prev) => ({
                ...prev,
                [targetMod]: { sourcePath: targetPath, artifact: payload.artifact },
              }));
              if (payload.artifact.patchedFilePath) {
                setSelectedPath(payload.artifact.patchedFilePath);
              }
              if (effectiveBackendMode === 'unit-tests') {
                void handleRunSandboxTests(targetPath);
              }
            } else if (payload.type === 'done') {
              setActiveStage('completed');
              setRunMeta({
                mode: payload.mode === 'llm' ? '大模型协同' : '本地静态+RAG引擎',
                modelLabel: payload.modelLabel,
                durationMs: payload.durationMs,
              });
            } else if (payload.type === 'error') {
              setRunError(payload.message);
            }
          }
        }
      }
    } catch (error) {
      if ((error as Error).name !== 'AbortError') {
        setRunError(error instanceof Error ? error.message : '流式生成发生异常');
      }
      setActiveStage(null);
    } finally {
      setRunning(false);
    }
  }

  async function handleSaveToDrafts() {
    if (!currentArtifact) return;
    setSavingDraft(true);
    try {
      await postJson('/api/workbench/studio', {
        action: 'save-draft',
        title: currentArtifact.title,
        targetPath: currentArtifact.targetPath,
        content: currentArtifact.content,
        mode: activePreset.backendMode,
      });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('repocare-project-change'));
      }
      onNotify?.(`已保存至「草稿与交付」：${currentArtifact.targetPath}`);
    } catch (error) {
      setRunError(error instanceof Error ? error.message : '保存草稿失败');
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleLocalFilePick(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files || []).slice(0, 15);
    if (files.length === 0) return;
    const loaded: Array<{ path: string; content: string }> = [];
    for (const f of files) {
      if (f.size > 48_000) continue;
      const text = await f.text();
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      loaded.push({ path: rel.replace(/\\/g, '/'), content: text });
    }
    if (loaded.length > 0) setLocalFilesInput(loaded);
    event.target.value = '';
  }

  async function handleSubmitLocalImport() {
    setImportingLocal(true);
    setRunError('');
    try {
      const validFiles = localFilesInput.filter((f) => f.path.trim() && f.content.trim());
      if (validFiles.length === 0) throw new Error('请至少提供 1 个非空源码文件。');
      await postJson('/api/workbench/studio', {
        action: 'import-local',
        projectName: localProjectName.trim() || 'local-repo',
        files: validFiles,
      });
      changed();
      setLocalModalOpen(false);
      localImportTriggerRef.current?.focus();
      onNotify?.(`已导入 ${validFiles.length} 个本地源码文件。`);
    } catch (error) {
      setRunError(error instanceof Error ? error.message : '本地工程导入失败');
    } finally {
      setImportingLocal(false);
    }
  }

  const highlightedGraphPaths = useMemo(() => {
    const set = new Set<string>();
    workerReport?.hits.forEach((h) => set.add(h.filePath));
    streamRagTrace?.hits.forEach((h) => set.add(h.filePath));
    exploreRagTrace?.hits.forEach((h) => set.add(h.filePath));
    agentSummary?.verifiedFiles.forEach((p) => set.add(p));
    return Array.from(set);
  }, [workerReport, streamRagTrace, exploreRagTrace, agentSummary]);

  const activeHighlightRanges = useMemo<CodeHighlightRange[]>(() => {
    if (!selectedPath) return [];
    const hits = [
      ...(workerReport?.hits || []),
      ...(streamRagTrace?.hits || []),
      ...(exploreRagTrace?.hits || []),
    ];
    const dedup = new Map<string, CodeHighlightRange>();
    if (jumpHighlightRange) {
      dedup.set(`${jumpHighlightRange.startLine}:${jumpHighlightRange.endLine}`, jumpHighlightRange);
    }
    for (const hit of hits) {
      if (!pathsMatch(hit.filePath, selectedPath)) continue;
      const key = `${hit.startLine}:${hit.endLine}`;
      if (!dedup.has(key)) {
        dedup.set(key, { startLine: hit.startLine, endLine: hit.endLine, score: hit.rrfScore });
      }
    }
    return Array.from(dedup.values());
  }, [selectedPath, workerReport, streamRagTrace, exploreRagTrace, jumpHighlightRange]);

  const activeInspectorFindings = useMemo<CodeAuditFinding[]>(() => {
    if (!securityReport || !selectedPath) return [];
    const sourceLines = fileContent ? fileContent.split(/\r?\n/) : [];
    return securityReport.findings.map((finding) => {
      let matchedLine = finding.line;
      const preview = finding.linePreview?.replace(/^L\d+:\s*/, '').trim();
      if (!matchedLine && preview && sourceLines.length > 0) {
        const idx = sourceLines.findIndex((line) => line.includes(preview));
        if (idx >= 0) matchedLine = idx + 1;
      }
      return {
        filePath: finding.filePath || selectedPath,
        line: matchedLine,
        severity: finding.severity,
        ruleName: `[${finding.rule}] ${finding.message}`,
        suggestion: finding.suggestion,
      };
    });
  }, [securityReport, selectedPath, fileContent]);

  const activeFileMeta = useMemo(
    () => context?.files.find((f) => f.path === selectedPath),
    [context?.files, selectedPath],
  );

  const activeEndpoints = useMemo(
    () =>
      currentArtifact?.endpoints?.length
        ? currentArtifact.endpoints
        : context?.endpointsPreview || [],
    [currentArtifact?.endpoints, context?.endpointsPreview],
  );

  // 基于实时依赖边计算当前选中文件的上游调用影响面（无需渲染 3D/2D 拓扑即可 0ms 评估）
  const computedBlastRadius = useMemo<BlastRadiusReport | null>(() => {
    if (serverBlastRadius && pathsMatch(serverBlastRadius.targetPath, selectedPath)) {
      return serverBlastRadius;
    }
    if (!selectedPath || graphData.edges.length === 0) return null;

    const directSet = new Set<string>();
    const downstreamSet = new Set<string>();
    for (const edge of graphData.edges) {
      if (pathsMatch(edge.to, selectedPath) && !pathsMatch(edge.from, selectedPath)) {
        directSet.add(edge.from);
      }
      if (pathsMatch(edge.from, selectedPath) && !pathsMatch(edge.to, selectedPath)) {
        downstreamSet.add(edge.to);
      }
    }
    const transitiveSet = new Set<string>();
    for (const caller of directSet) {
      for (const edge of graphData.edges) {
        if (
          pathsMatch(edge.to, caller) &&
          !pathsMatch(edge.from, selectedPath) &&
          !directSet.has(edge.from)
        ) {
          transitiveSet.add(edge.from);
        }
      }
    }

    const allAffected = [selectedPath, ...Array.from(directSet), ...Array.from(transitiveSet)];
    const affectedEps = activeEndpoints.filter((ep) =>
      allAffected.some((p) => pathsMatch(ep.sourceFile, p)),
    );
    const totalAffected = directSet.size + transitiveSet.size;

    return {
      targetPath: selectedPath,
      riskScore: Math.min(100, totalAffected * 25 + affectedEps.length * 15),
      riskLevel:
        totalAffected >= 3 ? 'critical' : totalAffected >= 1 ? 'moderate' : 'safe',
      directDependents: Array.from(directSet),
      transitiveDependents: Array.from(transitiveSet),
      downstreamDependencies: Array.from(downstreamSet),
      affectedEndpoints: affectedEps,
      verificationFocus: [],
    };
  }, [activeEndpoints, graphData.edges, selectedPath, serverBlastRadius]);

  // 计算大字号工程指标（支持手动忽略项实时扣减）
  const reviewMetrics = useMemo(() => {
    const baselineRiskCount =
      context?.fileRisks?.reduce((sum, r) => {
        if (patchedSuccessFiles.some((p) => pathsMatch(p, r.path))) return sum;
        if (ignoredFindingIds.has(`prerisk-${r.path}`)) return sum;
        return sum + (r.issueCount || 0);
      }, 0) ?? 0;

    const activeReportCount = securityReport
      ? securityReport.findings.filter((f) => !ignoredFindingIds.has(f.id)).length
      : 0;

    const findingCount =
      patchedSuccessFiles.length > 0 && securityReport?.findings.length === 0
        ? 0
        : securityReport
          ? activeReportCount
          : baselineRiskCount;

    const healthScore = securityReport
      ? activeReportCount === 0
        ? 100
        : securityReport.score
      : patchedSuccessFiles.length > 0 && findingCount === 0
        ? 100
        : Math.max(68, 96 - findingCount * 5);

    const upstreamCount = computedBlastRadius
      ? computedBlastRadius.directDependents.length +
        computedBlastRadius.transitiveDependents.length
      : 0;
    const apiAffectedCount =
      computedBlastRadius?.affectedEndpoints.length ?? 0;

    return {
      healthScore,
      findingCount,
      upstreamCount,
      apiAffectedCount,
    };
  }, [
    computedBlastRadius,
    context?.fileRisks,
    ignoredFindingIds,
    patchedSuccessFiles,
    securityReport,
  ]);

  const hasPipelineActivity = running || activeStage !== null || agentSteps.length > 0;
  const sourceReady = context?.project && !loadingContext && !contextError && context.files.length > 0;
  const architecturePage = sourceReady && activeModule === 'explore';

  const sharedCommandDock = (
    <StudioCommandDock
      quickTasks={activePreset.quickTasks}
      prompt={currentPrompt}
      onPromptChange={setCurrentPrompt}
      placeholder={activePreset.placeholder}
      running={running}
      hasProject={Boolean(context?.project)}
      codeSnippet={codeSnippet}
      onCodeSnippetChange={setCodeSnippet}
      imageAttachment={imageAttachment}
      onRemoveImage={() => setImageAttachment(null)}
      onPickImageFile={(file) => void processImageFile(file)}
      preferLocalEngine={preferLocalEngine}
      onPreferLocalEngineChange={setPreferLocalEngine}
      listening={listening}
      onToggleListening={toggleVoiceInput}
      speaking={speaking}
      canSpeak={Boolean(markdownOutput)}
      onToggleSpeaking={toggleSpeakResult}
      artifact={currentArtifact}
      onRun={(overridePrompt) => void handleRunStream(overridePrompt)}
      onStop={() => abortStreamRef.current?.abort()}
    />
  );

  return (
    <div className={`studio-shell${architecturePage ? ' studio-architecture-page' : ''}`}>
      <header className="studio-clean-header">
        <div className="studio-clean-heading">
          <h1>{architecturePage ? '架构图' : activeWorkspace.label}</h1>
          {context?.project && <p>{architecturePage ? context.project.branch : `${context.project.sourceKind === 'local' ? '本地源码 · ' : ''}${context.project.fullName} · ${context.project.branch}`}</p>}
        </div>

        <div className="studio-clean-actions">
          {architecturePage && <nav aria-label="工作台工具"><Link className="button button-secondary" scroll={false} href={studioModuleHref('api', selectedPath || fileParam)}><FileJson size={15} aria-hidden="true" />API 调试与文档</Link></nav>}
          {sourceReady && hasPipelineActivity && (
            <button
              type="button"
              className="button button-secondary"
              aria-expanded={pipelineExpanded}
              onClick={() => setPipelineExpanded((prev) => !prev)}
            >
              <Cpu size={15} />
              <span>{running ? '查看进度' : '执行记录'}</span>
              <ChevronDown size={14} />
            </button>
          )}

          {sourceReady && activeModule !== 'explore' && activeModule !== 'review' && (
            <button
              type="button"
              className="button button-secondary"
              onClick={() => setCodeDrawerOpen(true)}
            >
              <PanelRightOpen size={15} />
              <span>展开源码栏</span>
            </button>
          )}

          <Link href="/local" className="button button-secondary">工作树与安检</Link>
          {context?.project && !loadingContext && <button
            ref={localImportTriggerRef}
            type="button"
            className="button button-ghost"
            onClick={() => setLocalModalOpen(true)}
          >
            手动导入片段
          </button>}
        </div>
      </header>

      {!architecturePage && <nav className="studio-tool-nav" aria-label="工作台工具">
        {activeWorkspace.modules.map((tool) => (
          <Link
            key={tool.id}
            href={studioModuleHref(tool.id, selectedPath || fileParam)}
            scroll={false}
            aria-current={tool.id === activeModule ? 'page' : undefined}
          >
            <tool.icon size={16} aria-hidden="true" />
            {tool.label}
          </Link>
        ))}
      </nav>}

      {contextError && (
        <div className="studio-error" role="alert">
          {contextError}
          <button className="button button-secondary" onClick={() => void loadContext()}>重试</button>
        </div>
      )}
      {runError && (
        <div className="studio-error" role="alert">
          {runError}
        </div>
      )}

      {sourceReady && hasPipelineActivity && (running || pipelineExpanded) ? (
        <div
          className={`studio-pipeline-dock ${
            pipelineExpanded ? 'is-expanded' : 'is-compact'
          }`}
        >
          <VisualPipelineBar
            running={running}
            activeStage={activeStage}
            agentSteps={agentSteps}
            agentSummary={agentSummary}
            ragTrace={streamRagTrace}
            workerElapsedMs={workerReport?.elapsedMs ?? null}
            toolRecords={toolRecords}
            securityReport={securityReport}
            runMeta={runMeta}
            onJumpToFile={handleOpenFileInDrawer}
          />
        </div>
      ) : null}

      {(loadingContext || context?.verifyingProject) && <p className="studio-onboarding-hint" role="status">{context?.verifyingProject ? `正在确认仓库 ${context.verifyingProject}…` : '正在读取项目…'}</p>}
      {!loadingContext && !contextError && !context?.project && !context?.verifyingProject && (
        <ProjectConnectionPrompt description={activeWorkspace.id === 'architecture' ? '先连接仓库，再查看源码结构、模块依赖和接口。' : '先连接仓库，再审查代码、查看变更和准备测试。'} />
      )}
      {!loadingContext && !contextError && context?.project && !sourceReady && (
        <section className="studio-connect" aria-label="仓库源码">
          <h2>未读取到源码</h2>
          <p>请确认仓库中有可读取的源码文件，或检查访问权限。</p>
          <button className="button button-secondary" onClick={() => void loadContext()}>重新读取</button>
        </section>
      )}

      {/* ====================================================================
       * 1. 代码审查工作台：极简无框双栏（左侧单行文件树 + 右侧纯净源码行内标注 / Diff 对比）
       * ==================================================================== */}
      {sourceReady && activeModule === 'review' && (
        <div className="studio-dedicated-stage">
          <section className="studio-review-summary" aria-label="代码审查工程指标">
            <div className="studio-review-stat">
              <span>待处理问题</span>
              <strong>{reviewMetrics.findingCount}</strong>
            </div>
            <div className="studio-review-stat">
              <span>源码文件</span>
              <strong>{context.files.length}</strong>
            </div>
            <div className="studio-review-stat">
              <span>上游调用模块</span>
              <strong>{reviewMetrics.upstreamCount}</strong>
            </div>
            <div className="studio-review-stat">
              <span>健康度</span>
              <strong>{reviewMetrics.healthScore}/100</strong>
            </div>
          </section>

          <div className="studio-review-workbench">
            <SecurityTelemetryDeck
              files={context.files}
              fileRisks={context.fileRisks}
              securityReport={securityReport}
              patchedFiles={patchedSuccessFiles}
              ignoredIds={ignoredFindingIds}
              selectedPath={selectedPath}
              onSelectFile={(path, line) => {
                setSelectedPath(path);
                setJumpHighlightRange(
                  line ? { startLine: line, endLine: line + 2, score: 1 } : null,
                );
              }}
            />

            <div className="studio-review-main">
              <InlineReviewStage
                selectedPath={selectedPath}
                fileLanguage={activeFileMeta?.language}
                fileContent={fileContent}
                loadingFile={loadingFile}
                running={running}
                fileRisks={context.fileRisks}
                patchedFiles={patchedSuccessFiles}
                ignoredIds={ignoredFindingIds}
                onToggleIgnore={(findingId) => {
                  setIgnoredFindingIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(findingId)) next.delete(findingId);
                    else next.add(findingId);
                    return next;
                  });
                }}
                onClearIgnored={() => setIgnoredFindingIds(new Set())}
                securityReport={securityReport}
                artifact={currentArtifact}
                applyingPatch={applyingPatch}
                savingDraft={savingDraft}
                patchedFilesCount={patchedSuccessFiles.length}
                blastRadius={computedBlastRadius}
                sandboxReport={selectedSandboxReport}
                runningSandbox={runningSandbox}
                onSelectFile={(path) => {
                  setSelectedPath(path);
                  setJumpHighlightRange(null);
                }}
                onRunScan={(promptOverride) => void handleRunStream(promptOverride)}
                onApplyPatch={(opts) => void handleApplyLivePatch(opts)}
                onRunSandbox={() => void handleRunSandboxTests(selectedPath)}
                onSwitchMode={(target) => {
                  if (target === 'unit-tests') navigateToStudioModule('testing');
                  else if (target === 'api-docs') navigateToStudioModule('api');
                  else
                    navigateToStudioModule('explore', selectedPath, true);
                }}
                onSaveDraft={() => void handleSaveToDrafts()}
                onNotify={onNotify}
              />
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
       * 2. 架构与依赖图工作台：100% 全宽 3D/2D/Mermaid 画布 + 右侧滑出源码抽屉
       * ==================================================================== */}
      {sourceReady && activeModule === 'explore' && (
        <div className="studio-dedicated-stage">
          <ExploreGraphWorkspace
            files={context.files}
            graphNodes={graphData.nodes}
            graphEdges={graphData.edges}
            fileRisks={context.fileRisks}
            patchedFiles={patchedSuccessFiles}
            selectedPath={selectedPath}
            fileContent={fileContent}
            loadingFile={loadingFile}
            highlightedGraphPaths={highlightedGraphPaths}
            highlightRanges={activeHighlightRanges}
            findings={activeInspectorFindings}
            drawerOpen={codeDrawerOpen}
            onDrawerOpenChange={setCodeDrawerOpen}
            defaultLens={modeParam === 'architecture' ? 'blueprint' : '3d'}
            blueprintSlot={
              <div className="studio-dedicated-stage">
                <LiveArchitectureStage
                  running={running}
                  artifact={currentArtifact?.mermaidCode ? currentArtifact : null}
                  securityReport={securityReport}
                  graphNodes={graphData.nodes}
                  graphEdges={graphData.edges}
                  selectedPath={selectedPath}
                  savingDraft={savingDraft}
                  onRunArchitecture={() => void handleRunStream()}
                  onJumpToSource={handleOpenFileInDrawer}
                  onGenerateTestForModule={(filePath) => {
                    void handleRunStream(
                      `针对高耦合模块 ${filePath} 生成覆盖核心分支与异常边界的单元测试。`,
                      'testing',
                      filePath,
                    );
                  }}
                  onSaveDraft={() => void handleSaveToDrafts()}
                />
                {sharedCommandDock}
              </div>
            }
            onSelectPath={(path) => setSelectedPath(path)}
            onRunSemanticSearch={handleSemanticRadarSearch}
            localWorkingTree={context.localWorkingTree}
            defaultDiffBlastOpen={searchParams.get('diffBlast') === '1'}
            onJumpToTestFile={(testPath) => {
              setSelectedPath(testPath);
              navigateToStudioModule('testing', testPath, false);
            }}
            onNotify={onNotify}
          />

        </div>
      )}

      {/* ====================================================================
       * 3. 单元测试工作台：全宽测试概览与断言详情 + 右侧滑出源码抽屉
       * ==================================================================== */}
      {sourceReady && activeModule === 'testing' && (
        <div className="studio-dedicated-stage">
          <div className="studio-module-toolbar">
            <div className="studio-module-toolbar-left">
              <label htmlFor="testing-target-select" className="studio-toolbar-label">
                目标被测文件：
              </label>
              <select
                id="testing-target-select"
                className="studio-select studio-select-inline"
                value={selectedPath}
                onChange={(e) => setSelectedPath(e.target.value)}
              >
                {context.files.map((file) => (
                  <option key={file.path} value={file.path}>
                    {file.path}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <LiveTestStage
            selectedPath={selectedPath}
            fileLanguage={activeFileMeta?.language}
            fileContent={fileContent}
            running={running}
            artifact={currentArtifact?.kind === 'unit-test' ? currentArtifact : null}
            sandboxReport={selectedSandboxReport}
            runningSandbox={runningSandbox}
            applyingPatch={applyingPatch}
            savingDraft={savingDraft}
            onGenerateTests={() => void handleRunStream()}
            onRunSandbox={() => void handleRunSandboxTests(selectedPath)}
            onApplyFixAllAndRerun={() => void handleApplyLivePatch({ fixAll: true })}
            onOpenCodeDrawer={() => setCodeDrawerOpen(true)}
            onSaveDraft={() => void handleSaveToDrafts()}
            onNotify={onNotify}
          />

          {sharedCommandDock}

        </div>
      )}

      {/* ====================================================================
       * 4. API 调试与文档工作台：专注的接口调试与 OpenAPI 导出台 + 右侧滑出源码抽屉
       * ==================================================================== */}
      {sourceReady && activeModule === 'api' && (
        <div className="studio-dedicated-stage">
          <LiveApiStage
            endpoints={activeEndpoints}
            openapiYaml={currentArtifact?.openapiYaml}
            running={running}
            applyingPatch={applyingPatch}
            savingDraft={savingDraft}
            hasArtifact={Boolean(currentArtifact)}
            onJumpToSource={(path) => handleOpenFileInDrawer(path)}
            onGenerateTestForEndpoint={(ep) => {
              void handleRunStream(
                `针对路由文件 ${ep.sourceFile} 中的 ${ep.method} ${ep.path} 接口生成正常响应与异常参数边界单元测试。`,
                'testing',
                ep.sourceFile,
              );
            }}
            onSimulateApi={handleSimulateApi}
            onApplyFixAll={() => handleApplyLivePatch({ fixAll: true })}
            onGenerateOpenApi={() => void handleRunStream()}
            onSaveDraft={() => void handleSaveToDrafts()}
            onNotify={onNotify}
          />

        </div>
      )}

      {sourceReady && (activeModule === 'testing' || activeModule === 'api') && (
        <StudioCodeDrawer
          open={codeDrawerOpen}
          onOpenChange={setCodeDrawerOpen}
          title={activeModule === 'testing' ? '被测模块源码' : '路由处理函数源码'}
          selectedPath={selectedPath}
          files={context.files}
          onSelectFile={setSelectedPath}
        >
          <CodeInspector
            path={selectedPath}
            language={activeFileMeta?.language}
            content={loadingFile ? '// 正在读取文件源码...' : fileContent || '// 空文件'}
            highlightRanges={activeHighlightRanges}
            findings={activeInspectorFindings}
            onCopy={() => onNotify?.(`已复制源码：${selectedPath}`)}
          />
        </StudioCodeDrawer>
      )}

      {/* 本地源码导入弹窗 */}
      {localModalOpen && (
        <div
          className="studio-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="studio-local-modal-title"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setLocalModalOpen(false);
              localImportTriggerRef.current?.focus();
              return;
            }
            if (e.key === 'Tab') {
              const focusable = e.currentTarget.querySelectorAll<HTMLElement>(
                'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
              );
              if (!focusable.length) return;
              const first = focusable[0];
              const last = focusable[focusable.length - 1];
              if (e.shiftKey && document.activeElement === first) {
                e.preventDefault();
                last.focus();
              } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
              }
            }
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setLocalModalOpen(false);
              localImportTriggerRef.current?.focus();
            }
          }}
        >
          <div className="studio-modal">
            <div className="studio-modal-head">
              <div>
                <h2 id="studio-local-modal-title">导入本地源码文件</h2>
                <p className="studio-modal-desc">
                  选择本地代码文件后自动解析模块依赖关系与导出符号。
                </p>
              </div>
              <button
                type="button"
                className="studio-chip-btn"
                aria-label="关闭导入弹窗"
                onClick={() => {
                  setLocalModalOpen(false);
                  localImportTriggerRef.current?.focus();
                }}
              >
                <X size={16} />
              </button>
            </div>

            <div>
              <label htmlFor="local-proj-name" className="studio-modal-label">
                工程名称
              </label>
              <input
                id="local-proj-name"
                type="text"
                autoFocus
                className="studio-input"
                value={localProjectName}
                onChange={(e) => setLocalProjectName(e.target.value)}
              />
            </div>

            <div className="studio-modal-actions">
              <label className="studio-chip-btn">
                <Upload size={14} /> 从磁盘选择多个源码文件
                <input
                  type="file"
                  multiple
                  accept=".ts,.tsx,.js,.jsx,.py,.md,.json,.yml,.yaml"
                  className="studio-file-input-hidden"
                  onChange={handleLocalFilePick}
                />
              </label>
              <button
                type="button"
                className="studio-chip-btn"
                onClick={() =>
                  setLocalFilesInput((prev) => [
                    ...prev,
                    { path: `src/module-${prev.length + 1}.ts`, content: '' },
                  ])
                }
              >
                + 添加源码槽
              </button>
            </div>

            {localFilesInput.map((item, idx) => (
              <div key={idx} className="studio-modal-file-box">
                <div className="studio-modal-file-row">
                  <input
                    type="text"
                    className="studio-input"
                    value={item.path}
                    onChange={(e) => {
                      const val = e.target.value;
                      setLocalFilesInput((prev) =>
                        prev.map((f, i) => (i === idx ? { ...f, path: val } : f)),
                      );
                    }}
                    placeholder="文件路径，如 src/services/auth.ts"
                  />
                  {localFilesInput.length > 1 && (
                    <button
                      type="button"
                      className="studio-chip-btn"
                      onClick={() =>
                        setLocalFilesInput((prev) => prev.filter((_, i) => i !== idx))
                      }
                    >
                      删除
                    </button>
                  )}
                </div>
                <textarea
                  className="studio-textarea studio-textarea-code"
                  value={item.content}
                  onChange={(e) => {
                    const val = e.target.value;
                    setLocalFilesInput((prev) =>
                      prev.map((f, i) => (i === idx ? { ...f, content: val } : f)),
                    );
                  }}
                  placeholder="粘贴源码内容..."
                />
              </div>
            ))}

            <div className="studio-modal-footer">
              <button
                type="button"
                className="studio-chip-btn"
                onClick={() => {
                  setLocalModalOpen(false);
                  localImportTriggerRef.current?.focus();
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="button button-primary"
                disabled={importingLocal || !localFilesInput.some(file => file.path.trim() && file.content.trim())}
                onClick={() => void handleSubmitLocalImport()}
              >
                {importingLocal ? '正在导入源码…' : '导入并进入工作台'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
