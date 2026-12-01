'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  Cpu,
  Globe,
  Info,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  McpInvocationRecord,
  McpJsonRpcRequest,
  McpServerConfig,
  McpToolDefinition,
} from '@/contracts/mcp';
import {
  detectBrowserAiCapabilities,
  type BrowserAiCapabilities,
} from '@/features/studio/client-capabilities';
import './mcp-settings.css';

interface McpOverviewPayload {
  protocol: string;
  endpoint: string;
  builtinTools: McpToolDefinition[];
  externalServers: McpServerConfig[];
}

interface ToolRunOutcome {
  record: McpInvocationRecord;
  data: unknown;
}

const CATEGORY_LABELS: Record<McpToolDefinition['category'], string> = {
  rag: 'RAG 检索',
  architecture: '架构分析',
  'api-docs': 'API 清单',
  security: '安全护栏',
  testing: '测试骨架',
};

const INVOCATION_STATUS: Record<McpInvocationRecord['status'], string> = {
  running: '进行中',
  success: '成功',
  error: '失败',
};

const FIELD_LABELS: Record<string, string> = {
  query: '检索词',
  topK: '切片数 topK',
  pathFilter: '路径过滤',
  diagramType: '图表类型',
  filePath: '源码路径',
  content: '源码片段',
};

const FIELD_PLACEHOLDERS: Record<string, string> = {
  query: 'API auth security SQL',
  topK: '5',
  pathFilter: 'tasks / auth',
  filePath: 'src/app/api/tasks/route.ts',
  content: '可选：粘贴待扫描代码片段（留空则扫描仓库）',
};

/**
 * 发起 /api/mcp 请求并统一解析结构化错误信息。
 */
async function mcpRequest<T>(body?: unknown): Promise<T> {
  const res = await fetch(
    '/api/mcp',
    body === undefined
      ? { cache: 'no-store' }
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  const value = await res.json().catch(() => ({ error: 'MCP 服务响应无效' }));
  if (!res.ok) throw new Error(value.error || 'MCP 请求失败');
  return value as T;
}

/**
 * 安全写入系统剪贴板，兼容非 HTTPS 或受限测试环境。
 */
async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到临时文本域复制
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.className = 'visually-hidden';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 根据工具的 JSON Schema 生成默认试跑参数。
 */
function buildDefaultToolArgs(tool: McpToolDefinition): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  const properties = tool.inputSchema?.properties || {};

  if (tool.name === 'rag_search_code') {
    return { query: 'API auth security SQL', topK: 5 };
  }
  if (tool.name === 'analyze_module_architecture') {
    return { diagramType: 'flowchart' };
  }

  for (const [key, prop] of Object.entries(properties)) {
    if (prop.enum && prop.enum.length > 0) {
      defaults[key] = prop.enum[0];
    } else if (prop.type === 'number') {
      defaults[key] = 5;
    } else if (key === 'filePath') {
      defaults[key] = '';
    } else if (key === 'query') {
      defaults[key] = 'API auth security';
    }
  }
  return defaults;
}

/**
 * 清理空字符串可选字段，避免发送冗余空参数。
 */
