'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Cpu,
  FileCode2,
  FileJson,
  FlaskConical,
  Layers,
  Network,
  Search,
  ShieldCheck,
  Wrench,
  X,
} from 'lucide-react';
import type { McpInvocationRecord } from '@/contracts/mcp';
import type { RagQueryTrace } from '@/contracts/rag';
import type { StudioAgentLoopSummary, StudioAgentStep } from '@/contracts/studio';
import "./pi-agent-live-graph.css";

/** pi-Agent 多轮工具执行图的步骤、统计信息与源码跳转回调。 */
export interface PiAgentLiveGraphProps {
  steps: StudioAgentStep[];
  summary: StudioAgentLoopSummary | null;
  running: boolean;
  workerElapsedMs: number | null;
  ragTrace: RagQueryTrace | null;
  /** 收到首个 agent_step 前展示的工具调用记录 */
  fallbackToolRecords?: McpInvocationRecord[];
  /** 点击源码引用时打开对应文件与行号 */
  onJumpToFile?: (path: string, line?: number) => void;
  /** 是否嵌入顶部流水线面板 */
  embedded?: boolean;
}

/** 同一轮次的规划、执行步骤和状态 */
interface TurnCluster {
  turn: number;
  phaseLabel: string;
  planStep: StudioAgentStep | null;
  actionSteps: StudioAgentStep[];
  status: 'running' | 'completed' | 'failed';
}

/** 调用参数的键值对 */
interface ArgPair {
  key: string;
  value: string;
}

/** 可定位到文件或行号的源码引用 */
interface SourceEvidenceChip {
  path: string;
  line?: number;
  badge?: string;
}

/** 根据工具名称或步骤种类挑选语义化图标 */
function resolveStepIcon(step: StudioAgentStep) {
  if (step.kind === 'plan') return Cpu;
  if (step.kind === 'synthesis') return Layers;
  const name = (step.toolName || '').toLowerCase();
  if (name.includes('rag') || name.includes('search')) return Search;
  if (name.includes('read') || name.includes('file') || name.includes('list')) return FileCode2;
  if (name.includes('security') || name.includes('guard') || name.includes('audit')) return ShieldCheck;
  if (name.includes('test') || name.includes('sandbox')) return FlaskConical;
  if (name.includes('arch') || name.includes('module')) return Network;
  if (name.includes('api') || name.includes('endpoint')) return FileJson;
  return Wrench;
}

/** 根据步骤类型和工具名标注轮次 */
function inferTurnPhaseLabel(turn: number, turnSteps: StudioAgentStep[]): string {
  if (turnSteps.some((s) => s.kind === 'synthesis')) {
    return '结果汇总';
  }
  const toolNames = turnSteps.map((s) => (s.toolName || '').toLowerCase()).join(' ');
  if (/security|guard|sandbox|test/.test(toolNames)) {
    return '执行检查';
  }
  if (turn === 1) {
    return '初步调查';
  }
  if (/arch|endpoint|api/.test(toolNames)) {
    return '结构分析';
  }
  if (/read|file/.test(toolNames)) {
    return '源码定位';
  }
  return '执行步骤';
}

/** 从参数预览中提取键值对 */
function parseArgsCapsules(argsPreview?: string): ArgPair[] {
  if (!argsPreview || !argsPreview.trim()) return [];
  const raw = argsPreview.trim();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.entries(parsed as Record<string, unknown>)
        .slice(0, 4)
        .map(([key, val]) => {
          const text =
            typeof val === 'string'
              ? val
              : typeof val === 'number' || typeof val === 'boolean'
                ? String(val)
                : JSON.stringify(val);
          return {
            key,
            value: text.length > 38 ? `${text.slice(0, 36)}…` : text,
          };
        });
    }
  } catch {
    // 解析失败时显示原始参数预览
  }
  return [{ key: 'input', value: raw.length > 48 ? `${raw.slice(0, 46)}…` : raw }];
}

