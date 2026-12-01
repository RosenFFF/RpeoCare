'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  Activity,
  Boxes,
  CheckCircle2,
  Code2,
  Copy,
  FileCode2,
  FlaskConical,
  Play,
  RefreshCw,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react';
import type {
  ExtractedApiEndpoint,
  SecurityGuardReport,
  StudioApiSimulationResponse,
  StudioArtifact,
} from '@/contracts/studio';
import {
  ArchitectureConstellation,
  type ConstellationEdge,
  type ConstellationNode,
} from './architecture-constellation';
import { ApiGatewayTopology } from './api-gateway-topology';
import { CodeInspector } from './code-inspector';
import "./live-api-stage.css";

/**
 * 按需代码分割懒加载客户端 Mermaid 严格安全渲染器。
 */
const MermaidDiagram = dynamic(
  () => import('./mermaid-diagram').then((mod) => mod.MermaidDiagram),
  {
    ssr: false,
    loading: () => (
      <div className="las-mermaid-loading" role="status">
        正在加载 Mermaid 图表…
      </div>
    ),
  },
);

/**
 * API 文档与本地仿真视图属性。
 */
export interface LiveApiStageProps {
  endpoints: ExtractedApiEndpoint[];
  openapiYaml?: string;
  running: boolean;
  applyingPatch: boolean;
  savingDraft: boolean;
  hasArtifact: boolean;
  onJumpToSource: (filePath: string) => void;
  onGenerateTestForEndpoint: (ep: ExtractedApiEndpoint) => void;
  onSimulateApi: (params: {
    ep: ExtractedApiEndpoint;
    query: Record<string, string>;
    body?: unknown;
  }) => Promise<StudioApiSimulationResponse | null>;
  onApplyFixAll: () => Promise<void>;
  onGenerateOpenApi?: () => void;
  onSaveDraft: () => void;
  onNotify?: (msg: string) => void;
}

/**
 * 架构图与依赖统计视图属性。
 */
export interface LiveArchitectureStageProps {
  running: boolean;
  artifact: StudioArtifact | null;
  securityReport: SecurityGuardReport | null;
  graphNodes: ConstellationNode[];
  graphEdges: ConstellationEdge[];
  selectedPath: string;
  savingDraft: boolean;
  onRunArchitecture: () => void;
  onJumpToSource: (filePath: string) => void;
  onGenerateTestForModule: (filePath: string) => void;
  onSaveDraft: () => void;
}

type ApiViewKind = 'workbench' | 'openapi';
type SimPresetKind = 'normal' | 'stress';
type ArchDiagramKind = 'flowchart' | 'sequence';

/**
 * 架构分层标识的中文展示名称映射。
 */
const ARCH_LAYER_LABELS: Record<string, string> = {
  ui: '交互视图层',
  entry: 'API 路由层',
  api: 'API 路由层',
  service: '核心服务层',
  security: '安全护栏层',
  test: '测试验证层',
  other: '工程模块',
};

/**
 * 提取简短源码路径（保留末尾两段目录与文件名，便于紧凑展示）。
 */
function formatShortSource(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length <= 2 ? parts.join('/') : parts.slice(-2).join('/');
}

/**
 * 生成可直接复制到终端联调的 cURL 命令字符串。
 */
function buildCurlSnippet(ep: ExtractedApiEndpoint): string {
  const queryItems = ep.params
    .filter((p) => p.startsWith('query.'))
    .map((p) => `${p.replace(/^query\./, '')}=demo`);
  const qs = queryItems.length > 0 ? `?${queryItems.join('&')}` : '';
  const url = `http://localhost:3000${ep.path}${qs}`;
  if (['POST', 'PUT', 'PATCH'].includes(ep.method.toUpperCase())) {
    return `curl -X ${ep.method} "${url}" -H "Content-Type: application/json" -d '{"sample":true}'`;
  }
  return `curl -X ${ep.method} "${url}"`;
}

/**
 * 生成可直接粘贴至前端工程的 Fetch 调用代码片段。
 */
function buildFetchSnippet(ep: ExtractedApiEndpoint): string {
  const method = ep.method.toUpperCase();
  if (['POST', 'PUT', 'PATCH'].includes(method)) {
    return [
      `const res = await fetch('${ep.path}', {`,
      `  method: '${method}',`,
      `  headers: { 'Content-Type': 'application/json' },`,
      `  body: JSON.stringify({}),`,
      `});`,
      `const data = await res.json();`,
    ].join('\n');
  }
  return `const res = await fetch('${ep.path}');\nconst data = await res.json();`;
}

/**
 * 按路由和已提取的字段约束生成常规或边界请求示例。
 */