function sanitizeToolArgs(
  tool: McpToolDefinition,
  rawArgs: Record<string, unknown>,
): Record<string, unknown> {
  const required = new Set(tool.inputSchema?.required || []);
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue;
    if (typeof value === 'string' && value.trim() === '' && !required.has(key)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

/**
 * 标准 MCP (Model Context Protocol JSON-RPC 2.0) 可视化拓扑与工具试跑控制台。
 */
export function McpSettings() {
  const [data, setData] = useState<McpOverviewPayload | null>(null);
  const [capabilities, setCapabilities] = useState<BrowserAiCapabilities | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<ReactNode>('');
  const [origin, setOrigin] = useState('');
  const [copiedKey, setCopiedKey] = useState<'' | 'endpoint' | 'ide' | 'rpc' | 'result'>('');

  // 注册外部 MCP Server 表单状态
  const [name, setName] = useState('');
  const [endpointUrl, setEndpointUrl] = useState('');
  const [savingServer, setSavingServer] = useState(false);
  const [probingId, setProbingId] = useState('');

  // 每个工具保留独立的参数草稿。
  const [selectedToolName, setSelectedToolName] = useState<string | null>(null);
  const [argsByTool, setArgsByTool] = useState<Record<string, Record<string, unknown>>>({});
  const [rawJsonText, setRawJsonText] = useState('{}');
  const [jsonError, setJsonError] = useState('');
  const [rpcSeq, setRpcSeq] = useState(1);

  // 调用记录与调用状态指示
  const [runningTool, setRunningTool] = useState('');
  const [toolResult, setToolResult] = useState<ToolRunOutcome | null>(null);
  const [topoPulse, setTopoPulse] = useState(false);
  const pulseTimerRef = useRef<number | null>(null);

  /**
   * 短暂标记最近发生调用的链路。
   */
  function triggerTopologyPulse() {
    setTopoPulse(true);
    if (pulseTimerRef.current) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(() => {
      setTopoPulse(false);
    }, 2800);
  }

  /**
   * 刷新内置工具注册表与外部 MCP Server 状态。
   */
  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const payload = await mcpRequest<McpOverviewPayload>();
      setData(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法加载 MCP 配置');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setOrigin(window.location.origin);
    void refresh();
    void detectBrowserAiCapabilities().then(setCapabilities);
    return () => {
      if (pulseTimerRef.current) window.clearTimeout(pulseTimerRef.current);
    };
  }, []);

  /**
   * 标记某项复制按钮短暂进入“已复制”视觉反馈。
   */
  async function handleCopy(
    key: 'endpoint' | 'ide' | 'rpc' | 'result',
    text: string,
    label: string,
  ) {
    const ok = await copyToClipboard(text);
    if (!ok) {
      setError(`当前浏览器环境不支持自动复制${label}，请手动选中复制。`);
      return;
    }
    setCopiedKey(key);
    setNotice(`已复制${label}。`);
    window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? '' : current));
    }, 2000);
  }

  const selectedTool =
    (data?.builtinTools || []).find((item) => item.name === selectedToolName) || null;
  const activeArgs = selectedTool
    ? (argsByTool[selectedTool.name] ?? buildDefaultToolArgs(selectedTool))
    : {};

  /**
   * 展开或收起工具参数表单。
   */
  function handleSelectTool(tool: McpToolDefinition) {
    if (selectedToolName === tool.name) {
      setSelectedToolName(null);
      return;
    }
    setSelectedToolName(tool.name);
    const nextArgs = argsByTool[tool.name] ?? buildDefaultToolArgs(tool);
    setArgsByTool((prev) => (prev[tool.name] ? prev : { ...prev, [tool.name]: nextArgs }));
    setRawJsonText(JSON.stringify(nextArgs, null, 2));
    setJsonError('');
  }

  /**
   * 将表单参数同步到 JSON 编辑器与请求预览。
   */
  function handleQuickArgChange(tool: McpToolDefinition, key: string, value: unknown) {
    const current = argsByTool[tool.name] ?? buildDefaultToolArgs(tool);
    const updated: Record<string, unknown> = { ...current };
    if (value === '' || value === undefined || Number.isNaN(value)) {
      delete updated[key];
    } else {
      updated[key] = value;
    }
    setArgsByTool((prev) => ({ ...prev, [tool.name]: updated }));
    setRawJsonText(JSON.stringify(updated, null, 2));
    setJsonError('');
  }

  /**
   * 将有效的 JSON 对象同步到参数表单。
   */
  function handleRawJsonChange(tool: McpToolDefinition, text: string) {
    setRawJsonText(text);
    if (!text.trim()) {
      setArgsByTool((prev) => ({ ...prev, [tool.name]: {} }));
      setJsonError('');
      return;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonError('根节点须为 JSON 对象');
        return;
      }
      setArgsByTool((prev) => ({
        ...prev,
        [tool.name]: parsed as Record<string, unknown>,
      }));
      setJsonError('');
    } catch {
      setJsonError('JSON 语法无效，请检查引号、逗号和括号。');
    }
  }

  /**
   * 恢复当前工具的推荐默认参数。
   */
  function handleResetToolArgs(tool: McpToolDefinition) {
    const defaults = buildDefaultToolArgs(tool);
    setArgsByTool((prev) => ({ ...prev, [tool.name]: defaults }));
    setRawJsonText(JSON.stringify(defaults, null, 2));
    setJsonError('');
  }

  /**
   * 执行内置 MCP 工具，并显示服务端返回的调用记录。
   */
  async function handleInvokeBuiltin(
    tool: McpToolDefinition,
    transportMode: 'workbench' | 'jsonrpc' = 'workbench',
  ) {
    if (selectedToolName === tool.name && jsonError) {
      setError('请先修正参数 JSON 语法错误，再执行调用。');
      return;
    }

    setRunningTool(tool.name);
    setError('');
    triggerTopologyPulse();
    const candidateArgs = argsByTool[tool.name] ?? buildDefaultToolArgs(tool);
    const cleanedArgs = sanitizeToolArgs(tool, candidateArgs);

    try {
      if (transportMode === 'jsonrpc') {
        const rpcPayload: McpJsonRpcRequest = {
          jsonrpc: '2.0',
          id: rpcSeq,
          method: 'tools/call',
          params: {
            name: tool.name,
            arguments: cleanedArgs,
          },
        };
        setRpcSeq((seq) => seq + 1);
        const rpcResponse = await mcpRequest<{
          result?: {
            isError?: boolean;
            structuredContent?: unknown;
            content?: Array<{ type: string; text: string }>;
            _meta?: { invocation?: McpInvocationRecord };
          };
          error?: { message?: string };
        }>(rpcPayload);

        if (rpcResponse.error) {
          throw new Error(rpcResponse.error.message || 'JSON-RPC 调用返回错误');
        }

        const record: McpInvocationRecord = rpcResponse.result?._meta?.invocation || {
          id: `rpc-${rpcSeq}`,
          toolName: tool.name,
          source: 'builtin-mcp',
          argsSummary: JSON.stringify(cleanedArgs),
          status: rpcResponse.result?.isError ? 'error' : 'success',
          durationMs: 0,
          resultPreview: 'JSON-RPC 2.0 响应完成',
          timestamp: new Date().toISOString(),
        };
        const resultData =
          rpcResponse.result?.structuredContent ?? rpcResponse.result?.content ?? rpcResponse.result;
        setToolResult({ record, data: resultData });
        triggerTopologyPulse();
        setNotice(<>JSON-RPC 2.0 调用{INVOCATION_STATUS[record.status]} · <span className="mcp-duration">{record.durationMs} ms</span></>);
        return;
      }

      const outcome = await mcpRequest<ToolRunOutcome>({
        action: 'invoke-builtin',
        toolName: tool.name,
        args: cleanedArgs,
      });
      setToolResult(outcome);
      triggerTopologyPulse();
      setNotice(<>MCP 工具试跑{INVOCATION_STATUS[outcome.record.status]} · <span className="mcp-duration">{outcome.record.durationMs} ms</span></>);
    } catch (err) {
      setError(err instanceof Error ? err.message : '调用工具失败');
    } finally {
      setRunningTool('');
    }
  }

  /**
   * 注册外部 Streamable HTTP MCP Server。
   */
  async function handleRegisterServer(event: React.FormEvent) {
    event.preventDefault();
    setSavingServer(true);
    setError('');
    setNotice('');
    try {
      const res = await mcpRequest<{ server: McpServerConfig; externalServers: McpServerConfig[] }>({
        action: 'register',
        name: name.trim(),
        endpointUrl: endpointUrl.trim(),
        enabled: true,
      });
      setData((prev) => (prev ? { ...prev, externalServers: res.externalServers } : prev));
      setName('');
      setEndpointUrl('');
      setNotice(`已注册外部 MCP 服务「${res.server.name}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '注册 MCP Server 失败');
    } finally {
      setSavingServer(false);
    }
  }

  /**
   * 通过 tools/list 探测外部 MCP Server。
   */
  async function handleProbe(id: string) {
    setProbingId(id);
    setError('');
    triggerTopologyPulse();
    try {
      const res = await mcpRequest<{ externalServers: McpServerConfig[] }>({ action: 'probe', id });
      setData((prev) => (prev ? { ...prev, externalServers: res.externalServers } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : '探测外部 MCP Server 失败');
    } finally {
      setProbingId('');
    }
  }

  /**
   * 删除已保存的外部 MCP Server。
   */
  async function handleRemove(id: string) {
    setError('');
    try {
      const res = await mcpRequest<{ externalServers: McpServerConfig[] }>({
        action: 'remove',
        id,
      });
      setData((prev) => (prev ? { ...prev, externalServers: res.externalServers } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除 MCP Server 失败');
    }
  }

  const endpointPath = data?.endpoint || '/api/mcp';
  const fullEndpointUrl = origin ? `${origin}${endpointPath}` : endpointPath;

  const ideSnippet = JSON.stringify(
    {
      mcpServers: {
        'repocare-codestudio': {
          transport: 'streamable-http',
          url: origin ? `${origin}${endpointPath}` : `http://localhost:3000${endpointPath}`,
        },
      },
    },
    null,
    2,
  );

  // 未选择工具时预览 tools/list 请求。
  const jsonRpcPreview: McpJsonRpcRequest = selectedTool
    ? {
        jsonrpc: '2.0',
        id: rpcSeq,
        method: 'tools/call',
        params: {
          name: selectedTool.name,
          arguments: sanitizeToolArgs(selectedTool, activeArgs),
        },
      }
    : {
        jsonrpc: '2.0',
        id: rpcSeq,
        method: 'tools/list',
        params: {},
      };

  const jsonRpcPreviewText = JSON.stringify(jsonRpcPreview, null, 2);
  const formattedResultJson = toolResult ? JSON.stringify(toolResult.data, null, 2) : '';

  const builtinCount = data?.builtinTools.length ?? 5;
  const externalCount = data?.externalServers.length ?? 0;
  const protocolHealthy = !error && !loading && (data?.builtinTools.length ?? 0) > 0;
  const isPulsing = Boolean(runningTool) || Boolean(probingId) || topoPulse;

  return (
    <section className="sv-section sv-panel-section mcp-console" aria-labelledby="sv-mcp-heading">
      <div className="mcp-heading-wrap">
        <div className="sv-section-heading">
          <span className="sv-section-number" aria-hidden="true">
            04
          </span>
          <div>
            <h2 id="sv-mcp-heading">MCP 标准协议与端侧协同</h2>
          </div>
        </div>
        <span className="mcp-protocol-pill" aria-live="polite">
          <span
            className={`mcp-status-dot ${
              error ? 'is-error' : protocolHealthy ? 'is-ok' : 'is-muted'
            }`}
            aria-hidden="true"
          />
          {loading
            ? '同步注册表…'
            : error
              ? '请查看错误提示'
              : `内置工具 ${builtinCount} · 外部服务 ${externalCount}`}
        </span>
      </div>

      {(error || notice) && (
        <div className="mcp-feedback-stack">
          {error && (
            <p className="sv-error" role="alert">
              {error}
            </p>
          )}
          {notice && (
            <div className="mcp-notice" role="status">
              <span className="mcp-notice-copy">
                <Info size={15} aria-hidden="true" />
                <span>{notice}</span>
              </span>
              <button
                type="button"
                className="mcp-notice-close"
                aria-label="关闭提示"
                onClick={() => setNotice('')}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}

      <div
        className={`mcp-topology-card${isPulsing ? ' is-pulsing' : ''}`}
        role="region"
        aria-label="MCP 工具调用链路"
      >
        <div className="mcp-topo-head">
          <span className="mcp-topo-title">
            <Activity size={14} aria-hidden="true" />
            <span>MCP 工具调用链路</span>
          </span>
          <span className={`mcp-topo-telemetry${isPulsing ? ' is-active' : ''}`} aria-live="polite">
            {runningTool ? '正在调用工具…' : probingId ? '正在探测外部服务…' : toolResult ? (
              <span>
                最近调用{INVOCATION_STATUS[toolResult.record.status]} ·{' '}
                <span className="mcp-duration">{toolResult.record.durationMs} ms</span>
              </span>
            ) : '尚无调用记录'}
          </span>
        </div>

        <div className="mcp-topo-canvas">
          <svg
            className="mcp-topo-svg"
            viewBox="0 0 880 148"
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label="浏览器客户端、RepoCare 工作台、Agent 工具调度和 MCP 服务端的连接示意"
          >
            <defs>
              <linearGradient id="mcpFlowGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="var(--accent-mid)" stopOpacity="0.35" />
                <stop offset="50%" stopColor="var(--accent)" stopOpacity="1" />
                <stop offset="100%" stopColor="var(--success)" stopOpacity="0.9" />
              </linearGradient>
            </defs>

            {/* 双向连接轨道 1: Browser Edge ⇄ Studio UI */}
            <g className="mcp-topo-link">
              <line x1="196" y1="66" x2="238" y2="66" className="mcp-wire-base" />
              <line x1="196" y1="66" x2="238" y2="66" className="mcp-wire-flow" />
              <line x1="238" y1="82" x2="196" y2="82" className="mcp-wire-base" />
              <line x1="238" y1="82" x2="196" y2="82" className="mcp-wire-flow is-reverse" />
              <text x="217" y="54" textAnchor="middle" className="mcp-wire-label">
                128D
              </text>
            </g>

            {/* 双向连接轨道 2: Studio UI ⇄ pi-Agent Host */}
            <g className="mcp-topo-link">
              <line x1="410" y1="66" x2="452" y2="66" className="mcp-wire-base" />
              <line x1="410" y1="66" x2="452" y2="66" className="mcp-wire-flow" />
              <line x1="452" y1="82" x2="410" y2="82" className="mcp-wire-base" />
              <line x1="452" y1="82" x2="410" y2="82" className="mcp-wire-flow is-reverse" />
              <text x="431" y="54" textAnchor="middle" className="mcp-wire-label">
                SSE
              </text>
            </g>

            {/* 双向连接轨道 3 (RPC 主通道): pi-Agent Host ⇄ JSON-RPC 2.0 MCP Server */}
            <g className="mcp-topo-link is-rpc-link">
              <line x1="628" y1="64" x2="674" y2="64" className="mcp-wire-base is-rpc" />
              <line x1="628" y1="64" x2="674" y2="64" className="mcp-wire-flow is-rpc" />
              <line x1="674" y1="84" x2="628" y2="84" className="mcp-wire-base is-rpc" />
              <line x1="674" y1="84" x2="628" y2="84" className="mcp-wire-flow is-rpc is-reverse" />
              <text x="651" y="51" textAnchor="middle" className="mcp-wire-label is-rpc">
                RPC 2.0
              </text>
              <circle className="mcp-pulse-orb is-outbound" cx="634" cy="64" r="4" />
              <circle className="mcp-pulse-orb is-inbound" cx="668" cy="84" r="4" />
            </g>

            {/* 节点 1：浏览器端侧 */}
            <g className="mcp-topo-node" transform="translate(12, 22)">
              <rect width="184" height="104" rx="10" className="mcp-node-box" />
              <circle cx="18" cy="22" r="4" className="mcp-node-dot is-ok" />
              <text x="29" y="26" className="mcp-node-kicker">
                BROWSER CLIENT
              </text>
              <text x="16" y="52" className="mcp-node-title">
                浏览器客户端
              </text>
              <text x="16" y="72" className="mcp-node-sub">
                Worker 重排 · WebGPU
              </text>
              <rect x="16" y="81" width="96" height="15" rx="4" className="mcp-node-pill" />
              <text x="64" y="92" textAnchor="middle" className="mcp-node-pill-text">
                Web Speech I/O
              </text>
            </g>

            {/* 节点 2：RepoCare 维护工作台 UI */}
            <g className="mcp-topo-node" transform="translate(238, 22)">
              <rect width="172" height="104" rx="10" className="mcp-node-box" />
              <circle cx="18" cy="22" r="4" className="mcp-node-dot is-ok" />
              <text x="29" y="26" className="mcp-node-kicker">
                WORKBENCH UI
              </text>
              <text x="16" y="52" className="mcp-node-title">
                RepoCare 工作台
              </text>
              <text x="16" y="72" className="mcp-node-sub">
                代码审查 · 架构依赖图
              </text>
              <rect x="16" y="81" width="92" height="15" rx="4" className="mcp-node-pill" />
              <text x="62" y="92" textAnchor="middle" className="mcp-node-pill-text">
                代码混合检索
              </text>
            </g>

            {/* 节点 3：pi-Agent Host */}
            <g className="mcp-topo-node is-host-node" transform="translate(452, 22)">
              <rect width="176" height="104" rx="10" className="mcp-node-box is-accent" />
              <circle cx="18" cy="22" r="4" className="mcp-node-dot is-accent" />
              <text x="29" y="26" className="mcp-node-kicker">
                AGENT HOST
              </text>
              <text x="16" y="52" className="mcp-node-title">
                Agent 工具调度
              </text>
              <text x="16" y="72" className="mcp-node-sub">
                多步工具调用 · 校验
              </text>
              <rect x="16" y="81" width="108" height="15" rx="4" className="mcp-node-pill is-accent" />
              <text x="70" y="92" textAnchor="middle" className="mcp-node-pill-text is-accent">
                Function Calling
              </text>
            </g>

            {/* 节点 4：JSON-RPC 2.0 MCP Server */}
            <g className="mcp-topo-node is-server-node" transform="translate(674, 22)">
              <rect width="194" height="104" rx="10" className="mcp-node-box is-server" />
              <circle
                cx="18"
                cy="22"
                r="4"
                className={`mcp-node-dot ${protocolHealthy ? 'is-ok' : 'is-muted'}`}
              />
              <text x="29" y="26" className="mcp-node-kicker">
                JSON-RPC 2.0 MCP
              </text>
              <text x="16" y="52" className="mcp-node-title">
                MCP 工具服务端
              </text>
              <text x="16" y="72" className="mcp-node-sub">
                {builtinCount} 个内置工具 · {externalCount} 个外部源
              </text>
              <rect x="16" y="81" width="118" height="15" rx="4" className="mcp-node-pill is-accent" />
              <text x="75" y="92" textAnchor="middle" className="mcp-node-pill-text is-accent">
                {toolResult ? `耗时 ${toolResult.record.durationMs} ms` : 'Streamable HTTP'}
              </text>
            </g>
          </svg>
        </div>

        <div className="mcp-edge-strip" role="group" aria-label="端侧运行环境检测">
          <span className="mcp-edge-title">端侧运行环境检测</span>
          <span className="mcp-edge-pill">
            <Cpu size={12} aria-hidden="true" />
            <span>WebGPU</span>
            <strong className={capabilities?.webgpuSupported ? 'is-ready' : 'is-fallback'}>
              {capabilities === null
                ? '探测中'
                : capabilities.webgpuSupported
                  ? capabilities.webgpuAdapterName || '适配器可用'
                  : '不可用'}
            </strong>
          </span>
          <span className="mcp-edge-pill">
            <span>Web Worker</span>
            <strong>
              {capabilities === null ? '探测中' : typeof Worker === 'undefined' ? '不可用' : '支持'}
            </strong>
          </span>
          <span className="mcp-edge-pill">
            <span
              className={`mcp-status-dot ${
                capabilities?.speechRecognitionSupported ? 'is-ok' : 'is-muted'
              }`}
              aria-hidden="true"
            />
            <span>ASR 听写</span>
            <strong className={capabilities?.speechRecognitionSupported ? 'is-ready' : 'is-fallback'}>
              {capabilities === null
                ? '探测中'
                : capabilities.speechRecognitionSupported
                  ? '支持'
                  : '受限'}
            </strong>
          </span>
          <span className="mcp-edge-pill">
            <span
              className={`mcp-status-dot ${
                capabilities?.speechSynthesisSupported ? 'is-ok' : 'is-muted'
              }`}
              aria-hidden="true"
            />
            <span>TTS 播报</span>
            <strong className={capabilities?.speechSynthesisSupported ? 'is-ready' : 'is-fallback'}>
              {capabilities === null
                ? '探测中'
                : capabilities.speechSynthesisSupported
                  ? '支持'
                  : '受限'}
            </strong>
          </span>
        </div>
      </div>

      <div className="mcp-panel">
        <div className="mcp-panel-head">
          <div className="mcp-panel-title-group">
            <div className="mcp-panel-title">
              <Wrench size={15} aria-hidden="true" />
              <span>内置 MCP 工具</span>
              <code className="mcp-endpoint-url">{fullEndpointUrl}</code>
              <span className="mcp-badge is-accent">{data?.protocol || 'JSON-RPC 2.0'}</span>
            </div>
          </div>
          <div className="mcp-panel-actions">
            <button
              type="button"
              className="mcp-mini-btn"
              onClick={() => void handleCopy('endpoint', fullEndpointUrl, 'MCP 端点 URL')}
            >
              {copiedKey === 'endpoint' ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              {copiedKey === 'endpoint' ? '已复制 URL' : '复制端点'}
            </button>
            <button
              type="button"
              className="mcp-mini-btn"
              onClick={() => void handleCopy('ide', ideSnippet, 'MCP 客户端接入 JSON 配置')}
            >
              {copiedKey === 'ide' ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              {copiedKey === 'ide' ? '已复制配置' : '复制 IDE 配置'}
            </button>
            <button
              type="button"
              className="mcp-mini-btn"
              disabled={loading}
              onClick={() => void refresh()}
            >
              <RefreshCw size={13} className={loading ? 'mcp-spin' : undefined} aria-hidden="true" />
              刷新
            </button>
          </div>
        </div>

        {/* IDE 接入配置片段（按需折叠） */}
        <details className="mcp-ide-details">
          <summary className="mcp-ide-summary">
            <span className="mcp-ide-summary-left">
              <Code2 size={14} aria-hidden="true" />
              <span>外部 IDE / Agent 接入配置片段（mcpServers JSON）</span>
            </span>
            <ChevronDown size={14} aria-hidden="true" />
          </summary>
          <div className="mcp-ide-body">
            <pre className="mcp-code-block">{ideSnippet}</pre>
          </div>
        </details>

        <div className="mcp-tools-section">
          {loading ? (
            <p className="mcp-loading-text">正在读取工具注册表…</p>
          ) : (
            <div className="mcp-tool-list">
              {(data?.builtinTools || []).map((tool) => {
                const isSelected = selectedToolName === tool.name;
                const isRunning = runningTool === tool.name;
                const propsEntries = Object.entries(tool.inputSchema?.properties || {});
                const requiredSet = new Set(tool.inputSchema?.required || []);

                return (
                  <div
                    key={tool.name}
                    className={`mcp-tool-row${isSelected ? ' is-selected' : ''}${
                      isRunning ? ' is-running' : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="mcp-tool-select"
                      aria-pressed={isSelected}
                      onClick={() => handleSelectTool(tool)}
                    >
                      <span className="mcp-tool-title-line">
                        <code className="mcp-tool-name">{tool.name}</code>
                        <span className="mcp-cat-pill">
                          {CATEGORY_LABELS[tool.category] || tool.category}
                        </span>
                        {isSelected && <span className="mcp-inspect-indicator">参数面板已展开</span>}
                      </span>

                      <span className="mcp-tool-desc">{tool.description}</span>

                      <span className="mcp-schema-pills" aria-label="输入参数签名">
                        {propsEntries.length > 0 ? (
                          propsEntries.map(([paramKey, prop]) => (
                            <span
                              key={paramKey}
                              className={`mcp-param-chip${
                                requiredSet.has(paramKey) ? ' is-required' : ''
                              }`}
                              title={prop.description}
                            >
                              <b>{paramKey}</b>
                              <i>
                                {prop.enum ? `enum[${prop.enum.length}]` : prop.type}
                                {requiredSet.has(paramKey) ? ' *' : ''}
                              </i>
                            </span>
                          ))
                        ) : (
                          <span className="mcp-param-chip">无必填参数</span>
                        )}
                      </span>
                    </button>

                    <div className="mcp-tool-actions">
                      <button
                        type="button"
                        className="button button-secondary mcp-run-btn"
                        disabled={isRunning}
                        onClick={() => void handleInvokeBuiltin(tool, 'workbench')}
                      >
                        <Play size={14} aria-hidden="true" />
                        {isRunning ? '执行中...' : '试跑验证'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {toolResult && (
          <div
            className={`mcp-result-card${
              toolResult.record.status === 'error' ? ' is-error' : ''
            }`}
          >
            <div className="mcp-result-head">
              <div className="mcp-result-summary">
                {toolResult.record.status === 'error' ? (
                  <AlertCircle size={15} aria-hidden="true" />
                ) : (
                  <CheckCircle2 size={15} aria-hidden="true" />
                )}
                <span>
                  工具返回：{toolResult.record.toolName} · {toolResult.record.resultPreview}
                </span>
              </div>

              <div className="mcp-result-meta">
                <span className="mcp-duration">{toolResult.record.durationMs} ms</span>
                <span className="mcp-badge">{toolResult.record.source}</span>
                <button
                  type="button"
                  className="mcp-mini-btn"
                  onClick={() =>
                    void handleCopy('result', formattedResultJson, '格式化响应 JSON')
                  }
                >
                  {copiedKey === 'result' ? (
                    <Check size={12} aria-hidden="true" />
                  ) : (
                    <Copy size={12} aria-hidden="true" />
                  )}
                  {copiedKey === 'result' ? '已复制' : '复制 JSON'}
                </button>
                <button
                  type="button"
                  className="mcp-mini-btn"
                  aria-label="清空工具返回结果"
                  onClick={() => setToolResult(null)}
                >
                  <X size={12} aria-hidden="true" />
                  收起
                </button>
              </div>
            </div>

            <div className="mcp-result-body">
              {toolResult.record.argsSummary && (
                <div className="mcp-result-args">入参快照：{toolResult.record.argsSummary}</div>
              )}
              <pre className="mcp-code-block">{formattedResultJson}</pre>
            </div>
          </div>
        )}

        <div className={`mcp-workbench${selectedTool ? '' : ' is-single'}`}>
          {selectedTool && (
            <div className="mcp-workbench-pane">
              <div className="mcp-pane-head">
                <span className="mcp-pane-title">
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  <span>工具参数 · <code>{selectedTool.name}</code></span>
                </span>
                <div className="mcp-pane-actions">
                  <button
                    type="button"
                    className="mcp-mini-btn"
                    onClick={() => handleResetToolArgs(selectedTool)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    重置
                  </button>
                  <button
                    type="button"
                    className="mcp-mini-btn"
                    onClick={() => setSelectedToolName(null)}
                  >
                    <X size={12} aria-hidden="true" />
                    收起
                  </button>
                </div>
              </div>

              <div className="mcp-quick-fields">
                {Object.entries(selectedTool.inputSchema?.properties || {}).map(([key, prop]) => {
                  const fieldId = `mcp-arg-${selectedTool.name}-${key}`;
                  const isRequired = (selectedTool.inputSchema?.required || []).includes(key);
                  const currentValue = activeArgs[key];
                  const labelText = FIELD_LABELS[key] || key;

                  return (
                    <div key={key} className="mcp-quick-field">
                      <label className="mcp-quick-label" htmlFor={prop.enum ? undefined : fieldId}>
                        <span>
                          {labelText} <code>{key}</code>
                        </span>
                        <span className="mcp-type-tag">
                          {prop.type}
                          {isRequired ? ' · 必填' : ''}
                        </span>
                      </label>

                      {prop.enum && prop.enum.length > 0 ? (
                        <div className="mcp-segmented" role="group" aria-label={labelText}>
                          {prop.enum.map((option) => {
                            const active = String(currentValue ?? prop.enum![0]) === option;
                            return (
                              <button
                                key={option}
                                type="button"
                                className="mcp-seg-btn"
                                aria-pressed={active}
                                onClick={() => handleQuickArgChange(selectedTool, key, option)}
                              >
                                {option}
                              </button>
                            );
                          })}
                        </div>
                      ) : prop.type === 'number' ? (
                        <input
                          id={fieldId}
                          type="number"
                          className="mcp-quick-input"
                          min={1}
                          max={20}
                          title={prop.description}
                          value={
                            typeof currentValue === 'number'
                              ? currentValue
                              : currentValue === undefined
                                ? ''
                                : Number(currentValue)
                          }
                          placeholder={FIELD_PLACEHOLDERS[key] || '5'}
                          onChange={(event) => {
                            const next = event.target.value;
                            handleQuickArgChange(
                              selectedTool,
                              key,
                              next === '' ? '' : Number(next),
                            );
                          }}
                        />
                      ) : key === 'content' ? (
                        <textarea
                          id={fieldId}
                          rows={2}
                          className="mcp-quick-textarea"
                          title={prop.description}
                          value={typeof currentValue === 'string' ? currentValue : ''}
                          placeholder={FIELD_PLACEHOLDERS[key] || prop.description}
                          onChange={(event) =>
                            handleQuickArgChange(selectedTool, key, event.target.value)
                          }
                        />
                      ) : (
                        <input
                          id={fieldId}
                          type="text"
                          className="mcp-quick-input"
                          title={prop.description}
                          value={typeof currentValue === 'string' ? currentValue : ''}
                          placeholder={FIELD_PLACEHOLDERS[key] || prop.description}
                          onChange={(event) =>
                            handleQuickArgChange(selectedTool, key, event.target.value)
                          }
                        />
                      )}
                    </div>
                  );
                })}

                <div className="mcp-quick-field">
                  <label className="mcp-quick-label" htmlFor={`mcp-raw-json-${selectedTool.name}`}>
                    <span>工具参数（JSON）</span>
                  </label>
                  <textarea
                    id={`mcp-raw-json-${selectedTool.name}`}
                    rows={3}
                    className="mcp-raw-json"
                    spellCheck={false}
                    value={rawJsonText}
                    onChange={(event) => handleRawJsonChange(selectedTool, event.target.value)}
                  />
                  {jsonError && (
                    <span className="mcp-json-error" role="alert">
                      {jsonError}
                    </span>
                  )}
                </div>
              </div>

              <div className="mcp-workbench-footer">
                <button
                  type="button"
                  className="button button-primary"
                  disabled={runningTool === selectedTool.name || Boolean(jsonError)}
                  onClick={() => void handleInvokeBuiltin(selectedTool, 'jsonrpc')}
                >
                  <Play size={14} aria-hidden="true" />
                  {runningTool === selectedTool.name ? '执行中...' : '发送 JSON-RPC 调用'}
                </button>
              </div>
            </div>
          )}

          <div className="mcp-workbench-pane">
            <div className="mcp-pane-head">
              <span className="mcp-pane-title">
                <Code2 size={14} aria-hidden="true" />
                <span>JSON-RPC 2.0 请求预览</span>
                <span className="mcp-badge is-accent">
                  {selectedTool ? 'tools/call' : 'tools/list'}
                </span>
              </span>
              <button
                type="button"
                className="mcp-mini-btn"
                onClick={() => void handleCopy('rpc', jsonRpcPreviewText, 'JSON-RPC 2.0 请求报文')}
              >
                {copiedKey === 'rpc' ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <Copy size={12} aria-hidden="true" />
                )}
                {copiedKey === 'rpc' ? '已复制' : '复制报文'}
              </button>
            </div>
            <pre className="mcp-code-block">{jsonRpcPreviewText}</pre>
          </div>
        </div>
      </div>

      <div className="mcp-external-section">
        <div className="mcp-external-head">
          <h3>
            <Globe size={15} aria-hidden="true" />
            <span>外部 MCP 服务（Streamable HTTP）</span>
          </h3>
        </div>

        <form onSubmit={handleRegisterServer} className="mcp-external-form">
          <div className="sv-fields">
            <div className="sv-field">
              <label htmlFor="mcp-srv-name">服务名称</label>
              <input
                id="mcp-srv-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：Context7 / RepoDocs"
                required
              />
            </div>
            <div className="sv-field">
              <label htmlFor="mcp-srv-url">HTTP(S) 端点 URL</label>
              <input
                id="mcp-srv-url"
                type="url"
                value={endpointUrl}
                onChange={(e) => setEndpointUrl(e.target.value)}
                placeholder="https://example.com/mcp 或 http://localhost:4000/mcp"
                required
              />
            </div>
          </div>
          <div className="mcp-external-submit">
            <button type="submit" className="button button-primary" disabled={savingServer}>
              <Plus size={15} aria-hidden="true" />
              {savingServer ? '保存中…' : '注册外部 MCP 服务'}
            </button>
          </div>
        </form>

        {(data?.externalServers.length || 0) > 0 && (
          <div className="mcp-server-list">
            {data!.externalServers.map((srv) => {
              const statusClass =
                srv.lastStatus === 'ok'
                  ? 'is-ok'
                  : srv.lastStatus === 'error'
                    ? 'is-error'
                    : '';
              const statusText =
                srv.lastStatus === 'ok'
                  ? '在线'
                  : srv.lastStatus === 'error'
                    ? '离线'
                    : '待探测';

              return (
                <div key={srv.id} className="mcp-server-card">
                  <div className="mcp-server-info">
                    <div className="mcp-server-title">
                      <strong>{srv.name}</strong>
                      <span className={`mcp-badge ${statusClass}`}>
                        <span
                          className={`mcp-status-dot ${
                            srv.lastStatus === 'ok'
                              ? 'is-ok'
                              : srv.lastStatus === 'error'
                                ? 'is-error'
                                : 'is-muted'
                          }`}
                          aria-hidden="true"
                        />
                        {statusText}
                      </span>
                    </div>
                    <div className="mcp-server-url">{srv.endpointUrl}</div>
                    {srv.lastMessage && (
                      <div
                        className={`mcp-server-message${
                          srv.lastStatus === 'ok'
                            ? ' is-ok'
                            : srv.lastStatus === 'error'
                              ? ' is-error'
                              : ''
                        }`}
                      >
                        {srv.lastMessage}
                      </div>
                    )}
                    {srv.discoveredTools.length > 0 && (
                      <div className="mcp-discovered-tools" aria-label="已发现外部工具">
                        {srv.discoveredTools.map((toolName) => (
                          <span key={toolName} className="mcp-tool-chip">
                            {toolName}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="mcp-server-actions">
                    <button
                      type="button"
                      className="button button-secondary"
                      disabled={probingId === srv.id}
                      onClick={() => void handleProbe(srv.id)}
                    >
                      <RefreshCw
                        size={14}
                        className={probingId === srv.id ? 'mcp-spin' : undefined}
                        aria-hidden="true"
                      />
                      {probingId === srv.id ? '探测中...' : 'tools/list 探测'}
                    </button>
                    <button
                      type="button"
                      className="button button-secondary"
                      onClick={() => void handleRemove(srv.id)}
                      aria-label={`删除 ${srv.name}`}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