/** 从步骤记录和 RAG 检索结果中提取源码引用 */
function extractEvidenceChips(
  step: StudioAgentStep,
  ragTrace: RagQueryTrace | null,
  verifiedFiles: string[],
): SourceEvidenceChip[] {
  const chips: SourceEvidenceChip[] = [];
  const seen = new Set<string>();

  const pushChip = (path: string, line?: number, badge?: string) => {
    const clean = path.replace(/^[`"'(]+|[`"'),.;]+$/g, '').trim();
    if (!clean || !clean.includes('.')) return;
    const key = `${clean}:${line || 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    chips.push({ path: clean, line, badge });
  };

  // 1. RAG 工具优先展示排名靠前的片段、行号和 RRF 得分
  if ((step.toolName || '').toLowerCase().includes('rag') && ragTrace?.hits.length) {
    for (const hit of ragTrace.hits.slice(0, 4)) {
      pushChip(hit.filePath, hit.startLine, `RRF ${hit.rrfScore.toFixed(3)}`);
    }
  }

  // 2. 从入参与结果摘要中正则扫描文件路径与行号（如 src/app/api/tasks/route.ts:L18）
  const combined = `${step.argsPreview || ''} ${step.resultSummary || ''}`;
  const fileRegex = /([a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|json|yaml|yml|md))(?::L?(\d+))?/g;
  let match: RegExpExecArray | null = fileRegex.exec(combined);
  while (match !== null) {
    const lineNum = match[2] ? Number.parseInt(match[2], 10) : undefined;
    pushChip(match[1], Number.isFinite(lineNum) ? lineNum : undefined);
    if (chips.length >= 5) break;
    match = fileRegex.exec(combined);
  }

  // 3. 未找到引用时使用执行摘要中的已核对文件
  if (chips.length === 0 && verifiedFiles.length > 0) {
    for (const file of verifiedFiles.slice(0, 4)) {
      pushChip(file, undefined, '已核对');
    }
  }

  return chips.slice(0, 5);
}

/** 按调用顺序展示 pi-Agent 多轮工具执行图。 */
export function PiAgentLiveGraph({
  steps,
  summary,
  running,
  workerElapsedMs,
  ragTrace,
  fallbackToolRecords = [],
  onJumpToFile,
  embedded = false,
}: PiAgentLiveGraphProps) {
  const uid = useId().replace(/:/g, '');
  const flowGradId = `pag-grad-${uid}`;
  const arrowMarkerId = `pag-arrow-${uid}`;

  // 当前展示详情的步骤 ID
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  // 是否展开执行概览和 RAG 检索结果
  const [topologyExpanded, setTopologyExpanded] = useState<boolean>(false);

  // 新任务启动且步骤清空时收起上次的步骤详情
  useEffect(() => {
    if (running && steps.length === 0) {
      setSelectedStepId(null);
    }
  }, [running, steps.length]);

  // 支持按 Esc 关闭展开面板
  useEffect(() => {
    if (!selectedStepId && !topologyExpanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSelectedStepId(null);
        setTopologyExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedStepId, topologyExpanded]);

  // 优先展示 pi-Agent 步骤，等待步骤时使用工具调用记录
  const effectiveSteps = useMemo<StudioAgentStep[]>(() => {
    if (steps.length > 0) {
      return steps;
    }
    if (fallbackToolRecords.length > 0) {
      const derived: StudioAgentStep[] = fallbackToolRecords.map((rec) => {
        const isRag = rec.toolName.includes('rag');
        return {
          id: `fb-${rec.id}`,
          turn: isRag ? 1 : 2,
          kind: 'tool',
          title: rec.toolName,
          toolName: rec.toolName,
          status:
            rec.status === 'running'
              ? 'running'
              : rec.status === 'error'
                ? 'failed'
                : 'completed',
          argsPreview: rec.argsSummary,
          resultSummary: rec.resultPreview,
          durationMs: rec.durationMs,
          timestamp: rec.timestamp,
        };
      });
      if (!running) {
        derived.push({
          id: 'fb-synthesis',
          turn: 3,
          kind: 'synthesis',
          title: '工具调用汇总',
          status: 'completed',
          resultSummary: '按轮次汇总本次工具调用记录。',
          timestamp: new Date().toISOString(),
        });
      }
      return derived;
    }
    if (running) {
      return [
        {
          id: 'init-boot',
          turn: 1,
          kind: 'plan',
          title: '等待执行步骤',
          status: 'running',
          resultSummary: '正在等待首条执行记录。',
          timestamp: new Date().toISOString(),
        },
      ];
    }
    return [];
  }, [steps, fallbackToolRecords, running]);

  // 按轮次分组并排序
  const turnClusters = useMemo<TurnCluster[]>(() => {
    const map = new Map<number, StudioAgentStep[]>();
    for (const step of effectiveSteps) {
      const turnNo = Math.max(1, step.turn || 1);
      const list = map.get(turnNo) || [];
      list.push(step);
      map.set(turnNo, list);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a - b)
      .map(([turn, turnSteps]) => {
        const planStep = turnSteps.find((s) => s.kind === 'plan') || null;
        const nonPlan = turnSteps.filter((s) => s.kind !== 'plan');
        const actionSteps = nonPlan.length > 0 ? nonPlan : turnSteps;
        const hasFailed = turnSteps.some((s) => s.status === 'failed');
        const hasRunning = turnSteps.some((s) => s.status === 'running');
        return {
          turn,
          phaseLabel: inferTurnPhaseLabel(turn, turnSteps),
          planStep,
          actionSteps,
          status: hasFailed ? 'failed' : hasRunning ? 'running' : 'completed',
        };
      });
  }, [effectiveSteps]);

  if (!running && effectiveSteps.length === 0 && !summary) {
    return null;
  }

  const totalTurns = summary?.turns || turnClusters.length || 1;
  const totalTools =
    summary?.toolCalls ?? effectiveSteps.filter((s) => s.kind === 'tool').length;
  const verifiedFiles = summary?.verifiedFiles || [];
  const edgeLatency =
    typeof workerElapsedMs === 'number'
      ? workerElapsedMs
      : ragTrace
        ? ragTrace.elapsedMs
        : null;

  const selectedStep = selectedStepId
    ? effectiveSteps.find((s) => s.id === selectedStepId) || null
    : null;
  const selectedArgs = selectedStep ? parseArgsCapsules(selectedStep.argsPreview) : [];
  const selectedChips = selectedStep
    ? extractEvidenceChips(selectedStep, ragTrace, verifiedFiles)
    : [];

  return (
    <div
      className={`pag-root ${embedded ? 'is-embedded' : ''}`}
      role="region"
      aria-label="pi-Agent 多轮工具执行图"
    >
      {/* 共享 SVG 渐变与箭头标记 */}
      <svg width="0" height="0" style={{ position: 'absolute', pointerEvents: 'none' }} aria-hidden="true">
        <defs>
          <linearGradient id={flowGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.2" />
            <stop offset="55%" stopColor="var(--accent-strong)" stopOpacity="1" />
            <stop offset="100%" stopColor="var(--success)" stopOpacity="0.85" />
          </linearGradient>
          <marker
            id={arrowMarkerId}
            viewBox="0 0 8 8"
            refX="6.5"
            refY="4"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 1 1.5 L 6.5 4 L 1 6.5 z" fill="var(--accent-strong)" />
          </marker>
        </defs>
      </svg>

      {/* 执行统计 */}
      <div className="pag-telemetry-bar">
        <div className="pag-brand-group">
          <span className="pag-core-chip">
            <span
              className={`pag-core-led ${running ? 'is-running' : ''}`}
              aria-hidden="true"
            />
            <span>pi-Agent · 多轮工具执行图</span>
          </span>

          <span className="pag-metric-pill">
            <span>轮次</span> {totalTurns}
          </span>

          <span className="pag-metric-pill">
            <span>工具调用</span> {totalTools}
          </span>

          {edgeLatency !== null && (
            <span className={`pag-worker-pill ${running ? 'is-pulsing' : ''}`}>
              <span className="pag-worker-dot" aria-hidden="true" />
              <span>耗时 {edgeLatency.toFixed(1)} ms</span>
            </span>
          )}
        </div>

        <div className="pag-metrics-group">
          <button
            type="button"
            className={`pag-expand-btn ${topologyExpanded ? 'is-open' : ''}`}
            aria-expanded={topologyExpanded}
            onClick={() => {
              setTopologyExpanded((prev) => !prev);
              if (!topologyExpanded) setSelectedStepId(null);
            }}
          >
            <Layers size={11} aria-hidden="true" />
            <span>{topologyExpanded ? '收起执行概览' : '展开执行概览'}</span>
            <ChevronDown size={11} className="pag-expand-chevron" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 按调用顺序展示各轮步骤 */}
      <div className="pag-dag-viewport">
        <div className="pag-dag-track" role="list" aria-label="调用顺序">
          {turnClusters.map((cluster, clusterIdx) => {
            const isParallel = cluster.actionSteps.length > 1;
            const isPlanSelected =
              cluster.planStep !== null && selectedStepId === cluster.planStep.id;

            return (
              <div key={cluster.turn} className="pag-turn-cluster" role="listitem">
                <div className={`pag-turn-pod is-${cluster.status}`}>
                  <button
                    type="button"
                    className={`pag-turn-badge ${isPlanSelected ? 'is-selected' : ''}`}
                    onClick={() => {
                      const target = cluster.planStep || cluster.actionSteps[0];
                      if (!target) return;
                      setTopologyExpanded(false);
                      setSelectedStepId((prev) => (prev === target.id ? null : target.id));
                    }}
                    title={
                      cluster.planStep
                        ? `第 ${cluster.turn} 轮 规划：${cluster.planStep.title}`
                        : `第 ${cluster.turn} 轮 · ${cluster.phaseLabel}`
                    }
                  >
                    <span className="pag-turn-code">第 {cluster.turn} 轮</span>
                    <span>· {cluster.phaseLabel}</span>
                  </button>

                  {/* 连接同一轮次的多个步骤 */}
                  {isParallel && (
                    <svg className="pag-fanout-svg" viewBox="0 0 14 28" aria-hidden="true">
                      <path className="pag-fanout-path" d="M 0 14 C 6 14, 6 6, 13 6" />
                      <path className="pag-fanout-path" d="M 0 14 C 6 14, 6 22, 13 22" />
                    </svg>
                  )}

                  <div className="pag-nodes-group">
                    {cluster.actionSteps.map((step) => {
                      const Icon = resolveStepIcon(step);
                      const isSelected = selectedStepId === step.id;
                      const displayLabel = step.toolName || step.title;

                      return (
                        <button
                          key={step.id}
                          type="button"
                          className={`pag-node-pill is-kind-${step.kind} ${
                            isSelected ? 'is-selected' : ''
                          }`}
                          aria-expanded={isSelected}
                          onClick={() => {
                            setTopologyExpanded(false);
                            setSelectedStepId((prev) => (prev === step.id ? null : step.id));
                          }}
                          title={`查看步骤详情：${step.title}`}
                        >
                          <span
                            className={`pag-status-indicator is-${step.status}`}
                            aria-hidden="true"
                          >
                            {step.status === 'running' ? (
                              <>
                                <span className="pag-spin-ring" />
                                <Activity size={8} />
                              </>
                            ) : step.status === 'failed' ? (
                              <AlertTriangle size={9} />
                            ) : (
                              <Check size={9} strokeWidth={2.8} />
                            )}
                          </span>

                          <Icon size={11} className="pag-node-icon" aria-hidden="true" />
                          <span className="pag-node-name">{displayLabel}</span>

                          {typeof step.durationMs === 'number' && step.durationMs > 0 ? (
                            <span className="pag-node-latency">{step.durationMs} ms</span>
                          ) : typeof step.evidenceCount === 'number' && step.evidenceCount > 0 ? (
                            <span className="pag-node-latency">{step.evidenceCount} 项</span>
                          ) : step.status === 'running' ? (
                            <span className="pag-node-latency">运行中</span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 箭头表示轮次间的调用顺序 */}
                {clusterIdx < turnClusters.length - 1 && (
                  <div className="pag-turn-connector" aria-hidden="true">
                    <svg viewBox="0 0 28 14" preserveAspectRatio="none">
                      <line className="pag-edge-base" x1="1" y1="7" x2="24" y2="7" />
                      {cluster.status === 'completed' && (
                        <line
                          className="pag-edge-active"
                          x1="1"
                          y1="7"
                          x2="24"
                          y2="7"
                          markerEnd={`url(#${arrowMarkerId})`}
                        />
                      )}
                      {(running || cluster.status === 'running') && (
                        <line
                          className="pag-edge-flow"
                          x1="1"
                          y1="7"
                          x2="24"
                          y2="7"
                          stroke={`url(#${flowGradId})`}
                          markerEnd={`url(#${arrowMarkerId})`}
                        />
                      )}
                    </svg>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 所选步骤的参数、结果与源码引用 */}
      {selectedStep && (
        <div className="pag-xray-card" role="region" aria-label={`${selectedStep.title} 步骤详情`}>
          <div className="pag-xray-head">
            <div className="pag-xray-title">
              <span className="pag-metric-pill">第 {selectedStep.turn} 轮</span>
              {selectedStep.toolName && <code>{selectedStep.toolName}</code>}
              <span>{selectedStep.title}</span>
              {typeof selectedStep.durationMs === 'number' && selectedStep.durationMs > 0 && (
                <span className="pag-metric-pill">{selectedStep.durationMs} ms</span>
              )}
              {typeof selectedStep.evidenceCount === 'number' && (
                <span className="pag-metric-pill">{selectedStep.evidenceCount} 项证据</span>
              )}
            </div>

            <button
              type="button"
              className="pag-close-btn"
              onClick={() => setSelectedStepId(null)}
            >
              <X size={11} aria-hidden="true" /> 收起
            </button>
          </div>

          <div className="pag-xray-grid">
            <div className="pag-xray-block">
              <span className="pag-xray-label">调用参数</span>
              <div className="pag-chip-wrap">
                {selectedArgs.length > 0 ? (
                  selectedArgs.map((arg) => (
                    <span key={`${arg.key}-${arg.value}`} className="pag-arg-chip" title={`${arg.key}: ${arg.value}`}>
                      <b>{arg.key}:</b> {arg.value}
                    </span>
                  ))
                ) : (
                  <span className="pag-arg-chip">无参数预览</span>
                )}
              </div>
            </div>

            <div className="pag-xray-block">
              <span className="pag-xray-label">执行摘要</span>
              <p className="pag-verdict-text">
                {selectedStep.resultSummary ||
                  (selectedStep.status === 'running'
                    ? '步骤执行中…'
                    : '无执行摘要')}
              </p>
            </div>

            <div className="pag-xray-block">
              <span className="pag-xray-label">相关源码</span>
              <div className="pag-chip-wrap">
                {selectedChips.length > 0 ? (
                  selectedChips.map((chip) => {
                    const shortPath = chip.path.split('/').slice(-2).join('/');
                    return (
                      <button
                        key={`${chip.path}-${chip.line || 0}`}
                        type="button"
                        className="pag-source-chip"
                        onClick={() => onJumpToFile?.(chip.path, chip.line)}
                        title={`点击跳转至源码：${chip.path}${chip.line ? ` 第 ${chip.line} 行` : ''}`}
                      >
                        <FileCode2 size={11} aria-hidden="true" />
                        <span>
                          {shortPath}
                          {chip.line ? `:L${chip.line}` : ''}
                        </span>
                        {chip.badge && <small>({chip.badge})</small>}
                        <ArrowUpRight size={10} aria-hidden="true" />
                      </button>
                    );
                  })
                ) : (
                  <span className="pag-arg-chip">无源码引用</span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 执行概览中的文件和 RAG 检索得分 */}
      {topologyExpanded && (
        <div className="pag-xray-card" role="region" aria-label="pi-Agent 执行概览">
          <div className="pag-xray-head">
            <div className="pag-xray-title">
              <code>{summary?.runtime || '@mariozechner/pi-agent-core'}</code>
              <span>
                {summary?.autonomousMode === 'cloud-llm-agent'
                  ? '云端模型工具调用'
                  : '端云混合分析（AST 与 RAG）'}
              </span>
              {verifiedFiles.length > 0 && (
                <span className="pag-metric-pill">已核对 {verifiedFiles.length} 个文件</span>
              )}
            </div>

            <button
              type="button"
              className="pag-close-btn"
              onClick={() => setTopologyExpanded(false)}
            >
              <X size={11} aria-hidden="true" /> 收起
            </button>
          </div>

          {verifiedFiles.length > 0 && (
            <div className="pag-chip-wrap">
              {verifiedFiles.slice(0, 6).map((filePath) => (
                <button
                  key={filePath}
                  type="button"
                  className="pag-source-chip"
                  onClick={() => onJumpToFile?.(filePath)}
                  title={`打开已核对的文件：${filePath}`}
                >
                  <Check size={10} aria-hidden="true" />
                  <span>{filePath}</span>
                  <ArrowUpRight size={10} aria-hidden="true" />
                </button>
              ))}
            </div>
          )}

          {ragTrace && ragTrace.hits.length > 0 && (
            <div className="pag-rag-bars">
              {ragTrace.hits.slice(0, 6).map((hit, idx) => {
                const maxScore = Math.max(
                  ...ragTrace.hits.map((h) => h.rrfScore || 0.01),
                  0.035,
                );
                const pct = Math.min(
                  100,
                  Math.max(20, Math.round(((hit.rrfScore || 0.01) / maxScore) * 100)),
                );
                const shortName = hit.filePath.split('/').slice(-2).join('/');
                return (
                  <button
                    key={`${hit.chunkId || hit.filePath}-${hit.startLine}-${idx}`}
                    type="button"
                    className="pag-rag-bar-item"
                    onClick={() => onJumpToFile?.(hit.filePath, hit.startLine)}
                    title={`点击定位切片：${hit.filePath} (L${hit.startLine}-L${hit.endLine})`}
                  >
                    <div className="pag-rag-bar-top">
                      <span className="pag-rag-bar-file">
                        <FileCode2 size={11} aria-hidden="true" />
                        <span>
                          {shortName}:L{hit.startLine}
                        </span>
                      </span>
                      <span className="pag-rag-bar-score">RRF {hit.rrfScore.toFixed(3)}</span>
                    </div>
                    <div className="pag-rag-track" aria-hidden="true">
                      <div className="pag-rag-fill" style={{ width: `${pct}%` }} />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