function buildSimulationPreset(
  ep: ExtractedApiEndpoint,
  preset: SimPresetKind,
): { queryText: string; bodyText: string } {
  const method = ep.method.toUpperCase();
  const pathLower = ep.path.toLowerCase();

  if (pathLower.includes('/tasks') && method === 'GET') {
    return {
      queryText:
        preset === 'stress'
          ? 'page=1&pageSize=101'
          : 'page=1&pageSize=10&status=todo',
      bodyText: '{}',
    };
  }

  if (pathLower.includes('/tasks') && method === 'POST') {
    return {
      queryText: '',
      bodyText:
        preset === 'stress'
          ? '{\n  "title": "",\n  "priority": "high",\n  "note": "边界样例：缺少标题"\n}'
          : '{\n  "title": "补充请求参数校验",\n  "priority": "high"\n}',
    };
  }

  if (pathLower.includes('/completions')) {
    return {
      queryText: '',
      bodyText:
        preset === 'stress'
          ? '{\n  "prompt": "",\n  "model": "deepseek-chat"\n}'
          : '{\n  "prompt": "请审查当前路由的鉴权边界与缓存策略",\n  "model": "deepseek-chat"\n}',
    };
  }

  if (pathLower.includes('/session') && method === 'POST') {
    return {
      queryText: '',
      bodyText:
        preset === 'stress'
          ? '{\n  "email": "invalid-email-format"\n}'
          : '{\n  "email": "dev@repocare.ai",\n  "role": "maintainer"\n}',
    };
  }

  // 有结构化字段时，按提取出的约束构造请求示例。
  if (ep.bodySchema && ep.bodySchema.length > 0) {
    const sampleObj: Record<string, unknown> = {};
    for (const field of ep.bodySchema) {
      if (preset === 'stress') {
        if (field.format === 'email') sampleObj[field.name] = 'not-an-email';
        else if (field.type === 'string') sampleObj[field.name] = field.minLength && field.minLength > 0 ? '' : 'x'.repeat((field.maxLength ?? 120) + 10);
        else if (field.type === 'number' || field.type === 'integer') sampleObj[field.name] = field.maximum !== undefined ? field.maximum + 999 : -1;
        else if (field.enumValues && field.enumValues.length > 0) sampleObj[field.name] = '__invalid_enum__';
        else sampleObj[field.name] = null;
      } else {
        if (field.enumValues && field.enumValues.length > 0) sampleObj[field.name] = field.enumValues[0];
        else if (field.format === 'email') sampleObj[field.name] = 'maintainer@repocare.dev';
        else if (field.format === 'uuid') sampleObj[field.name] = '550e8400-e29b-41d4-a716-446655440000';
        else if (field.format === 'uri' || field.format === 'url') sampleObj[field.name] = 'https://github.com/example/repo';
        else if (field.type === 'string') sampleObj[field.name] = `sample_${field.name}`;
        else if (field.type === 'number' || field.type === 'integer') sampleObj[field.name] = field.minimum ?? 1;
        else if (field.type === 'boolean') sampleObj[field.name] = true;
        else if (field.type === 'array') sampleObj[field.name] = [];
        else sampleObj[field.name] = {};
      }
    }
    const qParts = (ep.querySchema || []).map((qf) =>
      preset === 'stress' && qf.maximum !== undefined
        ? `${qf.name}=${qf.maximum + 500}`
        : `${qf.name}=${qf.minimum ?? '1'}`,
    );
    return {
      queryText: qParts.join('&'),
      bodyText: JSON.stringify(sampleObj, null, 2),
    };
  }

  const queryKeys = ep.params
    .filter((p) => p.startsWith('query.'))
    .map((p) => p.replace(/^query\./, ''));
  const defaultNormalQuery =
    queryKeys.length > 0 ? queryKeys.map((k) => `${k}=1`).join('&') : 'page=1&pageSize=10';

  return {
    queryText:
      preset === 'stress'
        ? 'page=1&pageSize=101'
        : method === 'GET' || method === 'DELETE'
          ? defaultNormalQuery
          : '',
    bodyText:
      preset === 'stress'
        ? '{\n  "title": "",\n  "limit": 99999\n}'
        : '{\n  "status": "in_progress"\n}',
  };
}

/**
 * 解析用户输入的 Query 字符串为键值字典。
 */
function parseQueryRecord(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const trimmed = raw.trim().replace(/^\?/, '');
  if (!trimmed) return out;
  const sp = new URLSearchParams(trimmed);
  sp.forEach((value, key) => {
    if (key) out[key] = value;
  });
  return out;
}

/**
 * 解析 JSON 请求体，解析失败时保留原文到 raw 字段。
 */
function parseBodyPayload(raw: string): { parsed: unknown; validJson: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { parsed: undefined, validJson: true };
  try {
    return { parsed: JSON.parse(trimmed), validJson: true };
  } catch {
    return { parsed: { raw: trimmed }, validJson: false };
  }
}

/**
 * 基于已提取的路由和字段生成 OpenAPI 3.0.3 预览。
 */
