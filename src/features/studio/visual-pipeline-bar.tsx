'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Cpu,
  Database,
  FileCode2,
  ShieldCheck,
  FilePenLine,
  Wrench,
  X,
} from 'lucide-react';
import type { McpInvocationRecord } from '@/contracts/mcp';
import type { RagQueryTrace } from '@/contracts/rag';
import type {
  SecurityGuardReport,
  StudioAgentLoopSummary,
  StudioAgentStep,
  StudioPipelineStage,
} from '@/contracts/studio';
import { PiAgentLiveGraph } from './pi-agent-live-graph';
import "./visual-pipeline-bar.css";

/**
 * Agent 执行阶段、检索结果与工具调用轨迹的展示参数。
 */
export interface VisualPipelineBarProps {
  running: boolean;
  activeStage: StudioPipelineStage | null;
  agentSteps?: StudioAgentStep[];
  agentSummary?: StudioAgentLoopSummary | null;
  ragTrace: RagQueryTrace | null;
  workerElapsedMs?: number | null;
  toolRecords: McpInvocationRecord[];
  securityReport: SecurityGuardReport | null;
  runMeta: { mode: string; modelLabel: string; durationMs: number } | null;
  onJumpToFile?: (filePath: string, line?: number) => void;
}

/** 单个流水线可视阶段元数据 */
interface PipelineStepDescriptor {
  id: Exclude<StudioPipelineStage, 'completed'>;
  title: string;
  defaultMetric: string;
  icon: typeof Cpu;
}

/** 固定 5 阶段流水线定义 */
const PIPELINE_STEPS: readonly PipelineStepDescriptor[] = [
  {
    id: 'planning',
    title: '01 结构解析',
    defaultMetric: '模块与导入提取',
    icon: Cpu,
  },
  {
    id: 'rag-retrieval',
    title: '02 混合检索',
    defaultMetric: 'BM25 + 特征哈希',
    icon: Database,
  },
  {
    id: 'mcp-tools',
    title: '03 工具取证',
    defaultMetric: '按需调用工具',
    icon: Wrench,
  },
  {
    id: 'llm-streaming',
    title: '04 流式合成',
    defaultMetric: '代码补丁合成',
    icon: FilePenLine,
  },
  {
    id: 'security-guard',
    title: '05 安全护栏',
    defaultMetric: '路径与漏洞核验',
    icon: ShieldCheck,
  },
] as const;

/** 后端流阶段对应的数值进度下标（5 代表全部 5 步均已完成） */
const STAGE_PROGRESS_INDEX: Record<StudioPipelineStage, number> = {
  planning: 0,
  'rag-retrieval': 1,
  'mcp-tools': 2,
  'llm-streaming': 3,
  'security-guard': 4,
  completed: 5,
};

/** 视觉步进器单步推进节奏（毫秒） */
const STEP_PACE_MS = 140;

const TOOL_STATUS_TEXT: Record<McpInvocationRecord['status'], string> = {
  running: '运行中',
  success: '成功',
  error: '失败',
};

/**
 * 展示五个执行阶段及 pi-Agent 的多轮决策记录。
 */
