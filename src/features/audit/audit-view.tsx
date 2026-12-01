'use client';

import type { Overview } from '@/contracts/overview';
import { WORKSPACE_ZONE_META, isCliSnapshotWorkspace, type WorkspaceZone } from '@/contracts/zones';
import { changed, useWorkbench } from '@/features/workbench/client';
import { ProjectConnectionState } from '@/features/workbench/project-connection';
import { MaintenanceSupport } from '../workbench/maintenance-support';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  CircleHelp,
  Clock3,
  Cpu,
  Download,
  FileSearch,
  FileText,
  GitBranch,
  History,
  Info,
  ListTree,
  LoaderCircle,
  MessageSquare,
  Plus,
  RefreshCw,
  Route,
  Ruler,
  ShieldCheck,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import {
  isTerminal,
  nodeDefinitions,
  type AuditAgentActionPlan,
  type AuditCapabilities,
  type AuditRemediationProposal,
  type AuditReport,
  type AuditRun,
  type Category,
  type Evidence,
  type NodeId,
  type NodeStatus,
  type RunStatus,
  type ToolProgress,
} from '@/contracts/audit';
import '../../shared/styles/maintenance-views.css';
import './audit-workflow.css';
import './audit-studio.css';
import { AuditProgress } from './audit-progress';
import { ContributorJourney } from './contributor-journey';
import type { ModelSelection } from '@/contracts/models';

const lastRunKey = 'repocare.audit.last-run';
const repoUrlExamples = 'https://github.com/owner/repo 或 https://gitee.com/owner/repo';
const filters = ['全部', '文档', '协作', '工程'] as const;
const dimensions: readonly Category[] = ['文档', '协作', '工程'];
const statusLabels: Record<NodeStatus, string> = {
  pending: '等待执行',
  running: '正在执行',
  succeeded: '执行完成',
  failed: '执行失败',
  skipped: '已跳过',
  cancelled: '已取消',
};
const runLabels: Record<RunStatus, string> = {
  queued: '等待执行',
  running: '体检进行中',
  completed: '体检完成',
  failed: '体检未完成',
  cancelled: '体检已取消',
};
const checkLabels = { pass: '已通过', needs_attention: '待完善', unknown: '无法判断' };
const statusOrder = { needs_attention: 0, unknown: 1, pass: 2 };

/**
 * 统一发起体检接口请求并提取结构化错误消息。
 */
async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof body.error === 'string' ? body.error : `请求失败（${response.status}），请稍后重试。`,
    );
  }
  return body as T;
}

/**
 * 校验外部 GitHub 文件证据链接安全性。
 */
function safeEvidenceUrl(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      (url.hostname === 'github.com' || url.hostname === 'gitee.com') &&
      !url.username &&
      !url.password &&
      /^\/[^/]+\/[^/]+\/blob\/[^/]+\/.+/.test(url.pathname)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从 pi-Agent 事件记录中提取正在调用的只读快照工具名称。
 */
function extractAgentToolChip(event: ToolProgress): string {
  if (event.tool) return event.tool;
  const matched = event.message.match(
    /\b(read_file|search_files|list_files|grep_search|find_files|read_snapshot|inspect_\w+)\b/i,
  );
  if (matched) return matched[1];
  if (event.kind === 'turn') return 'pi-agent/turn';
  return event.kind === 'tool_start' ? 'snapshot_read' : 'verified';
}

function EvidenceList({ evidence }: { evidence: Evidence[] }) {
  if (!evidence.length) return <p className="aw-muted">暂未记录文件快照片段。</p>;
  return (
    <ul className="aw-evidence-list">
      {evidence.map((item, index) => {
        const url = safeEvidenceUrl(item.url);
        return (
          <li key={`${item.path}-${index}`}>
            <div className="aw-evidence-path">
              <FileText size={13} aria-hidden="true" />
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer">
                  {item.path}
                </a>
              ) : (
                <code>{item.path}</code>
              )}
            </div>
            {item.note && <p>{item.note}</p>}
            {item.excerpt && <pre>{item.excerpt}</pre>}
          </li>
        );
      })}
    </ul>
  );
}

function StatusIcon({ status }: { status: NodeStatus }) {
  if (status === 'running') return <LoaderCircle size={17} className="aw-spin" aria-hidden="true" />;
  if (status === 'succeeded') return <Check size={17} aria-hidden="true" />;
  if (status === 'failed') return <X size={17} aria-hidden="true" />;
  if (status === 'cancelled') return <Square size={13} aria-hidden="true" />;
  if (status === 'skipped') return <CircleHelp size={17} aria-hidden="true" />;
  return <Clock3 size={17} aria-hidden="true" />;
}