function synthesizeRealtimeOpenApiYaml(endpoints: ExtractedApiEndpoint[]): string {
  if (endpoints.length === 0) {
    return [
      'openapi: 3.0.3',
      'info:',
      '  title: RepoCare Extracted API Specification',
      '  version: 0.1.0',
      'paths: {}',
    ].join('\n');
  }

  const byPath = new Map<string, ExtractedApiEndpoint[]>();
  for (const ep of endpoints) {
    const bucket = byPath.get(ep.path) ?? [];
    bucket.push(ep);
    byPath.set(ep.path, bucket);
  }

  const lines: string[] = [
    '# 基于源码结构提取的 OpenAPI 3.0.3 契约预览',
    'openapi: 3.0.3',
    'info:',
    '  title: RepoCare OpenAPI Contract Preview',
    '  version: 1.0.0',
    'paths:',
  ];

  byPath.forEach((group, routePath) => {
    lines.push(`  ${routePath}:`);
    for (const ep of group) {
      const methodLower = ep.method.toLowerCase();
      const safeSummary = (ep.summary || `${ep.method} ${ep.path}`).replace(/"/g, "'");
      lines.push(`    ${methodLower}:`);
      lines.push(`      summary: "${safeSummary}"`);
      lines.push(`      x-source-location: "${ep.sourceFile}:${ep.line}"`);
      const queryParams = ep.params.filter((p) => p.startsWith('query.'));
      if (queryParams.length > 0) {
        lines.push('      parameters:');
        for (const qp of queryParams) {
          lines.push(`        - name: ${qp.replace(/^query\./, '')}`);
          lines.push('          in: query');
          lines.push('          schema:');
          lines.push('            type: string');
        }
      }
      if (['POST', 'PUT', 'PATCH'].includes(ep.method.toUpperCase())) {
        lines.push('      requestBody:');
        lines.push('        required: true');
        lines.push('        content:');
        lines.push('          application/json:');
        lines.push('            schema:');
        lines.push('              type: object');
        if (ep.bodySchema && ep.bodySchema.length > 0) {
          const reqFields = ep.bodySchema.filter((f) => f.required).map((f) => f.name);
          if (reqFields.length > 0) {
            lines.push(`              required: [${reqFields.join(', ')}]`);
          }
          lines.push('              properties:');
          for (const f of ep.bodySchema) {
            lines.push(`                ${f.name}:`);
            lines.push(`                  type: ${f.type}`);
            if (f.format) lines.push(`                  format: ${f.format}`);
            if (f.minLength !== undefined) lines.push(`                  minLength: ${f.minLength}`);
            if (f.maxLength !== undefined) lines.push(`                  maxLength: ${f.maxLength}`);
            if (f.minimum !== undefined) lines.push(`                  minimum: ${f.minimum}`);
            if (f.maximum !== undefined) lines.push(`                  maximum: ${f.maximum}`);
            if (f.enumValues && f.enumValues.length > 0) {
              lines.push(`                  enum: [${f.enumValues.join(', ')}]`);
            }
          }
        }
      }
      lines.push('      responses:');
      lines.push("        '200':");
      lines.push(`          description: "${(ep.responseHint || 'OK').replace(/"/g, "'")}"`);
      lines.push("        '400':");
      lines.push('          description: "Invalid parameters or guardrail interception"');
    }
  });

  return lines.join('\n');
}

/**
 * 从模块依赖构造时序示意图，节点不足时使用通用请求示例。
 */
function buildFallbackSequenceDiagram(
  nodes: ConstellationNode[],
  edges: ConstellationEdge[],
): string {
  const cleanId = (raw: string, idx: number) => `M${idx}_${raw.replace(/[^\w]/g, '').slice(-10) || idx}`;
  const picked = nodes.slice(0, 4);
  if (picked.length < 2) {
    return [
      'sequenceDiagram',
      '  participant C as Client',
      '  participant R as API Router',
      '  participant G as Security Guard',
      '  participant S as Core Service',
      '  C->>R: HTTP Request',
      '  R->>G: Schema & Injection Check',
      '  G-->>R: Validation result',
      '  R->>S: Execute Domain Logic',
      '  S-->>C: JSON Response (200 OK)',
    ].join('\n');
  }

  const idMap = new Map<string, string>();
  const lines: string[] = ['sequenceDiagram', '  participant User as Client'];
  picked.forEach((n, idx) => {
    const pid = cleanId(n.label, idx);
    idMap.set(n.id, pid);
    lines.push(`  participant ${pid} as "${n.label.replace(/"/g, '')}"`);
  });

  const firstPid = idMap.get(picked[0].id)!;
  lines.push(`  User->>${firstPid}: 发起业务请求`);

  let linkedCount = 0;
  for (const edge of edges) {
    const fromPid = idMap.get(edge.from);
    const toPid = idMap.get(edge.to);
    if (fromPid && toPid && fromPid !== toPid && linkedCount < 5) {
      lines.push(`  ${fromPid}->>${toPid}: ${edge.label || '调用依赖模块'}`);
      lines.push(`  ${toPid}-->>${fromPid}: 返回处理结果`);
      linkedCount += 1;
    }
  }

  if (linkedCount === 0) {
    for (let i = 0; i < picked.length - 1; i += 1) {
      const a = idMap.get(picked[i].id)!;
      const b = idMap.get(picked[i + 1].id)!;
      lines.push(`  ${a}->>${b}: 分层协同调用`);
      lines.push(`  ${b}-->>${a}: 响应契约数据`);
    }
  }

  lines.push(`  ${firstPid}-->>User: 返回示例响应`);
  return lines.join('\n');
}

/**
 * 根据路由快照预览文档、编辑请求并运行本地仿真。
 */
export function LiveApiStage({
  endpoints,
  openapiYaml,
  running,
  applyingPatch,
  savingDraft,
  hasArtifact,
  onJumpToSource,
  onGenerateTestForEndpoint,
  onSimulateApi,
  onApplyFixAll,
  onGenerateOpenApi,
  onSaveDraft,
  onNotify,
}: LiveApiStageProps): JSX.Element {
  const saveDraftLabel = savingDraft ? '保存中…' : '保存到草稿与交付';
  const [viewMode, setViewMode] = useState<ApiViewKind>('workbench');
  const [methodFilter, setMethodFilter] = useState<string>('ALL');

  const [selectedEpKey, setSelectedEpKey] = useState<string>('');
  const [preset, setPreset] = useState<SimPresetKind>('normal');
  const [queryInput, setQueryInput] = useState<string>('page=1&pageSize=10&status=todo');
  const [bodyInput, setBodyInput] = useState<string>(
    '{\n  "title": "补充请求参数校验",\n  "priority": "high"\n}',
  );

  const [simulating, setSimulating] = useState<boolean>(false);
  const [simResult, setSimResult] = useState<StudioApiSimulationResponse | null>(null);
  const requestIdRef = useRef(0);

  const allMethods = useMemo(
    () => Array.from(new Set(endpoints.map((ep) => ep.method.toUpperCase()))),
    [endpoints],
  );

  const filteredEndpoints = useMemo(() => {
    if (methodFilter === 'ALL') return endpoints;
    return endpoints.filter((ep) => ep.method.toUpperCase() === methodFilter);
  }, [endpoints, methodFilter]);

  const activeEp: ExtractedApiEndpoint | null = useMemo(() => {
    if (endpoints.length === 0) return null;
    const matched = endpoints.find((ep) => `${ep.method}:${ep.path}` === selectedEpKey);
    return matched ?? filteredEndpoints[0] ?? endpoints[0];
  }, [endpoints, filteredEndpoints, selectedEpKey]);

  // 当工程切换或默认端点变更时，同步默认请求载荷并重置跨工程残留响应
  useEffect(() => {
    if (!activeEp) {
      setSimResult(null);
      return;
    }
    const key = `${activeEp.method}:${activeEp.path}`;
    if (key !== selectedEpKey) {
      setSelectedEpKey(key);
      const defaults = buildSimulationPreset(activeEp, 'normal');
      setPreset('normal');
      setQueryInput(defaults.queryText);
      setBodyInput(defaults.bodyText);
      setSimResult(null);
    }
  }, [activeEp, selectedEpKey]);

  /** 仅展示最近一次仿真请求的结果。 */
  const executeSimulation = useCallback(
    async (
      targetEp: ExtractedApiEndpoint,
      rawQuery: string,
      rawBody: string,
    ): Promise<StudioApiSimulationResponse | null> => {
      const requestId = ++requestIdRef.current;
      setSimulating(true);
      setSimResult(null);

      const queryObj = parseQueryRecord(rawQuery);
      const needsBody = ['POST', 'PUT', 'PATCH'].includes(targetEp.method.toUpperCase());
      const bodyObj = needsBody ? parseBodyPayload(rawBody).parsed : undefined;

      try {
        const result = await onSimulateApi({
          ep: targetEp,
          query: queryObj,
          body: bodyObj,
        });
        if (requestId === requestIdRef.current) {
          setSimResult(result);
        }
        return result;
      } finally {
        if (requestId === requestIdRef.current) setSimulating(false);
      }
    },
    [onSimulateApi],
  );

  /**
   * 选中路由、填入示例参数并运行本地仿真。
   */
  const handleSelectAndSend = useCallback(
    (ep: ExtractedApiEndpoint, nextPreset: SimPresetKind) => {
      const epKey = `${ep.method}:${ep.path}`;
      const built = buildSimulationPreset(ep, nextPreset);
      setSelectedEpKey(epKey);
      setPreset(nextPreset);
      setQueryInput(built.queryText);
      setBodyInput(built.bodyText);
      if (viewMode !== 'workbench') {
        setViewMode('workbench');
      }
      void executeSimulation(ep, built.queryText, built.bodyText);
    },
    [executeSimulation, viewMode],
  );

  /**
   * 请求应用全部补丁，再用当前参数重新仿真。
   */
  const handleHealAndRetest = useCallback(async () => {
    if (!activeEp || applyingPatch || simulating) return;
    await onApplyFixAll();
    await executeSimulation(activeEp, queryInput, bodyInput);
  }, [activeEp, applyingPatch, bodyInput, executeSimulation, onApplyFixAll, queryInput, simulating]);

  const effectiveYaml = useMemo(
    () => openapiYaml || synthesizeRealtimeOpenApiYaml(endpoints),
    [endpoints, openapiYaml],
  );

  const supportsBody = Boolean(
    activeEp && ['POST', 'PUT', 'PATCH'].includes(activeEp.method.toUpperCase()),
  );
  const bodyCheck = useMemo(() => parseBodyPayload(bodyInput), [bodyInput]);

  // 计算 4 节点 HTTP 链路的视觉状态
  const isSafePass = Boolean(
    simResult && simResult.status < 400 && simResult.securityVerdict.safe,
  );
  const isGuardIntercepted = Boolean(
    simResult && simResult.status >= 400 && simResult.securityVerdict.safe,
  );
  const needsReview = Boolean(simResult && !simResult.securityVerdict.safe);
  const verdictClass = needsReview || isGuardIntercepted ? 'is-review' : isSafePass ? 'is-green' : '';
  const schemaFields = [
    ...(activeEp?.querySchema ?? []).map(({ name, type, required }) => ({ name: `query.${name}`, type, required })),
    ...(activeEp?.bodySchema ?? []).map(({ name, type, required }) => ({ name: `body.${name}`, type, required })),
  ];
  const describedFields = new Set(schemaFields.map(({ name }) => name));
  if (activeEp?.bodySchema?.length) describedFields.add('body(JSON)');
  const requestFields = [
    ...schemaFields,
    ...(activeEp?.params ?? [])
      .filter((name) => !describedFields.has(name))
      .map((name) => ({ name, type: '未提取', required: undefined })),
  ];

  return (
    <div className="las-root">
      <div className="las-topbar">
        <div className="las-topbar-left">
          <div className="las-capsule-group" role="group" aria-label="API 工作台视图切换">
            <button
              type="button"
              className={`las-capsule-btn ${viewMode === 'workbench' ? 'is-active' : ''}`}
              aria-pressed={viewMode === 'workbench'}
              onClick={() => setViewMode('workbench')}
            >
              本地接口仿真
            </button>
            <button
              type="button"
              className={`las-capsule-btn ${viewMode === 'openapi' ? 'is-active' : ''}`}
              aria-pressed={viewMode === 'openapi'}
              onClick={() => {
                setViewMode('openapi');
                if (!openapiYaml) {
                  onNotify?.('已根据路由快照生成 OpenAPI 3.0.3 预览');
                }
              }}
            >
              OpenAPI 3.0 文档
            </button>
          </div>

          {viewMode === 'workbench' && allMethods.length > 1 && (
            <div className="las-capsule-group" role="group" aria-label="HTTP 方法筛选">
              <button
                type="button"
                className={`las-capsule-btn ${methodFilter === 'ALL' ? 'is-active' : ''}`}
                aria-pressed={methodFilter === 'ALL'}
                onClick={() => setMethodFilter('ALL')}
              >
                全部 ({endpoints.length})
              </button>
              {allMethods.map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`las-capsule-btn ${methodFilter === m ? 'is-active' : ''}`}
                  aria-pressed={methodFilter === m}
                  onClick={() => setMethodFilter(m)}
                >
                  {m}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="las-ep-actions">
          {viewMode === 'openapi' && onGenerateOpenApi && (
            <button
              type="button"
              className="las-btn"
              disabled={running}
              onClick={onGenerateOpenApi}
            >
              <FileCode2 size={13} aria-hidden="true" />
              {running ? '正在生成规范…' : '生成 OpenAPI 规范'}
            </button>
          )}
          {hasArtifact && (
            <button
              type="button"
              className="las-btn las-btn-primary"
              aria-label={saveDraftLabel}
              disabled={savingDraft}
              onClick={onSaveDraft}
            >
              <Save size={13} aria-hidden="true" />
              {saveDraftLabel}
            </button>
          )}
        </div>
      </div>

      {viewMode === 'openapi' ? (
        <>
          {!openapiYaml && (
            <div className="las-openapi-hint">
              <span>
                OpenAPI 3.0.3 预览根据当前快照中的路由和字段生成。
              </span>
            </div>
          )}
          <CodeInspector
            path="docs/openapi.yaml"
            language="yaml"
            content={effectiveYaml}
            onCopy={() => onNotify?.('已复制 OpenAPI 3.0 YAML 契约')}
          />
        </>
      ) : (
        <>
          <ApiGatewayTopology
            endpoints={endpoints}
            activeEndpoint={activeEp}
            simulationResult={simResult}
            simulating={simulating}
            presetKind={preset}
            onSelectEndpoint={(ep) => {
              requestIdRef.current += 1;
              setSimResult(null);
              setSimulating(false);
              const built = buildSimulationPreset(ep, 'normal');
              setSelectedEpKey(`${ep.method}:${ep.path}`);
              setPreset('normal');
              setQueryInput(built.queryText);
              setBodyInput(built.bodyText);
            }}
          />

          {filteredEndpoints.length > 0 ? (
            <div className="las-ep-list" role="list" aria-label="提取出的后端 API 路由列表">
              {filteredEndpoints.map((ep, idx) => {
                const methodLower = ep.method.toLowerCase();
                const shortSrc = formatShortSource(ep.sourceFile);
                const isRowActive =
                  activeEp !== null &&
                  activeEp.method === ep.method &&
                  activeEp.path === ep.path;

                return (
                  <div
                    key={`${ep.method}-${ep.path}-${idx}`}
                    role="listitem"
                    className={`las-ep-row ${isRowActive ? 'is-selected' : ''}`}
                  >
                    <div className="las-ep-info">
                      <span className={`las-method-badge is-${methodLower}`}>
                        {ep.method.toUpperCase()}
                      </span>
                      <code className="las-ep-path">{ep.path}</code>
                      <button
                        type="button"
                        className="las-source-jump"
                        title={`定位至源码：${ep.sourceFile}:${ep.line}`}
                        onClick={() => onJumpToSource(ep.sourceFile)}
                      >
                        <FileCode2 size={11} aria-hidden="true" />
                        <span>
                          {shortSrc}:{ep.line}
                        </span>
                      </button>
                      {ep.summary && <span className="las-ep-summary">{ep.summary}</span>}
                    </div>

                    <div className="las-ep-actions">
                      <button
                        type="button"
                        className={`las-btn ${isRowActive ? 'is-active' : ''}`}
                        onClick={() => handleSelectAndSend(ep, 'normal')}
                      >
                        <Send size={12} aria-hidden="true" />
                        模拟请求
                      </button>
                      <button
                        type="button"
                        className="las-btn"
                        title={buildCurlSnippet(ep)}
                        onClick={() => {
                          void navigator.clipboard.writeText(buildCurlSnippet(ep));
                          onNotify?.(`已复制 ${ep.method} ${ep.path} 的 cURL 命令`);
                        }}
                      >
                        <Terminal size={12} aria-hidden="true" />
                        复制 cURL
                      </button>
                      <button
                        type="button"
                        className="las-btn"
                        onClick={() => {
                          void navigator.clipboard.writeText(buildFetchSnippet(ep));
                          onNotify?.(`已复制 ${ep.method} ${ep.path} 的 Fetch 调用代码`);
                        }}
                      >
                        <Copy size={12} aria-hidden="true" />
                        复制 Fetch
                      </button>
                      <button
                        type="button"
                        className="las-btn"
                        disabled={running}
                        onClick={() => onGenerateTestForEndpoint(ep)}
                      >
                        <FlaskConical size={12} aria-hidden="true" />
                        测此接口
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="las-empty-box">
              <span>当前工程未扫描到匹配筛选条件的 REST 路由端点。</span>
            </div>
          )}

          {activeEp && (
            <section className="las-simulator" aria-label="API 本地请求仿真">
              <div className="las-sim-header">
                <div className="las-sim-target">
                  <span className={`las-method-badge is-${activeEp.method.toLowerCase()}`}>
                    {activeEp.method.toUpperCase()}
                  </span>
                  <code>{activeEp.path}</code>
                </div>

                <div className="las-sim-presets">
                  <button
                    type="button"
                    className={`las-btn ${preset === 'normal' ? 'is-active' : ''}`}
                    aria-pressed={preset === 'normal'}
                    disabled={simulating}
                    onClick={() => handleSelectAndSend(activeEp, 'normal')}
                  >
                    常规参数示例
                  </button>
                  <button
                    type="button"
                    className={`las-btn ${preset === 'stress' ? 'is-active' : ''}`}
                    aria-pressed={preset === 'stress'}
                    disabled={simulating}
                    onClick={() => handleSelectAndSend(activeEp, 'stress')}
                  >
                    边界参数示例
                  </button>
                  <button
                    type="button"
                    className="las-btn las-btn-primary"
                    disabled={simulating}
                    onClick={() => void executeSimulation(activeEp, queryInput, bodyInput)}
                  >
                    <Send size={12} aria-hidden="true" />
                    {simulating ? '正在仿真…' : '运行仿真'}
                  </button>
                </div>
              </div>

              <p className="las-sim-note">本地仿真按快照规则生成示例响应，无需连接目标服务。</p>
              <div className="las-flow-box" aria-label="本地请求仿真步骤">
                <div className="las-flow-track">
                  <div className="las-flow-step">
                    <div className={`las-flow-node ${simResult ? 'is-green' : ''}`}>
                      <span className="las-flow-dot" />
                      <div className="las-flow-copy">
                        <strong>请求参数</strong>
                        <small>
                          {activeEp.method.toUpperCase()} ·{' '}
                          {preset === 'stress' ? '边界示例' : '常规示例'}
                        </small>
                      </div>
                    </div>
                  </div>

                  <div className="las-flow-step">
                    <div className={`las-flow-node ${simResult ? 'is-green' : ''}`}>
                      <span className="las-flow-dot" />
                      <div className="las-flow-copy">
                        <strong>路由来源</strong>
                        <small>
                          {formatShortSource(activeEp.sourceFile)}:L{activeEp.line}
                        </small>
                      </div>
                    </div>
                  </div>

                  <div className="las-flow-step">
                    <div className={`las-flow-node ${verdictClass}`}>
                      <span className="las-flow-dot" />
                      <div className="las-flow-copy">
                        <strong>静态规则</strong>
                        <small>
                          {needsReview
                            ? '需要复核'
                            : isGuardIntercepted
                              ? '仿真返回错误'
                              : isSafePass
                                ? '仿真检查通过'
                                : '等待仿真'}
                        </small>
                      </div>
                    </div>
                  </div>

                  <div className="las-flow-step">
                    <div className={`las-flow-node ${verdictClass}`}>
                      <span className="las-flow-dot" />
                      <div className="las-flow-copy">
                        <strong>仿真响应</strong>
                        <small>
                          {simResult
                            ? `${simResult.status} ${simResult.statusText} · ${simResult.durationMs} ms`
                            : simulating
                              ? '正在仿真…'
                              : '尚未运行'}
                        </small>
                      </div>
                    </div>
                  </div>
                </div>

                {simResult && !simResult.securityVerdict.safe && (
                  <div className="las-breach-bar" role="status">
                    <div className="las-breach-copy">
                      <ShieldAlert size={14} aria-hidden="true" />
                      <span>{simResult.securityVerdict.detail}</span>
                    </div>
                    <button
                      type="button"
                      className="las-btn"
                      disabled={applyingPatch || simulating}
                      onClick={() => void handleHealAndRetest()}
                    >
                      <Wrench size={12} aria-hidden="true" />
                      {applyingPatch ? '正在应用补丁…' : '应用全部补丁并重新仿真'}
                    </button>
                  </div>
                )}
              </div>

              <div className="las-io-grid">
                <div className="las-pane">
                  <div className="las-field-head">
                    <label htmlFor="las-query-input">Query 参数</label>
                    <span>URLSearchParams</span>
                  </div>
                  <input
                    id="las-query-input"
                    type="text"
                    className="las-mono-input"
                    value={queryInput}
                    onChange={(e) => setQueryInput(e.target.value)}
                    placeholder="如 page=1&pageSize=10"
                  />

                  {supportsBody && (
                    <>
                      <div className="las-field-head">
                        <label htmlFor="las-body-input">JSON Body</label>
                        <span>{bodyCheck.validJson ? 'JSON 格式有效' : '原文将放入 raw 字段'}</span>
                      </div>
                      <textarea
                        id="las-body-input"
                        className="las-mono-textarea"
                        value={bodyInput}
                        onChange={(e) => setBodyInput(e.target.value)}
                        placeholder='{"key": "value"}'
                      />
                    </>
                  )}
                  {requestFields.length > 0 && (
                    <table className="las-params">
                      <caption>路由参数</caption>
                      <thead>
                        <tr>
                          <th scope="col">字段</th>
                          <th scope="col">类型</th>
                          <th scope="col">必填</th>
                        </tr>
                      </thead>
                      <tbody>
                        {requestFields.map((field, index) => (
                          <tr key={`${field.name}-${index}`}>
                            <td><code>{field.name}</code></td>
                            <td>{field.type}</td>
                            <td>{field.required === undefined ? '未提取' : field.required ? '是' : '否'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>

                <div className="las-pane" aria-busy={simulating}>
                  {simResult ? (
                    <>
                      <div className="las-res-head">
                        <div className="las-res-badges">
                          <span
                            className={`las-badge ${
                              simResult.status < 300
                                ? 'is-ok'
                                : simResult.status < 500
                                  ? 'is-warn'
                                  : 'is-err'
                            }`}
                          >
                            HTTP {simResult.status} {simResult.statusText}
                          </span>
                          <span className="las-badge">{simResult.durationMs} ms</span>
                          <span
                            className={`las-badge ${
                              simResult.securityVerdict.safe ? 'is-ok' : 'is-warn'
                            }`}
                            title={simResult.securityVerdict.detail}
                          >
                            {simResult.securityVerdict.badge}
                          </span>
                        </div>

                        <button
                          type="button"
                          className="las-btn"
                          onClick={() => {
                            void navigator.clipboard.writeText(
                              JSON.stringify(simResult.responseBody, null, 2),
                            );
                            onNotify?.('已复制格式化响应 JSON');
                          }}
                        >
                          <Copy size={11} aria-hidden="true" />
                          复制 JSON
                        </button>
                      </div>

                      <pre className="las-res-pre">
                        <code>{JSON.stringify(simResult.responseBody, null, 2)}</code>
                      </pre>
                    </>
                  ) : (
                    <>
                      <div className="las-response-title">仿真响应</div>
                      <div className="las-empty-box">
                        <span>{simulating ? '正在生成示例响应…' : '运行仿真后可查看 HTTP 状态码和响应内容。'}</span>
                        <button
                          type="button"
                          className="las-btn las-btn-primary"
                          disabled={simulating}
                          onClick={() => handleSelectAndSend(activeEp, 'normal')}
                        >
                          <Send size={12} aria-hidden="true" />
                          模拟 {activeEp.method} {activeEp.path}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

/**
 * 展示模块依赖、生成的架构图和静态检查结果。
 */
export function LiveArchitectureStage({
  running,
  artifact,
  securityReport,
  graphNodes,
  graphEdges,
  selectedPath,
  savingDraft,
  onRunArchitecture,
  onJumpToSource,
  onGenerateTestForModule,
  onSaveDraft,
}: LiveArchitectureStageProps): JSX.Element {
  const saveDraftLabel = savingDraft ? '保存中…' : '保存到草稿与交付';
  const [diagramKind, setDiagramKind] = useState<ArchDiagramKind>('flowchart');

  const fallbackSequence = useMemo(
    () => buildFallbackSequenceDiagram(graphNodes, graphEdges),
    [graphNodes, graphEdges],
  );

  // 优先使用架构摘要中的依赖统计，缺失时按当前依赖图计算前四项。
  const hotspots = useMemo(() => {
    if (artifact?.architectureSummary?.hotspots?.length) {
      return artifact.architectureSummary.hotspots.slice(0, 4);
    }
    if (graphNodes.length === 0) return [];

    const inboundMap = new Map<string, number>();
    const outboundMap = new Map<string, number>();
    for (const edge of graphEdges) {
      outboundMap.set(edge.from, (outboundMap.get(edge.from) ?? 0) + 1);
      inboundMap.set(edge.to, (inboundMap.get(edge.to) ?? 0) + 1);
    }

    return graphNodes
      .filter((n) => Boolean(n.path))
      .map((n) => ({
        path: n.path!,
        layer: n.group || 'other',
        inbound: inboundMap.get(n.id) ?? 0,
        outbound: outboundMap.get(n.id) ?? 0,
      }))
      .sort((a, b) => b.inbound + b.outbound - (a.inbound + a.outbound))
      .slice(0, 4);
  }, [artifact?.architectureSummary?.hotspots, graphEdges, graphNodes]);

  const hasMermaid = Boolean(artifact?.mermaidCode);

  return (
    <div className="larch-root">
      {!hasMermaid ? (
        <>
          <div className="larch-launch-bar">
            <div className="larch-launch-info">
              <Boxes size={16} aria-hidden="true" />
              <strong>模块依赖预览</strong>
              <span className="las-badge is-accent">
                {graphNodes.length} 个模块 · {graphEdges.length} 条依赖边
              </span>
            </div>

            <button
              type="button"
              className="las-btn las-btn-primary"
              disabled={running}
              onClick={onRunArchitecture}
            >
              <Play size={13} aria-hidden="true" />
              {running ? '正在生成架构图…' : '生成 Mermaid 架构图'}
            </button>
          </div>

          <div className="larch-constellation-box">
            <ArchitectureConstellation
              nodes={graphNodes}
              edges={graphEdges}
              activeFilePath={selectedPath || null}
              onSelectPath={onJumpToSource}
            />
          </div>
        </>
      ) : (
        <>
          {securityReport && (
            <section className="larch-security-strip" aria-label="架构产物静态检查">
              <div className="larch-security-badges">
                <span
                  className={`las-badge ${
                    securityReport.score >= 85
                      ? 'is-ok'
                      : securityReport.score >= 60
                        ? 'is-warn'
                        : 'is-err'
                  }`}
                >
                  <ShieldCheck size={13} aria-hidden="true" />
                  静态检查评分 {securityReport.score}/100
                </span>

                <span className="las-badge is-accent">
                  <CheckCircle2 size={12} aria-hidden="true" />
                  {securityReport.referencedPaths.length > 0
                    ? `引用路径匹配率 ${Math.round(securityReport.verifiedReferenceRate * 100)}%`
                    : '未提取引用路径'}
                </span>

                <span
                  className={`las-badge ${
                    securityReport.findings.length === 0 ? 'is-ok' : 'is-warn'
                  }`}
                >
                  {securityReport.findings.length === 0
                    ? '静态检查未报告问题'
                    : `${securityReport.findings.length} 项静态检查发现`}
                </span>
              </div>

              {artifact?.architectureSummary && (
                <span className="las-badge">
                  {artifact.architectureSummary.totalModules} 模块 ·{' '}
                  {artifact.architectureSummary.totalEdges} 条依赖
                </span>
              )}
            </section>
          )}

          <div className="larch-topbar">
            <div className="las-capsule-group" role="group" aria-label="架构图表类型切换">
              <button
                type="button"
                className={`las-capsule-btn ${diagramKind === 'flowchart' ? 'is-active' : ''}`}
                aria-pressed={diagramKind === 'flowchart'}
                onClick={() => setDiagramKind('flowchart')}
              >
                模块依赖拓扑图
              </button>
              <button
                type="button"
                className={`las-capsule-btn ${diagramKind === 'sequence' ? 'is-active' : ''}`}
                aria-pressed={diagramKind === 'sequence'}
                onClick={() => setDiagramKind('sequence')}
              >
                核心请求时序图
              </button>
            </div>

            <div className="las-ep-actions">
              <button
                type="button"
                className="las-btn"
                disabled={running}
                onClick={onRunArchitecture}
              >
                <RefreshCw size={12} aria-hidden="true" />
                重新生成架构图
              </button>
              <button
                type="button"
                className="las-btn las-btn-primary"
                aria-label={saveDraftLabel}
                disabled={savingDraft}
                onClick={onSaveDraft}
              >
                <Save size={13} aria-hidden="true" />
                {saveDraftLabel}
              </button>
            </div>
          </div>

          <MermaidDiagram
            code={
              diagramKind === 'sequence'
                ? artifact?.mermaidSequence || fallbackSequence
                : artifact!.mermaidCode!
            }
            title={
              diagramKind === 'sequence'
                ? `${artifact?.title || '系统架构'} · ${artifact?.mermaidSequence ? '请求时序图' : '请求时序示意图'}`
                : artifact?.title || '模块依赖拓扑图'
            }
          />

          {hotspots.length > 0 && (
            <section className="larch-hotspots" aria-label="模块依赖统计">
              <div className="larch-hotspots-head">
                <span className="larch-hotspots-head-title">
                  <Activity size={14} aria-hidden="true" />
                  模块依赖统计
                </span>
                <span className="las-badge">按依赖总数降序</span>
              </div>

              <div className="larch-hotspots-grid">
                {hotspots.map((item) => {
                  const degree = item.inbound + item.outbound;
                  const layerText = ARCH_LAYER_LABELS[item.layer] || item.layer;

                  return (
                    <article key={item.path} className="larch-hotspot-card">
                      <div className="larch-hotspot-top">
                        <code title={item.path}>{formatShortSource(item.path)}</code>
                        <span className="las-badge">{layerText}</span>
                      </div>

                      <div className="larch-hotspot-metrics">
                        <span>
                          扇入 {item.inbound} · 扇出 {item.outbound}
                        </span>
                        <span>合计 {degree}</span>
                      </div>

                      <div className="larch-hotspot-actions">
                        <button
                          type="button"
                          className="las-btn"
                          onClick={() => onJumpToSource(item.path)}
                        >
                          <Code2 size={12} aria-hidden="true" />
                          查看源码
                        </button>
                        <button
                          type="button"
                          className="las-btn"
                          disabled={running}
                          onClick={() => onGenerateTestForModule(item.path)}
                        >
                          <FlaskConical size={12} aria-hidden="true" />
                          生成单测
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