export function VisualPipelineBar({
  running,
  activeStage,
  agentSteps = [],
  agentSummary = null,
  ragTrace,
  workerElapsedMs,
  toolRecords,
  securityReport,
  runMeta,
  onJumpToFile,
}: VisualPipelineBarProps) {
  // -1 表示尚未开始，0 至 4 表示当前展示的执行阶段，5 表示全部完成。
  const [pacedIndex, setPacedIndex] = useState<number>(() => {
    if (!running && activeStage !== null) {
      return STAGE_PROGRESS_INDEX[activeStage];
    }
    return running ? 0 : -1;
  });

  // 当前展开详情的执行阶段。
  const [inspectedStage, setInspectedStage] = useState<Exclude<StudioPipelineStage, 'completed'> | null>(null);

  const timersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const wasRunningRef = useRef<boolean>(false);
  const pacingActiveRef = useRef<boolean>(false);
  const runningRef = useRef<boolean>(running);
  const activeStageRef = useRef<StudioPipelineStage | null>(activeStage);

  const clearStepTimers = useCallback(() => {
    for (const timer of timersRef.current) {
      clearTimeout(timer);
    }
    timersRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      clearStepTimers();
    };
  }, [clearStepTimers]);

  // 平滑视觉步进状态机
  useEffect(() => {
    runningRef.current = running;
    activeStageRef.current = activeStage;

    if (!running && activeStage === null) {
      clearStepTimers();
      wasRunningRef.current = false;
      pacingActiveRef.current = false;
      const resetTimer = setTimeout(() => {
        setPacedIndex(-1);
        setInspectedStage(null);
      }, 0);
      timersRef.current.push(resetTimer);
      return;
    }

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

    if (prefersReducedMotion) {
      clearStepTimers();
      wasRunningRef.current = running;
      pacingActiveRef.current = false;
      const targetIdx =
        !running && activeStage === 'completed'
          ? 5
          : STAGE_PROGRESS_INDEX[activeStage ?? 'planning'];
      const syncTimer = setTimeout(() => {
        setPacedIndex(targetIdx);
      }, 0);
      timersRef.current.push(syncTimer);
      return;
    }

    if (running && !wasRunningRef.current) {
      wasRunningRef.current = true;
      pacingActiveRef.current = true;
      clearStepTimers();

      const startTimer = setTimeout(() => {
        setInspectedStage(null);
        setPacedIndex(0);
      }, 0);
      timersRef.current.push(startTimer);

      for (let step = 1; step <= 3; step += 1) {
        const timer = setTimeout(() => {
          setPacedIndex(step);
        }, step * STEP_PACE_MS);
        timersRef.current.push(timer);
      }

      const guardTimer = setTimeout(() => {
        const backendIdx = activeStageRef.current
          ? STAGE_PROGRESS_INDEX[activeStageRef.current]
          : 0;
        if (!runningRef.current || backendIdx >= 4) {
          setPacedIndex(4);
        }
      }, 4 * STEP_PACE_MS);
      timersRef.current.push(guardTimer);

      const finishTimer = setTimeout(() => {
        pacingActiveRef.current = false;
        if (!runningRef.current || activeStageRef.current === 'completed') {
          setPacedIndex(5);
        }
      }, 5 * STEP_PACE_MS);
      timersRef.current.push(finishTimer);
      return;
    }

    if (running && wasRunningRef.current && !pacingActiveRef.current && activeStage) {
      const nextIdx = STAGE_PROGRESS_INDEX[activeStage];
      const followTimer = setTimeout(() => {
        setPacedIndex((prev) => Math.max(prev, nextIdx));
      }, 0);
      timersRef.current.push(followTimer);
      return;
    }

    if (!running && wasRunningRef.current) {
      wasRunningRef.current = false;
      if (!pacingActiveRef.current) {
        const stepFourTimer = setTimeout(() => {
          setPacedIndex((prev) => Math.max(prev, 4));
        }, 0);
        const doneTimer = setTimeout(() => {
          setPacedIndex(5);
        }, STEP_PACE_MS);
        timersRef.current.push(stepFourTimer, doneTimer);
      }
      return;
    }

    if (!running && !pacingActiveRef.current && activeStage !== null) {
      const targetIdx = STAGE_PROGRESS_INDEX[activeStage];
      const hydrateTimer = setTimeout(() => {
        setPacedIndex(targetIdx);
      }, 0);
      timersRef.current.push(hydrateTimer);
    }
  }, [running, activeStage, clearStepTimers]);

  useEffect(() => {
    if (!inspectedStage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setInspectedStage(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inspectedStage]);

  // 未开始执行前严格不渲染（满足 E2E getByLabel('Agent 执行阶段进度') toHaveCount(0) 契约）
  if (!running && activeStage === null && agentSteps.length === 0) {
    return null;
  }

  const agentToolCount =
    agentSummary?.toolCalls ??
    agentSteps.filter((s) => s.kind === 'tool').length;

  function resolveStepMetric(step: PipelineStepDescriptor, isDone: boolean, isActive: boolean): string {
    if (step.id === 'planning') {
      if (ragTrace && (isDone || isActive)) {
        return `${ragTrace.totalChunks} 切片就绪`;
      }
      return isActive ? '解析模块结构…' : step.defaultMetric;
    }

    if (step.id === 'rag-retrieval') {
      if (ragTrace && (isDone || isActive)) {
        const latency =
          typeof workerElapsedMs === 'number' ? workerElapsedMs : ragTrace.elapsedMs;
        return `命中 ${ragTrace.hits.length} 项 · ${latency.toFixed(1)} ms`;
      }
      return isActive ? '混合检索中…' : step.defaultMetric;
    }

    if (step.id === 'mcp-tools') {
      const total = agentToolCount || toolRecords.length;
      if (total > 0 && (isDone || isActive)) {
        const turns = agentSummary?.turns || Math.max(1, ...agentSteps.map((s) => s.turn || 1));
        return agentSteps.length > 0 ? `${turns} 轮 · ${total} 工具` : `${total} 个工具`;
      }
      return isDone ? '工具取证完成' : isActive ? '检查工具调用…' : step.defaultMetric;
    }

    if (step.id === 'llm-streaming') {
      if (runMeta && isDone) {
        return `${runMeta.mode} · ${runMeta.durationMs} ms`;
      }
      return isActive ? '流式生成中…' : step.defaultMetric;
    }

    if (step.id === 'security-guard') {
      if (securityReport && (isDone || isActive)) {
        const ratePct = Math.round(securityReport.verifiedReferenceRate * 100);
        return `路径核验率 ${ratePct}% · ${securityReport.score} 分`;
      }
      return isActive ? '核验路径隐患…' : step.defaultMetric;
    }

    return step.defaultMetric;
  }

  const inspectedDescriptor = inspectedStage
    ? PIPELINE_STEPS.find((item) => item.id === inspectedStage) ?? null
    : null;

  return (
    <div
      className="vpb-root"
      aria-label="Agent 执行阶段进度"
      role={running ? 'status' : 'region'}
    >
      {/* 执行阶段 */}
      <div className="vpb-track-row">
        {PIPELINE_STEPS.map((step, idx) => {
          const isDone = pacedIndex > idx;
          const isActive = pacedIndex === idx;
          const isInspected = inspectedStage === step.id;

          return (
            <button
              key={step.id}
              type="button"
              className="vpb-node-btn"
              aria-current={isActive ? 'step' : undefined}
              aria-expanded={isInspected}
              onClick={() =>
                setInspectedStage((prev) => (prev === step.id ? null : step.id))
              }
              title={`${isInspected ? '收起' : '查看'}执行阶段详情 · ${step.title}`}
            >
              <span className={`vpb-status-dot${isDone ? ' is-done' : ''}`} aria-hidden="true">
                {isDone && <Check size={10} strokeWidth={2} />}
              </span>
              <span className="vpb-node-copy">
                <span className="vpb-node-title">
                  {step.title}
                  <ChevronDown size={12} className="vpb-chevron" aria-hidden="true" />
                </span>
                <span className="vpb-node-metric">
                  {pacedIndex < idx && !running
                    ? step.defaultMetric
                    : resolveStepMetric(step, isDone, isActive)}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {/* 执行阶段详情 */}
      {inspectedDescriptor && (
        <div className="vpb-drawer" role="region" aria-label={`${inspectedDescriptor.title} 透视详情`}>
          <div className="vpb-drawer-head">
            <span className="vpb-drawer-title">
              <inspectedDescriptor.icon size={13} aria-hidden="true" />
              <span>{inspectedDescriptor.title}</span>
            </span>

            <div className="vpb-drawer-meta">
              {inspectedStage === 'rag-retrieval' && ragTrace && (
                <>
                  <span className="vpb-pill">BM25 + 特征哈希 RRF</span>
                  <span className="vpb-pill">
                    扫描 {ragTrace.totalChunks} 个切片 ·
                    <span className="vpb-duration">
                      {(workerElapsedMs ?? ragTrace.elapsedMs).toFixed(1)} ms
                    </span>
                  </span>
                </>
              )}

              {inspectedStage === 'mcp-tools' && (
                <span className="vpb-pill">pi-Agent + MCP JSON-RPC 2.0</span>
              )}

              {inspectedStage === 'security-guard' && securityReport && (
                <span className={`vpb-pill ${securityReport.passed ? 'is-ok' : 'is-warn'}`}>
                  路径核验率 {Math.round(securityReport.verifiedReferenceRate * 100)}%
                </span>
              )}

              <button
                type="button"
                className="vpb-close-btn"
                onClick={() => setInspectedStage(null)}
              >
                <X size={11} aria-hidden="true" /> 收起
              </button>
            </div>
          </div>

          {inspectedStage === 'planning' && (
            <div className="vpb-details">
              <span className="vpb-pill">解析源码模块与导入依赖</span>
              <span className="vpb-pill">
                {ragTrace ? `索引切片 ${ragTrace.totalChunks} 个` : '等待索引统计'}
              </span>
              {runMeta && <span className="vpb-pill">模型 {runMeta.modelLabel}</span>}
            </div>
          )}

          {inspectedStage === 'rag-retrieval' && (
            <>
              {ragTrace && ragTrace.hits.length > 0 ? (
                <div className="vpb-rag-grid">
                  {ragTrace.hits.slice(0, 6).map((hit, idx) => {
                    const maxRrf = Math.max(
                      ...ragTrace.hits.map((h) => h.rrfScore || 0.01),
                      0.035,
                    );
                    const scorePercent = Math.min(
                      100,
                      Math.max(22, Math.round(((hit.rrfScore || 0.01) / maxRrf) * 100)),
                    );
                    const fileShort = hit.filePath.split('/').slice(-2).join('/');
                    return (
                      <button
                        key={`${hit.chunkId || hit.filePath}-${hit.startLine}-${idx}`}
                        type="button"
                        className="vpb-hit-card"
                        onClick={() => onJumpToFile?.(hit.filePath, hit.startLine)}
                        title={`点击定位源码：${hit.filePath} (L${hit.startLine}-L${hit.endLine})`}
                      >
                        <div className="vpb-hit-top">
                          <span className="vpb-hit-file">
                            <FileCode2 size={12} aria-hidden="true" />
                            <span>
                              {fileShort}:L{hit.startLine}
                            </span>
                          </span>
                          <span className="vpb-hit-score">RRF {hit.rrfScore.toFixed(3)}</span>
                        </div>
                        <div className="vpb-score-track" aria-hidden="true">
                          <div className="vpb-score-fill" style={{ width: `${scorePercent}%` }} />
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="vpb-details">
                  <span className="vpb-pill">{ragTrace ? '未命中代码切片' : '等待检索结果'}</span>
                </div>
              )}
            </>
          )}

          {inspectedStage === 'mcp-tools' && (
            toolRecords.length > 0 ? (
              <table className="vpb-tool-table">
                <caption>工具调用轨迹</caption>
                <thead>
                  <tr>
                    <th scope="col">工具</th>
                    <th scope="col">状态</th>
                    <th scope="col">耗时（ms）</th>
                  </tr>
                </thead>
                <tbody>
                  {toolRecords.map((record) => (
                    <tr key={record.id} title={record.resultPreview || record.argsSummary}>
                      <td className="vpb-tool-name">{record.toolName}</td>
                      <td>
                        <span className={`vpb-tool-status is-${record.status}`}>
                          {TOOL_STATUS_TEXT[record.status]}
                        </span>
                      </td>
                      <td className="vpb-duration">
                        {record.status === 'running' ? '—' : record.durationMs}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <span className="vpb-node-metric">暂无工具调用记录</span>
            )
          )}

          {inspectedStage === 'llm-streaming' && (
            <div className="vpb-details">
              <span className="vpb-pill">
                引擎：{runMeta?.mode || (running ? '流式推理中' : '本地静态+RAG引擎')}
              </span>
              <span className="vpb-pill">
                模型：{runMeta?.modelLabel || 'RepoCare CodeStudio'}
              </span>
              {runMeta && (
                <span className="vpb-pill">
                  总耗时 <span className="vpb-duration">{runMeta.durationMs} ms</span>
                </span>
              )}
            </div>
          )}

          {inspectedStage === 'security-guard' && (
            <div className="vpb-details">
              {securityReport ? (
                <>
                  <span
                    className={`vpb-pill ${securityReport.findings.length === 0 ? 'is-ok' : 'is-warn'}`}
                  >
                    检查得分 {securityReport.score}/100 · 发现 {securityReport.findings.length} 项问题
                  </span>
                  {securityReport.referencedPaths.length > 0 ? (
                    securityReport.referencedPaths.slice(0, 6).map((refItem) =>
                      refItem.verified ? (
                        <button
                          key={refItem.path}
                          type="button"
                          className="vpb-ref-chip"
                          onClick={() => onJumpToFile?.(refItem.path)}
                          title={`查看快照中的文件 ${refItem.path}`}
                        >
                          <Check size={11} aria-hidden="true" />
                          <span>{refItem.path}</span>
                        </button>
                      ) : (
                        <span key={refItem.path} className="vpb-ref-chip is-unverified">
                          <span>未核验 {refItem.path}</span>
                        </span>
                      ),
                    )
                  ) : (
                    <span className="vpb-pill">报告中没有引用路径</span>
                  )}
                </>
              ) : (
                <span className="vpb-pill">等待安全检查与引用路径核验结果</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* pi-Agent 多轮决策记录 */}
      <PiAgentLiveGraph
        embedded
        steps={agentSteps}
        summary={agentSummary}
        running={running}
        workerElapsedMs={workerElapsedMs ?? null}
        ragTrace={ragTrace}
        fallbackToolRecords={toolRecords}
        onJumpToFile={onJumpToFile}
      />
    </div>
  );
}