function dateLabel(date: string) {
  return new Date(date).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function ModelStamp({ model }: { model?: ModelSelection }) {
  if (!model) return null;
  return (
    <span className="aw-model-stamp">
      <Cpu size={12} aria-hidden="true" />
      <span>{model.name}</span>
      <code>{model.modelId}</code>
      <span>v{model.revision}</span>
      {model.source === 'environment' && <em>服务端</em>}
    </span>
  );
}

/**
 * 🤖 pi-Agent 只读快照核对脉冲时间轴。
 * 高亮展示工具调用芯片（read_file / search_files 等）与执行状态色标。
 */
function AgentActivity({ run }: { run: AuditRun }) {
  const events = run.agentEvents || [];
  const live = !isTerminal(run.status);

  return (
    <div className="aw-agent-activity">
      <div className="aw-tl-header">
        <span className="aw-tl-title">
          <Bot size={13} aria-hidden="true" />
          <span>pi-Agent 只读快照核对时间轴</span>
        </span>
        {events.length > 0 && <span className="aw-tl-count">{events.length} 步轨迹</span>}
      </div>

      {events.length ? (
        <ol className="aw-tl-list" aria-label="内容核对工具记录">
          {events.map((event, idx) => {
            const isLast = idx === events.length - 1;
            const stateClass = event.failed
              ? 'is-failed'
              : live && isLast && event.kind !== 'tool_end'
                ? 'is-pulsing'
                : event.kind === 'tool_end'
                  ? 'is-done'
                  : 'is-turn';
            const chip = extractAgentToolChip(event);
            const badgeText = event.failed
              ? '失败'
              : event.kind === 'tool_start'
                ? '调用'
                : event.kind === 'tool_end'
                  ? '完成'
                  : '轮次';

            return (
              <li
                key={event.index}
                className={`aw-tl-item ${stateClass}${event.failed ? ' aw-agent-event-failed' : ''}`}
              >
                <span className="aw-tl-node" aria-hidden="true" />
                <div className="aw-tl-body">
                  <div className="aw-tl-meta">
                    <code className="aw-tl-chip">{chip}</code>
                    <span className={`aw-tl-state ${stateClass}`}>{badgeText}</span>
                    <time dateTime={event.at}>
                      {new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false })}
                    </time>
                  </div>
                  <p>{event.message}</p>
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <div className="aw-tl-empty">
          <FileSearch size={14} aria-hidden="true" />
          <span>{run.model ? '等待回传快照核对工具轨迹…' : '未启用 pi-Agent 研判（当前仅静态规则）'}</span>
        </div>
      )}
    </div>
  );
}

function markdown(report: AuditReport) {
  const text = (value: string) => value.replace(/\r/g, '').replace(/([\\`*_[\]<>])/g, '\\$1');
  return [
    `# RepoCare 项目体检报告`,
    '',
    `仓库：${text(report.repository.fullName)}`,
    `分支：${text(report.repository.branch)}`,
    `提交：${report.repository.sha}`,
    `生成时间：${report.generatedAt}`,
    '',
    `## 检查范围`,
    '',
    text(report.scope),
    '',
    `内容研判状态：${report.agentStatus === 'completed' ? '分析完成' : report.agentStatus === 'disabled' ? '未启用，仅规则检查' : '分析失败，保留规则结果'}`,
    ...(report.model ? ['', `模型：${text(report.model.name)} / ${text(report.model.modelId)} / v${report.model.revision}`] : []),
    '',
    ...report.warnings.flatMap((value) => [`> ${text(value).replace(/\n/g, '\n> ')}`, '']),
    ...report.checks.flatMap((check) => [
      `## ${text(check.title)} · ${checkLabels[check.status]}`,
      '',
      `类别：${check.category}；来源：${check.source === 'agent' ? '内容研判' : '规则检查'}`,
      '',
      text(check.summary),
      '',
      '### 依据',
      '',
      ...check.evidence.flatMap((item) => [
        `- 文件：${text(item.path)}`,
        ...(safeEvidenceUrl(item.url) ? [`  链接：${safeEvidenceUrl(item.url)}`] : []),
        ...(item.note ? [`  ${text(item.note)}`] : []),
        ...(item.excerpt ? ['', ...item.excerpt.split('\n').map((line) => `    ${line}`), ''] : []),
      ]),
      '',
      ...(check.suggestion ? ['### 改进建议', '', text(check.suggestion), ''] : []),
    ]),
    '---',
    '检查结论仅对应上述提交版本。配置存在不代表已执行或测试通过。',
    '',
  ].join('\n');
}

function downloadReport(report: AuditReport, format: 'json' | 'md') {
  const content = format === 'json' ? JSON.stringify(report, null, 2) : markdown(report);
  const url = URL.createObjectURL(
    new Blob([content], {
      type: format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8',
    }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = `repocare-${report.repository.name}-${report.repository.sha.slice(0, 7)}.${format}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 判断体检项是否支持由 pi-Agent 自动读取仓库配置并起草修复文件。
 */
const DRAFTABLE_CHECK_IDS = new Set([
  'readme',
  'license',
  'contributing',
  'issue-template',
  'pr-template',
  'ci',
  'test-entry',
  'code-style',
  'agent-readme-clarity',
  'agent-contributing-clarity',
  'agent-command-consistency',
]);

/**
 * 仓库健康度可视化仪表舱 + 检查清单组件。
 */
function Report({
  report,
  isMountedLocal = false,
  isPureLocalRepo = false,
  onNotify,
  onJourney,
}: {
  report: AuditReport;
  isMountedLocal?: boolean;
  isPureLocalRepo?: boolean;
  onNotify: (message: string) => void;
  onJourney: () => void;
}) {
  const [filter, setFilter] = useState<(typeof filters)[number]>(() => {
    const value = typeof window === 'undefined' ? null : new URL(window.location.href).searchParams.get('category');
    return filters.find((item) => item === value) || '全部';
  });
  const [statusFilter, setStatusFilter] = useState<keyof typeof checkLabels | 'all'>(() => {
    const value = typeof window === 'undefined' ? null : new URL(window.location.href).searchParams.get('status');
    return value === 'pass' || value === 'needs_attention' || value === 'unknown' ? value : 'all';
  });
  const [expanded, setExpanded] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : new URL(window.location.href).searchParams.get('check'),
  );
  const [actionPlan, setActionPlan] = useState<AuditAgentActionPlan | null>(() => report.agentActionPlan ?? null);
  const [planningBusy, setPlanningBusy] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchSavedCount, setBatchSavedCount] = useState<number | null>(null);
  const [draftingCheckId, setDraftingCheckId] = useState<string | null>(null);
  const [applyingCheckId, setApplyingCheckId] = useState<string | null>(null);
  const [proposalsByCheck, setProposalsByCheck] = useState<Record<string, AuditRemediationProposal>>({});
  const [remediateError, setRemediateError] = useState('');

  async function handleApplyCheckToLocal(checkId: string, existingProposal?: AuditRemediationProposal) {
    if (applyingCheckId || draftingCheckId) return;
    let allowOverwrite = existingProposal?.actionKind === 'update';
    if (allowOverwrite && typeof window !== 'undefined') {
      const confirmed = window.confirm(`本机工作树已存在 ${existingProposal?.targetPath}，是否确认将起草内容覆盖写入工作树（不会自动 git commit）？`);
      if (!confirmed) return;
    }
    setApplyingCheckId(checkId);
    setRemediateError('');
    try {
      const submitApply = async (overwrite: boolean) =>
        request<{ proposal: AuditRemediationProposal }>(
          `/api/audit/runs/${encodeURIComponent(report.runId)}/remediate`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'apply-local',
              checkId,
              ...(existingProposal
                ? { targetPath: existingProposal.targetPath, content: existingProposal.content }
                : {}),
              allowOverwrite: overwrite,
            }),
          },
        );

      let res: { proposal: AuditRemediationProposal };
      try {
        res = await submitApply(Boolean(allowOverwrite));
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : '';
        if (!allowOverwrite && /已存在|确认覆盖/.test(msg) && typeof window !== 'undefined') {
          if (!window.confirm(`${msg}\n是否确认覆盖写入本机工作树（不会自动 git commit）？`)) {
            return;
          }
          allowOverwrite = true;
          res = await submitApply(true);
        } else {
          throw firstErr;
        }
      }
      setProposalsByCheck((prev) => ({ ...prev, [checkId]: res.proposal }));
      setExpanded(checkId);
      changed();
      onNotify(`已受控写入本机工作树：${res.proposal.writtenToLocalPath || res.proposal.targetPath}（未自动提交，可前往工作树与安检核对差异）`);
    } catch (err) {
      setRemediateError(err instanceof Error ? err.message : '写入本机工作树未完成');
    } finally {
      setApplyingCheckId(null);
    }
  }

  async function handleGeneratePlan() {
    if (planningBusy) return;
    setPlanningBusy(true);
    setRemediateError('');
    try {
      const res = await request<{ plan: AuditAgentActionPlan }>(
        `/api/audit/runs/${encodeURIComponent(report.runId)}/remediate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'plan' }),
        },
      );
      setActionPlan(res.plan);
    } catch (err) {
      setRemediateError(err instanceof Error ? err.message : '无法生成整改方案');
    } finally {
      setPlanningBusy(false);
    }
  }

  async function handleDraftSingleCheck(checkId: string, saveToDrafts: boolean) {
    if (draftingCheckId) return;
    setDraftingCheckId(checkId);
    setRemediateError('');
    try {
      const res = await request<{ proposal: AuditRemediationProposal }>(
        `/api/audit/runs/${encodeURIComponent(report.runId)}/remediate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'draft-check', checkId, saveToDrafts }),
        },
      );
      setProposalsByCheck((prev) => ({ ...prev, [checkId]: res.proposal }));
      setExpanded(checkId);
      if (saveToDrafts && res.proposal.draftId) {
        changed();
        onNotify(`已生成并保存草稿：${res.proposal.targetPath}`);
      }
    } catch (err) {
      setRemediateError(err instanceof Error ? err.message : '起草修复文件未完成');
    } finally {
      setDraftingCheckId(null);
    }
  }

  async function handleDraftBatchAll() {
    if (batchBusy) return;
    setBatchBusy(true);
    setRemediateError('');
    try {
      const res = await request<{ proposals: AuditRemediationProposal[]; savedCount: number }>(
        `/api/audit/runs/${encodeURIComponent(report.runId)}/remediate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'draft-batch' }),
        },
      );
      const mapUpdates: Record<string, AuditRemediationProposal> = {};
      for (const p of res.proposals) {
        mapUpdates[p.checkId] = p;
      }
      setProposalsByCheck((prev) => ({ ...prev, ...mapUpdates }));
      setBatchSavedCount(res.savedCount);
      changed();
      onNotify(`已根据仓库真实配置批量生成 ${res.savedCount} 份改进草稿。`);
    } catch (err) {
      setRemediateError(err instanceof Error ? err.message : '批量起草未完成');
    } finally {
      setBatchBusy(false);
    }
  }

  const total = report.checks.length;
  const passed = report.checks.filter((item) => item.status === 'pass').length;
  const attention = report.checks.filter((item) => item.status === 'needs_attention').length;
  const unknown = report.checks.filter((item) => item.status === 'unknown').length;
  const passRate = total > 0 ? Math.round((passed / total) * 100) : 0;

  // SVG 动态多段圆环几何参数（r = 44，周长 C ≈ 276.46）
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const passArc = total > 0 ? (passed / total) * circumference : 0;
  const attentionArc = total > 0 ? (attention / total) * circumference : 0;
  const unknownArc = total > 0 ? (unknown / total) * circumference : 0;

  const visible = report.checks
    .filter(
      (item) =>
        (filter === '全部' || item.category === filter) &&
        (statusFilter === 'all' || item.status === statusFilter),
    )
    .sort((a, b) => statusOrder[a.status] - statusOrder[b.status]);

  return (
    <section className="aw-report" aria-labelledby="aw-report-title">
      {/* 报告顶栏：仓库标识 + 快捷动作与导出 */}
      <div className="aw-section-heading">
        <div>
          <span className="aw-section-label">
            <ShieldCheck size={15} aria-hidden="true" />
            仓库健康度快照报告
          </span>
          <h1 id="aw-report-title">{report.repository.fullName}</h1>
          <p>
            <GitBranch size={13} aria-hidden="true" />
            {report.repository.branch}
            <code>{report.repository.sha.slice(0, 7)}</code>
            <span>{dateLabel(report.generatedAt)}</span>
          </p>
        </div>
        <div className="aw-downloads">
          <button className="button button-primary" type="button" onClick={onJourney}>
            <Route size={14} />
            验证贡献路径
          </button>
          <Link className="button button-secondary" href="/overview">
            查看项目概览
          </Link>
          {(['md', 'json'] as const).map((format) => (
            <button
              key={format}
              type="button"
              className="button button-secondary"
              onClick={() => {
                downloadReport(report, format);
                onNotify(`已导出 ${format === 'md' ? 'Markdown' : 'JSON'} 体检报告。`);
              }}
            >
              <Download size={14} aria-hidden="true" />
              {format === 'md' ? 'Markdown' : 'JSON'}
            </button>
          ))}
        </div>
      </div>

      {/* 仓库健康度可视化仪表舱：左侧多段圆环仪表盘 + 右侧三大维度联动能量条 */}
      <div className="aw-cockpit" role="region" aria-label="仓库健康度可视化仪表舱">
        <div className="aw-cockpit-main">
          {/* 左侧：SVG 动态多段圆环仪表盘 */}
          <div className="aw-gauge-panel">
            <div className="aw-gauge-ring-wrap">
              <svg className="aw-gauge-svg" viewBox="0 0 112 112" aria-hidden="true">
                <circle className="aw-gauge-track" cx="56" cy="56" r={radius} />
                {passArc > 0 && (
                  <circle
                    className="aw-gauge-seg is-pass"
                    cx="56"
                    cy="56"
                    r={radius}
                    strokeDasharray={`${passArc} ${circumference}`}
                    strokeDashoffset={0}
                    transform="rotate(-90 56 56)"
                  />
                )}
                {attentionArc > 0 && (
                  <circle
                    className="aw-gauge-seg is-attention"
                    cx="56"
                    cy="56"
                    r={radius}
                    strokeDasharray={`${attentionArc} ${circumference}`}
                    strokeDashoffset={-passArc}
                    transform="rotate(-90 56 56)"
                  />
                )}
                {unknownArc > 0 && (
                  <circle
                    className="aw-gauge-seg is-unknown"
                    cx="56"
                    cy="56"
                    r={radius}
                    strokeDasharray={`${unknownArc} ${circumference}`}
                    strokeDashoffset={-(passArc + attentionArc)}
                    transform="rotate(-90 56 56)"
                  />
                )}
              </svg>
              <div className="aw-gauge-center">
                <strong>
                  {passRate}
                  <small>%</small>
                </strong>
                <span>通过率</span>
              </div>
            </div>

            <div className="aw-gauge-pills">
              <button
                type="button"
                className={`aw-stat-pill is-pass${statusFilter === 'pass' ? ' is-active' : ''}`}
                aria-label={`按已通过筛选（${passed} 项）`}
                aria-pressed={statusFilter === 'pass'}
                onClick={() => setStatusFilter((cur) => (cur === 'pass' ? 'all' : 'pass'))}
              >
                <Check size={13} aria-hidden="true" />
                <span>通过</span>
                <strong>{passed}</strong>
              </button>
              <button
                type="button"
                className={`aw-stat-pill is-attention${statusFilter === 'needs_attention' ? ' is-active' : ''}`}
                aria-label={`按待完善筛选（${attention} 项）`}
                aria-pressed={statusFilter === 'needs_attention'}
                onClick={() =>
                  setStatusFilter((cur) => (cur === 'needs_attention' ? 'all' : 'needs_attention'))
                }
              >
                <CircleDashed size={13} aria-hidden="true" />
                <span>待完善</span>
                <strong>{attention}</strong>
              </button>
              <button
                type="button"
                className={`aw-stat-pill is-unknown${statusFilter === 'unknown' ? ' is-active' : ''}`}
                aria-label={`按无法判断筛选（${unknown} 项）`}
                aria-pressed={statusFilter === 'unknown'}
                onClick={() => setStatusFilter((cur) => (cur === 'unknown' ? 'all' : 'unknown'))}
              >
                <CircleHelp size={13} aria-hidden="true" />
                <span>未知</span>
                <strong>{unknown}</strong>
              </button>
            </div>
          </div>

          {/* 右侧：文档 · 协作 · 工程 三大维度水平分段能量条（点击联动筛选器） */}
          <div className="aw-dim-panel">
            <div className="aw-dim-head">
              <span>三大工程维度能量分布</span>
              <small>点击任意维度条可联动过滤清单</small>
            </div>
            <div className="aw-dim-list">
              {dimensions.map((dim) => {
                const dimItems = report.checks.filter((c) => c.category === dim);
                const dTotal = dimItems.length;
                const dPass = dimItems.filter((c) => c.status === 'pass').length;
                const dAtt = dimItems.filter((c) => c.status === 'needs_attention').length;
                const dUnk = dimItems.filter((c) => c.status === 'unknown').length;
                const activeDim = filter === dim;
                const DimIcon = dim === '文档' ? FileText : dim === '协作' ? GitBranch : Wrench;

                return (
                  <button
                    key={dim}
                    type="button"
                    className={`aw-dim-row${activeDim ? ' is-active' : ''}`}
                    aria-label={`联动筛选${dim}维度（通过 ${dPass}/${dTotal}）`}
                    aria-pressed={activeDim}
                    onClick={() => setFilter((cur) => (cur === dim ? '全部' : dim))}
                  >
                    <span className="aw-dim-name">
                      <DimIcon size={14} aria-hidden="true" />
                      <strong>{dim}</strong>
                    </span>
                    <span className="aw-dim-bar" aria-hidden="true">
                      {dTotal > 0 ? (
                        <>
                          {dPass > 0 && (
                            <i
                              className="is-pass"
                              style={{ width: `${(dPass / dTotal) * 100}%` }}
                            />
                          )}
                          {dAtt > 0 && (
                            <i
                              className="is-attention"
                              style={{ width: `${(dAtt / dTotal) * 100}%` }}
                            />
                          )}
                          {dUnk > 0 && (
                            <i
                              className="is-unknown"
                              style={{ width: `${(dUnk / dTotal) * 100}%` }}
                            />
                          )}
                        </>
                      ) : (
                        <i className="is-empty" style={{ width: '100%' }} />
                      )}
                    </span>
                    <span className="aw-dim-ratio">
                      <strong>{dPass}</strong>
                      <small>/{dTotal}</small>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* 底部浓缩徽章栏：取代冗长范围说明 */}
        <div className="aw-cockpit-foot">
          <span className="aw-foot-chip is-accent">
            {report.agentStatus === 'completed' ? (
              <>
                <Bot size={12} aria-hidden="true" />
                pi-Agent 研判已完成
              </>
            ) : report.agentStatus === 'disabled' ? (
              <>
                <Ruler size={12} aria-hidden="true" />
                静态规则检查模式
              </>
            ) : (
              <>
                <Info size={12} aria-hidden="true" />
                研判中断 · 已保留规则基线
              </>
            )}
          </span>
          <span className="aw-foot-chip">
            <ShieldCheck size={12} aria-hidden="true" />
            只读快照 · 对应提交 {report.repository.sha.slice(0, 7)}
          </span>
          {report.scope && (
            <span className="aw-foot-chip is-muted" title={report.scope}>
              范围：{report.scope}
            </span>
          )}
          {report.model && <ModelStamp model={report.model} />}
        </div>
      </div>

      {report.warnings.length > 0 && (
        <div className="aw-notice aw-notice-warning">
          <Info size={15} aria-hidden="true" />
          <ul>
            {report.warnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </div>
      )}

      {/* 本机提交前工程安全门禁（Pre-PR Engineering Gate）专属面板 */}
      {report.localEngineeringGate && report.localEngineeringGate.items.length > 0 && (
        <section className="aw-local-gate" aria-label="本机提交前工程安全门禁">
          <div className="aw-local-gate-head">
            <div>
              <span className="aw-section-label">
                <ShieldCheck size={14} aria-hidden="true" />
                Pre-PR Engineering Gate · 本机提交前工程门禁
              </span>
              <h2>代码敏感资产、锁文件与合并冲突硬核门禁</h2>
            </div>
            <span
              className={`aw-gate-verdict ${
                report.localEngineeringGate.readyForPr ? 'is-ready' : 'is-blocked'
              }`}
            >
              {report.localEngineeringGate.readyForPr
                ? `门禁放行 · 通过 ${report.localEngineeringGate.passCount}/${report.localEngineeringGate.items.length}`
                : `存在 ${report.localEngineeringGate.blockerCount} 项提交阻断风险`}
            </span>
          </div>
          <div className="aw-local-gate-grid">
            {report.localEngineeringGate.items.map((gateItem) => (
              <article
                key={gateItem.id}
                className={`aw-local-gate-card is-${gateItem.status}`}
              >
                <div className="aw-local-gate-top">
                  <strong>{gateItem.title}</strong>
                  <span className={`aw-gate-pill is-${gateItem.status}`}>
                    {gateItem.status === 'pass'
                      ? '通过'
                      : gateItem.status === 'blocker'
                        ? '阻断'
                        : gateItem.status === 'needs_attention'
                          ? '待处理'
                          : '未知'}
                  </span>
                </div>
                <p>{gateItem.summary}</p>
                {gateItem.affectedPaths.length > 0 && (
                  <div className="aw-local-gate-paths">
                    {gateItem.affectedPaths.slice(0, 4).map((p) => (
                      <Link
                        key={p}
                        href={`/local?focus=${encodeURIComponent(p)}`}
                        className="aw-local-gate-path"
                        title="在工作树与安检中定位此文件"
                      >
                        <code>{p}</code>
                      </Link>
                    ))}
                  </div>
                )}
                {gateItem.suggestion && (
                  <small className="aw-local-gate-tip">建议：{gateItem.suggestion}</small>
                )}
              </article>
            ))}
          </div>
        </section>
      )}

      {/* pi-Agent 仓库探查与原位补齐行动栏：让体检报告不止于只读告警，更能结合仓库配置直接产出修复草稿 */}
      {(attention > 0 || unknown > 0) && (
        <section className="aw-agent-plan-bar" aria-label="体检整改与草稿">
          <div className="aw-agent-plan-head">
            <div className="aw-agent-plan-title">
              <Bot size={16} aria-hidden="true" />
              <strong>按体检结果准备草稿</strong>
              <span>
                按规则给待完善项排序，依据快照中的文件和脚本起草修改。草稿要经过人工审阅，不会自动提交。
              </span>
            </div>

            <div className="aw-agent-plan-actions">
              <button
                type="button"
                className="button button-secondary"
                disabled={planningBusy}
                onClick={() => void handleGeneratePlan()}
              >
                {planningBusy ? '正在分析仓库快照…' : actionPlan ? '重新规划优先级' : '生成整改计划'}
              </button>

              {attention > 0 && (
                <button
                  type="button"
                  className="button button-primary"
                  disabled={batchBusy}
                  onClick={() => void handleDraftBatchAll()}
                >
                  {batchBusy ? '正在批量起草…' : `一键起草全部待完善文件 (${attention})`}
                </button>
              )}

              {batchSavedCount !== null && batchSavedCount > 0 && (
                <Link className="button button-secondary" href="/improvements">
                  前往审阅 {batchSavedCount} 份草稿 →
                </Link>
              )}
            </div>
          </div>

          {remediateError && (
            <p className="as-error" role="alert">
              {remediateError}
            </p>
          )}

          {actionPlan && (
            <>
              <div className="aw-plan-steps">
                <span>{actionPlan.summary}</span>
                {actionPlan.steps.map((s) => (
                  <span key={s.step}>
                    <code>[{s.tool}]</code> {s.summary}
                  </span>
                ))}
              </div>

              <div className="aw-priority-list">
                {actionPlan.priorities.map((item) => (
                  <div key={item.checkId} className="aw-priority-row">
                    <div className="aw-priority-left">
                      <span
                        className={`aw-prio-tag ${
                          item.priority === 'P0'
                            ? 'is-p0'
                            : item.priority === 'P1'
                              ? 'is-p1'
                              : ''
                        }`}
                      >
                        {item.priority}
                      </span>
                      <strong>{item.checkTitle}</strong>
                      <code>{item.targetPath}</code>
                      <span>{item.reason}</span>
                    </div>

                    {item.canAutoDraft && (
                      <button
                        type="button"
                        className="button button-secondary"
                        disabled={draftingCheckId === item.checkId}
                        onClick={() => void handleDraftSingleCheck(item.checkId, false)}
                      >
                        {draftingCheckId === item.checkId ? '起草中…' : '预览修复文件内容'}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      )}

      {/* 筛选控制栏（100% 保留 E2E 选择器契约） */}
      <div className="aw-checklist-bar">
        <div className="mv-filter-row" aria-label="按检查类别筛选">
          {filters.map((item) => (
            <button
              key={item}
              type="button"
              className={`mv-filter ${filter === item ? 'mv-filter-active' : ''}`}
              aria-pressed={filter === item}
              onClick={() => setFilter(item)}
            >
              {item}
              <span>
                {item === '全部'
                  ? report.checks.length
                  : report.checks.filter((check) => check.category === item).length}
              </span>
            </button>
          ))}
        </div>
        <div className="mv-filter-row" aria-label="按检查状态筛选">
          {(['all', 'needs_attention', 'unknown', 'pass'] as const).map((item) => (
            <button
              key={item}
              type="button"
              className={`mv-filter ${statusFilter === item ? 'mv-filter-active' : ''}`}
              aria-pressed={statusFilter === item}
              onClick={() => setStatusFilter(item)}
            >
              {item === 'all' ? '全部状态' : checkLabels[item]}
            </button>
          ))}
        </div>
      </div>

      {/* 紧凑体检项卡片流：右侧直观展示 类别徽章 + 来源徽章 + 状态胶囊 */}
      <div className="mv-check-list aw-compact-checks">
        {visible.map((item) => {
          const open = expanded === item.id;
          const statusClass =
            item.status === 'pass' ? 'passed' : item.status === 'needs_attention' ? 'pending' : 'unknown';
          const canDraft = item.status !== 'pass' && DRAFTABLE_CHECK_IDS.has(item.id);
          const proposal = proposalsByCheck[item.id];
          const isDrafting = draftingCheckId === item.id;

          return (
            <article className={`mv-check ${open ? 'mv-check-open' : ''}`} key={item.id}>
              <button
                type="button"
                className="mv-check-trigger aw-check-row"
                aria-expanded={open}
                aria-controls={`aw-check-${item.id}`}
                onClick={() => setExpanded(open ? null : item.id)}
              >
                <span className="mv-check-name">
                  <span className={`mv-check-symbol mv-${statusClass}`}>
                    {item.status === 'pass' ? (
                      <Check size={14} aria-hidden="true" />
                    ) : item.status === 'unknown' ? (
                      <CircleHelp size={15} aria-hidden="true" />
                    ) : (
                      <CircleDashed size={15} aria-hidden="true" />
                    )}
                  </span>
                  <span>
                    <strong>{item.title}</strong>
                    <span className="mv-check-summary">{item.summary}</span>
                  </span>
                </span>

                <span className="aw-check-badges">
                  <span className="aw-chip-cat">{item.category}</span>
                  <span className={`aw-chip-src ${item.source === 'agent' ? 'is-agent' : 'is-rule'}`}>
                    {item.source === 'agent' ? (
                      <>
                        <Bot size={11} aria-hidden="true" />
                        Agent 核对
                      </>
                    ) : (
                      <>
                        <Ruler size={11} aria-hidden="true" />
                        规则检查
                      </>
                    )}
                  </span>
                  <span className={`aw-status-pill mv-status-${statusClass}`}>
                    {checkLabels[item.status]}
                  </span>
                </span>

                <ChevronDown size={16} className={open ? 'mv-chevron-open' : ''} aria-hidden="true" />
              </button>

              {open && (
                <div id={`aw-check-${item.id}`} className="mv-check-detail aw-check-expanded">
                  <div className="aw-detail-card">
                    <span className="mv-detail-label">
                      <FileText size={13} aria-hidden="true" />
                      {item.source === 'agent' ? '快照核对依据' : '规则检查依据'}
                    </span>
                    <EvidenceList evidence={item.evidence} />
                  </div>
                  <div className="aw-detail-card">
                    <span className="mv-detail-label">
                      <Wrench size={13} aria-hidden="true" />
                      改进建议与自动补齐
                    </span>
                    <p>{item.suggestion || '当前项无需额外改动，可结合仓库上下文按需维护。'}</p>
                    {item.status !== 'pass' && (
                      <div className="aw-check-ai-actions">
                        {canDraft && !proposal && (
                          <button
                            type="button"
                            className="button button-primary"
                            disabled={isDrafting || applyingCheckId === item.id}
                            onClick={() => void handleDraftSingleCheck(item.id, false)}
                          >
                            <Bot size={14} aria-hidden="true" />
                            {isDrafting ? '正在读取快照起草…' : 'Agent 起草修复文件'}
                          </button>
                        )}
                        {canDraft && isMountedLocal && !proposal?.writtenToLocalPath && (
                          <button
                            type="button"
                            className={proposal ? 'button button-primary' : 'button button-secondary'}
                            disabled={isDrafting || applyingCheckId === item.id}
                            onClick={() => void handleApplyCheckToLocal(item.id, proposal)}
                          >
                            {applyingCheckId === item.id
                              ? '正在写入工作树…'
                              : proposal
                                ? '确认受控写入本机工作树'
                                : '起草并写入本机工作树'}
                          </button>
                        )}
                        {proposal?.writtenToLocalPath && (
                          <Link
                            className="button button-primary"
                            href={`/local?focus=${encodeURIComponent(proposal.writtenToLocalPath)}`}
                          >
                            已写入本机工作树 · 核对 Git Diff →
                          </Link>
                        )}
                        {canDraft && !isPureLocalRepo && !proposal?.draftId && (
                          <button
                            type="button"
                            className="button button-secondary"
                            disabled={isDrafting || applyingCheckId === item.id}
                            onClick={() => void handleDraftSingleCheck(item.id, true)}
                          >
                            {isDrafting ? '保存中…' : '直接起草并存入草稿箱'}
                          </button>
                        )}
                        {!isPureLocalRepo && proposal?.draftId && (
                          <Link
                            className="button button-primary"
                            href={`/improvements?draft=${encodeURIComponent(proposal.draftId)}`}
                          >
                            已存入草稿箱 · 打开审阅 →
                          </Link>
                        )}
                      </div>
                    )}
                  </div>

                  {proposal && (
                    <div className="aw-remediate-preview">
                      <div className="aw-remediate-meta">
                        <span>
                          <strong>{proposal.actionKind === 'create' ? '拟新建' : '拟更新'}：</strong>
                          <code>{proposal.targetPath}</code> · {proposal.rationale}
                        </span>
                        <span>
                          {proposal.qualityPassed ? '质量校验通过（0 阻断项）' : proposal.qualityNotes[0] || '请人工复核'}
                        </span>
                      </div>
                      <div className="aw-plan-steps">
                        {proposal.steps.map((st) => (
                          <span key={st.step}>
                            <code>[{st.tool}]</code> {st.summary}
                          </span>
                        ))}
                      </div>
                      <pre className="aw-remediate-code">{proposal.content}</pre>
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
        {visible.length === 0 && <p className="aw-empty-filter">当前筛选条件下暂无检查项。</p>}
      </div>

      <MaintenanceSupport
        kind="docs"
        anchor={`audit:${report.runId}`}
        sourceCommitSha={report.repository.sha}
        repoUrl={report.repository.url}
        branch={report.repository.branch}
        title="跨文件改进核对"
        actionLabel="核对跨文件改进依据"
        goal={`围绕体检报告中的待完善项 ${report.checks
          .filter((c) => c.status !== 'pass')
          .map((c) => c.title)
          .join('、')
          .slice(0, 800)}，在固定提交 ${report.repository.sha} 中读取相关文档、实现与脚本约定，核对相互影响，给出有源码依据的改进建议；有明确原文时可提出补丁。不要把规则检查当作完整实现审查，不执行或发布。`}
      />
    </section>
  );
}

function auditSnapshotSource(run: AuditRun, latestLocalRunId?: string) {
  if (run.id === latestLocalRunId || run.repository?.sourceKind === 'local' || /^https:\/\/github\.com\/(local|local-workspace)\//.test(run.repoUrl)) return 'local';
  if (run.repository?.sourceKind === 'sample' || run.repoUrl.startsWith('https://github.com/repocare-samples/')) return 'sample';
  return 'remote';
}

function AuditZoneSwitch({ zone, source }: { zone: WorkspaceZone; source: ReturnType<typeof auditSnapshotSource> | null }) {
  const local = zone === 'local';
  return (
    <div className="audit-zone">
      <strong>{local ? '本地合规体检' : '远端社区体检'} · {WORKSPACE_ZONE_META[zone].badge}</strong>
      <Link className="button button-secondary" href={local ? '/audit?zone=remote' : '/audit?zone=local'}>
        {local ? '切换至远端项目体检' : '切换至本地合规体检'}
      </Link>
      {source && source !== zone && (
        <small>当前记录来自{source === 'sample' ? '内置示例' : source === 'local' ? '本地工作树' : '远端仓库'}</small>
      )}
    </div>
  );
}

function subscribeToShellZone(onChange: () => void) {
  const shell = document.querySelector('.app-shell');
  if (!shell) return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(shell, { attributes: true, attributeFilter: ['data-active-zone'] });
  return () => observer.disconnect();
}

type AuditViewProps = { onNotify: (message: string) => void };

export function AuditView(props: AuditViewProps) {
  return <Suspense fallback={null}><AuditWorkspace {...props} /></Suspense>;
}

function AuditWorkspace(props: AuditViewProps) {
  const requestedZone = useSearchParams().get('zone');
  const shellZone = useSyncExternalStore(
    subscribeToShellZone,
    () => document.querySelector('.app-shell')?.getAttribute('data-active-zone'),
    () => null,
  );
  const zone = requestedZone === 'local' || requestedZone === 'remote' ? requestedZone : shellZone === 'local' ? 'local' : 'remote';
  return <AuditStudio key={zone} zone={zone} {...props} />;
}

function AuditStudio({ onNotify, zone }: AuditViewProps & { zone: WorkspaceZone }) {
  const { data: workbench, error: projectError, refresh: refreshProject } = useWorkbench();
  const project = workbench?.remoteProject === undefined ? workbench?.project : workbench.remoteProject;
  const localProject = workbench?.localProject;
  const mountedLocalProject = isCliSnapshotWorkspace(localProject) ? null : localProject;
  const [repoUrl, setRepoUrl] = useState('');
  const [branch, setBranch] = useState('');
  const [capabilities, setCapabilities] = useState<AuditCapabilities | null>(null);
  const [capabilityError, setCapabilityError] = useState(false);
  const [run, setRun] = useState<AuditRun | null>(null);
  const [history, setHistory] = useState<AuditRun[]>([]);
  const [selected, setSelected] = useState<NodeId>('repository');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [connected, setConnected] = useState(false);
  const [panel, setPanel] = useState<'conversation' | 'report' | 'journey'>('conversation');
  const [historyOpen, setHistoryOpen] = useState(false);
  const selectedRunId = useRef<string | null>(null);
  const busy = useRef(false);
  const loadVersion = useRef(0);
  const runId = run?.id;
  const runStatus = run?.status;
  const active = !!runStatus && !isTerminal(runStatus);

  const updateSnapshot = useCallback((snapshot: AuditRun) => {
    if (selectedRunId.current !== snapshot.id) return;
    setRun((previous) =>
      previous && previous.id === snapshot.id && previous.seq > snapshot.seq ? previous : snapshot,
    );
    setHistory((previous) => {
      const existing = previous.find((item) => item.id === snapshot.id);
      if (existing && existing.seq > snapshot.seq) return previous;
      return [snapshot, ...previous.filter((item) => item.id !== snapshot.id)]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 8);
    });
  }, []);

  const rememberRun = useCallback((id: string) => {
    selectedRunId.current = id;
    try {
      localStorage.setItem(lastRunKey, id);
    } catch {
      /* URL recovery remains available. */
    }
    const url = new URL(window.location.href);
    if (url.searchParams.get('run') !== id) {
      for (const key of ['category', 'status', 'check']) url.searchParams.delete(key);
    }
    url.searchParams.delete('new');
    url.searchParams.set('run', id);
    window.history.replaceState(window.history.state, '', url);
  }, []);

  const loadRun = useCallback(
    async (id: string) => {
      const version = ++loadVersion.current;
      const tab =
        typeof window !== 'undefined' ? new URL(window.location.href).searchParams.get('tab') : null;
      const requestedPanel = tab === 'journey' || tab === 'report' ? tab : 'conversation';
      selectedRunId.current = id;
      setLoading(true);
      setError('');
      setRun(null);
      setConnected(false);
      setPanel(requestedPanel);
      setHistoryOpen(false);
      try {
        const snapshot = await request<AuditRun>(`/api/audit/runs/${encodeURIComponent(id)}`);
        if (version !== loadVersion.current) return;
        rememberRun(snapshot.id);
        updateSnapshot(snapshot);
        changed();
        setRepoUrl(snapshot.repoUrl);
        setBranch(snapshot.branch || '');
        setSelected(
          snapshot.nodes.find((item) => item.status === 'running')?.id ||
            snapshot.nodes.find((item) => item.status === 'failed')?.id ||
            'repository',
        );
      } catch (cause) {
        if (version === loadVersion.current) {
          setError(cause instanceof Error ? cause.message : '无法读取体检任务，请重试。');
        }
      } finally {
        if (version === loadVersion.current) setLoading(false);
      }
    },
    [rememberRun, updateSnapshot],
  );

  useEffect(() => {
    let disposed = false;
    const fetchCapabilities = () =>
      request<AuditCapabilities>('/api/audit/capabilities')
        .then((value) => {
          if (!disposed) {
            setCapabilities(value);
            setCapabilityError(false);
          }
        })
        .catch(() => {
          if (!disposed) setCapabilityError(true);
        });
    void (async () => {
      await fetchCapabilities();
      if (disposed) return;
      void request<{ runs: AuditRun[] }>('/api/audit/runs?limit=8')
        .then((value) => {
          if (!disposed) {
            setHistory((previous) =>
              [...new Map([...value.runs, ...previous].map((item) => [item.id, item])).values()]
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                .slice(0, 8),
            );
          }
        })
        .catch(() => {
          /* Run loading reports its own error. */
        });
      const url = new URL(window.location.href);
      const id = url.searchParams.get('run');
      if (id) {
        void loadRun(id);
        return;
      }
      if (zone === 'local') {
        if (!url.searchParams.has('new') && localProject?.latestAuditRunId) {
          void loadRun(localProject.latestAuditRunId);
          return;
        }
        setLoading(false);
        return;
      }
      try {
        const overview = await request<Overview>('/api/workbench/overview');
        if (disposed) return;
        if (!url.searchParams.has('new') && overview.latestRun) {
          void loadRun(overview.latestRun.id);
          return;
        }
        if (overview.project) {
          setRepoUrl(overview.project.repoUrl);
          setBranch(overview.project.branch || '');
        }
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : '项目读取失败，请重试。');
      }
      if (!disposed) setLoading(false);
    })();
    const timer = window.setInterval(fetchCapabilities, 15000);
    const onPopState = () => {
      const value = new URL(window.location.href).searchParams.get('run');
      if (value) void loadRun(value);
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      disposed = true;
      loadVersion.current += 1;
      window.clearInterval(timer);
      window.removeEventListener('popstate', onPopState);
    };
  }, [loadRun, zone]);

  useEffect(() => {
    if (zone !== 'local' || runId || selectedRunId.current) return;
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('run') || url.searchParams.has('new')) return;
    }
    if (localProject?.latestAuditRunId) {
      void loadRun(localProject.latestAuditRunId);
    }
  }, [zone, runId, localProject?.latestAuditRunId, loadRun]);

  useEffect(() => {
    if (runStatus && isTerminal(runStatus)) changed();
  }, [runId, runStatus]);

  useEffect(() => {
    if (!runId || !active) return;
    const id = runId;
    let disposed = false;
    const source = new EventSource(`/api/audit/runs/${encodeURIComponent(id)}/events`);
    source.onopen = () => {
      if (!disposed) setConnected(true);
    };
    source.addEventListener('snapshot', (event) => {
      if (disposed) return;
      try {
        const snapshot = JSON.parse((event as MessageEvent<string>).data) as AuditRun;
        if (snapshot.id !== id || !Array.isArray(snapshot.nodes)) return;
        updateSnapshot(snapshot);
        setConnected(true);
        if (isTerminal(snapshot.status)) source.close();
      } catch {
        setConnected(false);
      }
    });
    source.onerror = () => {
      if (!disposed) setConnected(false);
    };
    const timer = window.setInterval(() => {
      void request<AuditRun>(`/api/audit/runs/${encodeURIComponent(id)}`)
        .then((snapshot) => {
          if (!disposed) updateSnapshot(snapshot);
        })
        .catch(() => {
          if (!disposed) setConnected(false);
        });
    }, 10000);
    return () => {
      disposed = true;
      source.close();
      window.clearInterval(timer);
    };
  }, [runId, active, updateSnapshot]);

  async function startRun(
    endpoint: string,
    input?: { repoUrl: string; branch?: string } | { zone: 'local' },
    message = '体检任务已创建，将按真实执行进度更新。',
  ) {
    if (busy.current || active) return;
    const version = ++loadVersion.current;
    busy.current = true;
    setError('');
    setSubmitting(true);
    try {
      const snapshot = await request<AuditRun>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (version !== loadVersion.current) return;
      rememberRun(snapshot.id);
      setRun(snapshot);
      updateSnapshot(snapshot);
      setSelected('repository');
      setConnected(false);
      setLoading(false);
      setPanel('conversation');
      changed();
      onNotify(snapshot.status === 'completed' ? '体检已完成，可查看报告。' : message);
    } catch (cause) {
      if (version === loadVersion.current) setError(cause instanceof Error ? cause.message : '无法创建体检任务，请重试。');
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current || active) return;
    const address = repoUrl.trim();
    try {
      const url = new URL(address);
      if (
        url.protocol !== 'https:' ||
        !(url.hostname === 'github.com' || url.hostname === 'gitee.com') ||
        url.username || url.password || url.port || url.search || url.hash ||
        !/^\/[^/]+\/[^/]+\/?$/.test(url.pathname)
      ) throw new Error();
    } catch {
      setError(`请输入 GitHub 或 Gitee 仓库地址（如 ${repoUrlExamples}）。`);
      return;
    }
    return startRun('/api/audit/runs', { repoUrl: address, branch: branch || undefined });
  }

  function submitLocalWorkspaceAudit() {
    if (zone !== 'local' || !mountedLocalProject) return;
    return startRun('/api/audit/runs', { zone: 'local' });
  }

  async function cancel() {
    if (!run || !active || busy.current) return;
    busy.current = true;
    setSubmitting(true);
    setError('');
    try {
      updateSnapshot(
        await request<AuditRun>(`/api/audit/runs/${encodeURIComponent(run.id)}/cancel`, {
          method: 'POST',
        }),
      );
      onNotify('已请求取消体检。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法取消，请重试。');
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  }

  const selectedNode = run?.nodes.find((item) => item.id === selected);
  const currentNode = run?.nodes.find((item) => item.status === 'running');
  const finished =
    run?.nodes.filter((item) => ['succeeded', 'skipped', 'cancelled', 'failed'].includes(item.status))
      .length || 0;
  const report = run && isTerminal(run.status) ? run.report : undefined;

  const runSource = run && auditSnapshotSource(run, localProject?.latestAuditRunId);
  const newLocalTask = zone === 'local' && !run;
  const needsProject = zone === 'remote' && !run && !selectedRunId.current && (!project || project.sourceKind === 'sample' || (project.sourceKind === 'local' && !project.connectedRepoUrl));
  const projectEntry = newLocalTask || needsProject;
  useEffect(() => {
    if (!runId && !selectedRunId.current && project?.repoUrl) {
      setRepoUrl(project.repoUrl);
      setBranch(project.branch || '');
    }
  }, [project?.repoUrl, project?.branch, runId]);

  function newTask() {
    if (active || submitting) return;
    ++loadVersion.current;
    selectedRunId.current = null;
    setRun(null);
    setRepoUrl(project?.repoUrl || '');
    setBranch(project?.branch || '');
    setError('');
    setLoading(false);
    setPanel('conversation');
    setHistoryOpen(false);
    try {
      localStorage.removeItem(lastRunKey);
    } catch {
      /* Optional preference. */
    }
    const url = new URL(window.location.href);
    for (const key of ['run', 'tab', 'category', 'status', 'check']) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, '', url);
    window.setTimeout(() => document.getElementById(zone === 'local' ? 'as-local-action' : 'as-repo-url')?.focus(), 0);
  }

  const stages =
    run?.nodes ||
    nodeDefinitions.map((item) => ({ ...item, status: 'pending' as const, message: '等待发起任务' }));

  function selectPanel(next: 'conversation' | 'report' | 'journey') {
    setPanel(next);
    const url = new URL(window.location.href);
    if (next !== 'conversation') url.searchParams.set('tab', next);
    else url.searchParams.delete('tab');
    window.history.replaceState(window.history.state, '', url);
  }

  const offlineExample = (
    <button
      type="button"
      className="as-example"
      disabled={submitting}
      onClick={() => {
        const sampleUrl = 'https://github.com/repocare-samples/nextjs-taskhub';
        setRepoUrl(sampleUrl);
        void startRun('/api/audit/runs', { repoUrl: sampleUrl, branch: 'main' }, '已提交示例的源码快照，等待规则体检。');
      }}
    >
      体检内置示例（无需模型） <span>repocare-samples/nextjs-taskhub</span>
    </button>
  );

  const resTotal = report?.checks.length || 0;
  const resPass = report ? report.checks.filter((c) => c.status === 'pass').length : 0;
  const resAtt = report ? report.checks.filter((c) => c.status === 'needs_attention').length : 0;
  const resUnk = report ? report.checks.filter((c) => c.status === 'unknown').length : 0;
  const retryButton = run && (
    <button
      type="button"
      className="as-retry"
      disabled={submitting}
      onClick={() => {
        if (zone === 'local') {
          if (mountedLocalProject) void submitLocalWorkspaceAudit();
          else newTask();
        } else {
          void startRun(`/api/audit/runs/${encodeURIComponent(run.id)}/retry`);
        }
      }}
    >
      <RefreshCw size={14} aria-hidden="true" />
      {submitting ? '正在创建任务…' : zone === 'remote' ? '重新体检最新提交' : mountedLocalProject ? '扫描当前本地工作树' : '返回本地体检'}
    </button>
  );

  return (
    <div className={`mv-page aw-page as-studio${panel !== 'conversation' || projectEntry ? ' as-report-open' : ''}`}>
      {historyOpen && (
        <section className="as-history-panel" id="as-history" aria-label="历史体检任务">
          <div>
            <h2>最近任务</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭历史任务"
              onClick={() => setHistoryOpen(false)}
            >
              <X size={16} />
            </button>
          </div>
          {history.length ? (
            history.map((item) => (
              <button
                type="button"
                key={item.id}
                disabled={loading || submitting}
                aria-current={run?.id === item.id ? 'true' : undefined}
                onClick={() => void loadRun(item.id)}
              >
                <GitBranch size={15} />
                <span>
                  <strong>
                    {item.repository?.fullName || item.repoUrl.replace('https://github.com/', '')}
                  </strong>
                  <small>
                    {dateLabel(item.createdAt)} · {runLabels[item.status]}
                  </small>
                </span>
              </button>
            ))
          ) : (
            <p>暂无历史体检记录。</p>
          )}
        </section>
      )}

      <div className="as-workspace">
        <section className="as-main" aria-label="体检任务工作区">
          {/* 顶部切换栏（严格保留「任务对话」与「体检报告」exact 按钮契约） */}
          <div className="as-toolbar">
            {projectEntry ? <h1 className="as-project-title">项目体检</h1> : <nav aria-label="任务视图">
              {(
                [
                  { id: 'conversation', label: '任务对话', icon: MessageSquare },
                  { id: 'report', label: '体检报告', icon: FileText },
                  { id: 'journey', label: '贡献路径', icon: Route },
                ] as const
              ).map(({ id, label, icon: Icon }) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={panel === id}
                  onClick={() => selectPanel(id)}
                >
                  <Icon size={15} />
                  {label}
                  {id === 'report' && report && <span aria-hidden="true">{report.checks.length}</span>}
                </button>
              ))}
            </nav>}
            <AuditZoneSwitch zone={zone} source={runSource} />
            <div className="as-toolbar-actions">
              <button
                type="button"
                className="icon-button"
                aria-label="历史任务"
                title="历史任务"
                aria-expanded={historyOpen}
                aria-controls="as-history"
                onClick={() => setHistoryOpen((value) => !value)}
              >
                <History size={16} />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="新任务"
                title="新任务"
                disabled={active || submitting}
                onClick={newTask}
              >
                <Plus size={17} />
              </button>
            </div>
          </div>

          <div className="as-content" key={`${run?.id || 'new'}-${panel}`}>
            {loading ? (
              <div className="aw-loading" role="status">
                <LoaderCircle size={19} className="aw-spin" />
                正在同步体检任务…
              </div>
            ) : newLocalTask ? (
              <div className="as-project-entry">
                <section className="as-local-entry" aria-label="当前本地工作树">
                  {projectError ? (
                    <>
                      <p role="alert">{projectError}</p>
                      <button className="button button-secondary" type="button" onClick={refreshProject}>重新读取工作树</button>
                    </>
                  ) : !workbench ? (
                    <p role="status">正在读取本地工作树…</p>
                  ) : (
                    <>
                      <h2>{mountedLocalProject?.fullName || '尚未挂载本地工作树'}</h2>
                      {mountedLocalProject ? (
                        <>
                          <p><GitBranch size={14} aria-hidden="true" /> {mountedLocalProject.branch} · <code>{mountedLocalProject.rootPath}</code></p>
                          <button id="as-local-action" type="button" className="button button-primary" disabled={submitting} onClick={() => void submitLocalWorkspaceAudit()}>
                            {submitting ? '正在提交体检…' : '扫描当前本地工作树'}
                          </button>
                        </>
                      ) : (
                        <>
                          <p>{localProject ? '当前仅有 CLI 同步的快照。挂载目录后即可重新扫描。' : '挂载本机 Git 仓库目录后即可开始体检。'}</p>
                          <Link id="as-local-action" className="button button-primary" href="/local">前往本地开发挂载目录</Link>
                        </>
                      )}
                      {localProject?.latestAuditRunId && (
                        <button className="as-result-link" type="button" disabled={submitting} onClick={() => void loadRun(localProject.latestAuditRunId!)}>
                          查看上次本地体检
                        </button>
                      )}
                    </>
                  )}
                </section>
              </div>
            ) : needsProject ? (
              <div className="as-project-entry">
                <ProjectConnectionState
                  loaded={!!workbench}
                  error={projectError}
                  retry={refreshProject}
                  description="先连接仓库，再检查文档、协作模板和 CI 配置。"
                  footer={
                    workbench && !projectError ? (
                      <details className="pc-offline-details">
                        <summary>
                          <span className="pc-offline-summary-left">
                            <span>离线验证</span>
                            <small>免配置体验内置演练仓库</small>
                          </span>
                          <ChevronRight size={15} className="pc-offline-chevron" aria-hidden="true" />
                        </summary>
                        <div className="pc-offline-body">{offlineExample}</div>
                      </details>
                    ) : undefined
                  }
                />
              </div>
            ) : panel === 'journey' ? (
              report ? (
                <ContributorJourney key={report.runId} report={report} onNotify={onNotify} />
              ) : (
                <div className="as-placeholder">
                  <Route size={26} />
                  <h1>完成体检后解锁贡献路径</h1>
                  <p>自动绑定固定提交快照，逐项核验新人上手链路。</p>
                  <button type="button" onClick={() => selectPanel('conversation')}>
                    返回任务对话
                  </button>
                </div>
              )
            ) : panel === 'report' ? (
              report ? (
                <Report
                  key={report.runId}
                  report={report}
                  isMountedLocal={Boolean(mountedLocalProject)}
                  isPureLocalRepo={report.repository.url.includes('/local-workspace/')}
                  onNotify={onNotify}
                  onJourney={() => selectPanel('journey')}
                />
              ) : (
                <div className="as-placeholder">
                  <FileText size={26} />
                  <h1>等待生成健康度仪表盘</h1>
                  <p>{active ? '流水线正在采集并研判仓库快照…' : zone === 'local' ? '扫描当前本地工作树后即可查看报告。' : '输入 GitHub 或 Gitee 仓库地址，启动工程体检。'}</p>
                  <button type="button" onClick={() => selectPanel('conversation')}>
                    返回任务对话
                  </button>
                </div>
              )
            ) : !run ? (
              <div className="as-welcome">
                <div className="as-welcome-badge">
                  <Bot size={14} aria-hidden="true" />
                  <span>固定版本规则检查 · 配置模型后可分析公开仓库内容</span>
                </div>
                <h1>检查仓库的维护基础</h1>
                <div className="as-welcome-cards">
                  <div className="as-welcome-card">
                    <FileText size={18} />
                    <strong>文档完备度</strong>
                    <span>README · 启动命令 · 贡献指引</span>
                  </div>
                  <div className="as-welcome-card">
                    <GitBranch size={18} />
                    <strong>协作流水线</strong>
                    <span>Issue / PR 模板 · 行为准则</span>
                  </div>
                  <div className="as-welcome-card">
                    <ShieldCheck size={18} />
                    <strong>工程基线</strong>
                    <span>锁文件 · CI 工作流 · 许可证</span>
                  </div>
                </div>
                <div className="as-welcome-actions">
                  {offlineExample}

                  <button
                    type="button"
                    className="as-example"
                    onClick={() => {
                      setRepoUrl('https://github.com/octocat/Hello-World');
                      document.getElementById('as-repo-url')?.focus();
                    }}
                  >
                    填入公开仓库示例 <span>octocat/Hello-World</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="as-conversation">
                <header className="as-task-context">
                  <div className="as-message-meta">
                    <span className="as-live-pill">
                      <span className={`aw-state-dot ${active ? 'aw-state-online' : ''}`} />
                      {runLabels[run.status]}
                    </span>
                    <time>{dateLabel(run.createdAt)}</time>
                  </div>
                  <h1>
                    {runSource !== 'remote' ? (
                      <span>{run.repoUrl.replace('https://github.com/', '')} · 工作区快照</span>
                    ) : <a href={run.repoUrl} target="_blank" rel="noopener noreferrer">{run.repoUrl.replace('https://github.com/', '')}</a>}
                  </h1>
                  {run.repository && (
                    <div className="as-commit">
                      <GitBranch size={13} />
                      <span>{run.repository.branch}</span>
                      <code>{run.repository.sha.slice(0, 7)}</code>
                    </div>
                  )}
                </header>

                <article className="as-message as-agent-message">
                  <span className="as-avatar">
                    <Bot size={19} />
                  </span>
                  <div className="as-message-body">
                    <div className="as-message-meta">
                      RepoCare 流水线 <span>点击阶段节点可在右侧核验原始证据</span>
                    </div>

                    {/* 紧凑可视化执行阶段卡片组 */}
                    <div className="as-stage-grid">
                      {run.nodes
                        .filter((item) => item.status !== 'pending')
                        .map((item) => (
                          <button
                            type="button"
                            className={`as-stage-card aw-text-${item.status}`}
                            key={item.id}
                            onClick={() => setSelected(item.id)}
                            aria-pressed={selected === item.id}
                          >
                            <StatusIcon status={item.status} />
                            <span>
                              <span className="as-stage-title">
                                <strong>{item.label}</strong>
                                <span className="as-stage-label">{statusLabels[item.status]}</span>
                              </span>
                              <small>{item.message}</small>
                            </span>
                          </button>
                        ))}
                    </div>

                    {/* pi-Agent 只读快照核对时间轴（有事件时默认展开预览） */}
                    {run.agentEvents && run.agentEvents.length > 0 && (
                      <details className="as-tools" open>
                        <summary>
                          <Bot size={13} aria-hidden="true" />
                          <span>
                            pi-Agent 快照核对轨迹（
                            {run.agentEvents.filter((event) => event.kind === 'tool_start').length} 次工具调用）
                          </span>
                        </summary>
                        <AgentActivity run={run} />
                      </details>
                    )}

                    {active && (
                      <p className="as-live-status" role="status">
                        <LoaderCircle size={14} className="aw-spin" />
                        {currentNode?.message || '正在等待执行服务响应…'}
                      </p>
                    )}
                    {run.error && (
                      <p className="as-error" role="alert">
                        {run.error}
                      </p>
                    )}
                    {run.status === 'cancelled' && <p className="aw-muted">任务已取消，可随时重新发起。</p>}
                    {!active && !report && retryButton}
                  </div>
                </article>

                {report && (
                  <section className="as-result" aria-labelledby="as-result-title">
                    <div className="as-result-top">
                      <div>
                        <span className="aw-foot-chip is-accent">
                          <Check size={12} aria-hidden="true" />
                          快照核验就绪
                        </span>
                        <h2 id="as-result-title">
                          {report.agentStatus === 'failed'
                            ? '规则报告已生成（AI 研判未完成）'
                            : report.agentStatus === 'disabled'
                              ? '静态规则报告已生成'
                              : '仓库健康度报告已生成'}
                        </h2>
                      </div>
                      <div className="as-result-kpis">
                        <span className="is-pass">通过 {resPass}</span>
                        <span className="is-attention">待完善 {resAtt}</span>
                        <span className="is-unknown">未知 {resUnk}</span>
                      </div>
                    </div>

                    {resTotal > 0 && (
                      <div className="as-result-bar" aria-hidden="true">
                        {resPass > 0 && (
                          <i className="is-pass" style={{ width: `${(resPass / resTotal) * 100}%` }} />
                        )}
                        {resAtt > 0 && (
                          <i className="is-attention" style={{ width: `${(resAtt / resTotal) * 100}%` }} />
                        )}
                        {resUnk > 0 && (
                          <i className="is-unknown" style={{ width: `${(resUnk / resTotal) * 100}%` }} />
                        )}
                      </div>
                    )}

                    <div className="as-result-actions">
                      <button
                        type="button"
                        className="button button-primary"
                        onClick={() => selectPanel('report')}
                      >
                        <FileText size={16} aria-hidden="true" />
                        打开完整报告
                      </button>
                      <button
                        type="button"
                        className="as-result-link"
                        onClick={() => selectPanel('journey')}
                      >
                        <Route size={15} />
                        验证贡献路径
                      </button>
                      <Link className="as-result-link" href="/overview">
                        查看项目概览
                      </Link>
                      <Link className="as-result-link" href={`/improvements?generate=${report.runId}`}>
                        生成改进草稿
                      </Link>
                    </div>

                    <footer className="as-result-footer">
                      {retryButton}
                    </footer>
                    {error && (
                      <p className="as-error" role="alert">
                        {error}
                      </p>
                    )}
                  </section>
                )}
              </div>
            )}
          </div>

          {/* 底部任务输入框（仅在 conversation 且无报告时挂载，严格遵循 .as-composer 数量断言） */}
          {(panel === 'conversation' || projectEntry) && !report && (active || (zone === 'remote' && !needsProject) || error) && (
            <div className="as-composer-area">
              {error && (
                <div className="aw-notice aw-notice-error" role="alert">
                  <Info size={15} />
                  <p>{error}</p>
                  {!run && selectedRunId.current && (
                    <button type="button" onClick={() => void loadRun(selectedRunId.current!)}>
                      重新读取
                    </button>
                  )}
                </div>
              )}
              {active ? (
                <AuditProgress
                  repository={
                    run?.repository?.fullName || run?.repoUrl.replace(/^https:\/\/(?:github|gitee)\.com\//, '') || ''
                  }
                  branch={run?.repository?.branch || run?.branch || '默认分支'}
                  stopping={!!run?.cancelRequested}
                  disabled={submitting}
                  onCancel={() => void cancel()}
                />
              ) : zone === 'remote' && !needsProject ? (
                <>
                  <form className="as-composer" onSubmit={(event) => void submit(event)}>
                    <label htmlFor="as-repo-url">GitHub 或 Gitee 仓库地址</label>
                    <div className="as-input-row">
                      <input
                        id="as-repo-url"
                        type="url"
                        value={repoUrl}
                        onChange={(event) => setRepoUrl(event.target.value)}
                        placeholder={repoUrlExamples}
                        required
                        disabled={submitting || loading}
                        autoComplete="off"
                        spellCheck={false}
                        aria-describedby="as-input-help"
                      />
                      <button
                        type="submit"
                        className="as-send"
                        aria-label="发送仓库并开始体检"
                        title="发送仓库并开始体检"
                        disabled={submitting || loading || !repoUrl.trim()}
                      >
                        {submitting ? (
                          <LoaderCircle size={18} className="aw-spin" />
                        ) : (
                          <ArrowUp size={20} />
                        )}
                      </button>
                    </div>
                    <div className="as-composer-meta">
                      <label>
                        分支
                        <input
                          aria-label="体检分支"
                          value={branch}
                          onChange={(event) => setBranch(event.target.value)}
                          placeholder="默认分支"
                          disabled={submitting}
                          style={{
                            maxWidth: 130,
                            border: 0,
                            background: 'transparent',
                            color: 'inherit',
                          }}
                        />
                      </label>
                      <span>
                        <Bot size={13} />
                        {capabilities?.model?.modelId || '静态规则基线'}
                      </span>
                      <a href="/settings">配置模型</a>
                    </div>
                  </form>
                  <p id="as-input-help" className="as-input-help">
                    只读拉取公开仓库快照 · 私有库请前往 <Link href="/settings">工作区设置</Link> 授权
                  </p>
                </>
              ) : null}
            </div>
          )}
        </section>

        {/* 右侧执行轨迹与快照核验面板（非 conversation 面板自动施加 inert，避免隐藏控件焦点残留） */}
        <div
          className="as-inspector-shell"
          inert={panel !== 'conversation' || projectEntry}
          aria-hidden={panel !== 'conversation' || projectEntry}
        >
          <div className="as-inspector-clip">
            <aside className="as-inspector" aria-label="执行轨迹与证据">
              <header>
                <h2>
                  <ListTree size={16} />
                  流水线轨迹
                </h2>
                <span className="as-step-counter">{finished} / 5</span>
              </header>

              <div className="as-service" role="status">
                <span
                  className={`aw-state-dot ${
                    capabilities?.workerOnline && !capabilityError ? 'aw-state-online' : ''
                  }`}
                />
                {capabilityError
                  ? '状态未知'
                  : capabilities?.workerOnline
                    ? 'Worker 在线'
                    : '等待 Worker'}
                {active && <small>{connected ? 'SSE 实时流' : '重连中'}</small>}
              </div>

              <ol className="as-timeline">
                {stages.map((item, index) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      disabled={!run}
                      aria-pressed={!!run && selected === item.id}
                      onClick={() => setSelected(item.id)}
                    >
                      <span className={`as-step-icon aw-text-${item.status}`}>
                        <StatusIcon status={item.status} />
                      </span>
                      <span>
                        <strong>{item.label}</strong>
                        <small>{!run ? `阶段 0${index + 1}` : statusLabels[item.status]}</small>
                      </span>
                    </button>
                  </li>
                ))}
              </ol>

              <section className="as-context">
                <h3>快照上下文</h3>
                <dl>
                  <dt>仓库</dt>
                  <dd>
                    {run?.repository?.fullName ||
                      run?.repoUrl.replace('https://github.com/', '') ||
                      '待指定'}
                  </dd>
                  <dt>引擎</dt>
                  <dd>
                    {run
                      ? run.model?.modelId || '静态规则'
                      : capabilities?.model?.modelId || '静态规则'}
                  </dd>
                  {run?.repository && (
                    <>
                      <dt>提交</dt>
                      <dd>
                        <code>{run.repository.sha.slice(0, 7)}</code>
                      </dd>
                    </>
                  )}
                </dl>
                {capabilities?.modelError && <p className="as-warning">{capabilities.modelError}</p>}
                <a href="/settings">管理模型连接 →</a>
              </section>

              {selectedNode && (
                <section className="as-evidence">
                  <h3>
                    {selectedNode.label}
                    <span className={`aw-text-${selectedNode.status}`}>
                      {statusLabels[selectedNode.status]}
                    </span>
                  </h3>
                  <p>{selectedNode.message}</p>
                  {selectedNode.startedAt && (
                    <time>
                      {dateLabel(selectedNode.startedAt)}
                      {selectedNode.finishedAt &&
                        ` · ${Math.max(
                          0,
                          (Date.parse(selectedNode.finishedAt) -
                            Date.parse(selectedNode.startedAt)) /
                            1000,
                        ).toFixed(1)}s`}
                    </time>
                  )}
                  {selected === 'agent' && <AgentActivity run={run!} />}
                  <h4>快照文件依据</h4>
                  <EvidenceList evidence={selectedNode.evidence || []} />
                </section>
              )}

              {!run && (
                <div className="as-boundary">
                  <ShieldCheck size={16} />
                  <p>纯只读快照校验 · 零代码改动 · 零脚本执行</p>
                </div>
              )}
            </aside>
          </div>
        </div>
      </div>
    </div>
  );
}
