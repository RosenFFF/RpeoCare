'use client';

import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Download,
  FileText,
  GitBranch,
  GitPullRequest,
  KeyRound,
  MessageSquare,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import type { AuditReport } from '@/contracts/audit';
import type { Draft, Workbench } from '@/contracts/workbench';
import { draftDiff } from '@/shared/lib/draft-diff';
import { inspectDraft, type DraftQualityContext } from '@/shared/lib/draft-quality';
import { MaintenanceSupport, SourceEvidence } from '../workbench/maintenance-support';
import { ProjectConnectionState } from '@/features/workbench/project-connection';
import { api, changed, useWorkbench } from '../workbench/client';
import './draft-workspace.css';

type Buffer = { content: string; revision: number };
type Mode = 'edit' | 'preview' | 'diff';
type StepState = 'done' | 'active' | 'warn' | 'pending' | 'muted';

const supportedChecks = [
  'readme',
  'contributing',
  'issue-template',
  'pr-template',
  'agent-readme-clarity',
  'agent-contributing-clarity',
  'agent-command-consistency',
];
const kindLabels = { file: '文档与补丁', issue: 'Issue 回复', review: 'PR 评论' };
function draftTypeLabel(draft: Draft) {
  switch (draft.source?.type) {
    case 'maintenance-patch': return '代码补丁';
    case 'cli-sync': return 'CLI 同步草稿';
    case 'local-bridge': return '本地桥接改动';
    default: return draft.kind === 'file' ? '文档改进' : kindLabels[draft.kind];
  }
}

function deliveryTarget(repoUrl: string | undefined, workbench: Workbench | null | undefined) {
  if (repoUrl?.toLowerCase().includes('gitee.com')) {
    return { platform: 'Gitee', canWrite: Boolean(workbench?.gitee?.canWrite) } as const;
  }
  return { platform: 'GitHub', canWrite: Boolean(workbench?.github?.canWrite) } as const;
}
const statusLabels = {
  draft: '待审阅',
  publishing: '发布中',
  published: '已交付',
  uncertain: '待核对',
};
const publishLabels = {
  file: '创建草稿 PR',
  issue: '发布 Issue 回复',
  review: '发布 PR 评论',
};
const pathLabel = (draft: Draft) =>
  draft.path || `${draft.kind === 'issue' ? 'Issue' : 'PR'} #${draft.number}`;
const cacheKey = (id: string) => `repocare.draft-buffer.${id}`;

/**
 * 推导单份草稿的四步可视化交付进度状态：
 * 草稿生成 ➔ 人工审阅 ➔ 授权校验 ➔ 远端发布
 */
function buildDeliverySteps(
  draft: Draft,
  opts: { unsaved: boolean; blockers: boolean } & ReturnType<typeof deliveryTarget>,
): Array<{ key: string; label: string; state: StepState }> {
  const reviewState: StepState = draft.archived
    ? 'muted'
    : opts.blockers
      ? 'warn'
      : opts.unsaved
        ? 'active'
        : 'done';

  const authState: StepState =
    draft.status === 'published' || opts.canWrite ? 'done' : 'pending';

  const publishState: StepState =
    draft.status === 'published'
      ? 'done'
      : draft.status === 'publishing'
        ? 'active'
        : draft.status === 'uncertain'
          ? 'warn'
          : 'pending';

  return [
    { key: 'gen', label: '草稿生成', state: 'done' },
    { key: 'review', label: '人工审阅', state: reviewState },
    { key: 'auth', label: '授权校验', state: authState },
    { key: 'publish', label: `${opts.platform} 发布`, state: publishState },
  ];
}

/**
 * 计算 GitHub 风格 5 格绿红增删比例能量格分布。
 */
function buildDiffCells(
  additions: number | null,
  deletions: number | null,
): Array<'add' | 'del' | 'neutral'> {
  const add = Math.max(0, additions || 0);
  const del = Math.max(0, deletions || 0);
  const total = add + del;
  if (total === 0) return ['neutral', 'neutral', 'neutral', 'neutral', 'neutral'];

  let addBlocks = Math.round((add / total) * 5);
  if (add > 0 && addBlocks === 0) addBlocks = 1;
  if (del > 0 && addBlocks === 5) addBlocks = 4;

  let delBlocks = Math.round((del / total) * 5);
  if (del > 0 && delBlocks === 0) delBlocks = 1;
  if (addBlocks + delBlocks > 5) {
    delBlocks = 5 - addBlocks;
  }

  const cells: Array<'add' | 'del' | 'neutral'> = [];
  for (let i = 0; i < addBlocks; i += 1) cells.push('add');
  for (let i = 0; i < delBlocks; i += 1) cells.push('del');
  while (cells.length < 5) cells.push('neutral');
  return cells;
}

/**
 * GitHub 风格 +N / -M 双色增删比例能量条组件。
 */
function DiffEnergyBar({
  additions,
  deletions,
  limited,
  compact = false,
}: {
  additions: number | null;
  deletions: number | null;
  limited?: boolean;
  compact?: boolean;
}) {
  if (limited || additions === null || deletions === null) {
    return <span className="draft-diff-pill is-muted">大文件对比</span>;
  }
  const cells = buildDiffCells(additions, deletions);

  return (
    <span
      className={`draft-diff-meter${compact ? ' is-compact' : ''}`}
      aria-label={`新增 ${additions} 行，删除 ${deletions} 行`}
    >
      <span className="draft-diff-add">+{additions}</span>
      <span className="draft-diff-del">-{deletions}</span>
      <span className="draft-diff-cells" aria-hidden="true">
        {cells.map((cell, idx) => (
          <i key={idx} className={`is-${cell}`} />
        ))}
      </span>
    </span>
  );
}

/**
 * 详情页顶部四步可视化交付进度微胶囊轨。
 */
function DeliveryPipelineTrack({ steps }: { steps: ReturnType<typeof buildDeliverySteps> }) {
  return (
    <div className="draft-pipeline" aria-label="草稿四步交付进度">
      {steps.map((step, index) => (
        <div key={step.key} className="draft-pipe-unit">
          <span className={`draft-pipe-pill is-${step.state}`}>
            <span className="draft-pipe-dot" aria-hidden="true">
              {step.state === 'done' ? <Check size={10} /> : index + 1}
            </span>
            <span>{step.label}</span>
          </span>
          {index < steps.length - 1 && (
            <ChevronRight size={13} className="draft-pipe-arrow" aria-hidden="true" />
          )}
        </div>
      ))}
    </div>
  );
}

export function DraftWorkspace() {
  const { data: workbench, error: workbenchError, refresh } = useWorkbench();
  const [drafts, setDrafts] = useState<Draft[]>([]),
    [report, setReport] = useState<AuditReport | null>(null);
  const [previousGeneration, setPreviousGeneration] = useState<Draft | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null),
    [buffers, setBuffers] = useState<Record<string, Buffer>>({});
  const [compareRevision, setCompareRevision] = useState('original'),
    [showUnchanged, setShowUnchanged] = useState(false);
  const [mode, setMode] = useState<Mode>('diff'),
    [category, setCategory] = useState('all'),
    [status, setStatus] = useState('active'),
    [query, setQuery] = useState('');
  const [generationOpen, setGenerationOpen] = useState(false);
  const [search, setSearch] = useState(''),
    [showOlder, setShowOlder] = useState(false),
    [loadError, setLoadError] = useState('');
  const [page, setPage] = useState({
    ids: [] as string[],
    total: 0,
    projectTotal: 0,
    offset: 0,
    hasNext: false,
    siblingCounts: {} as Record<string, number>,
  });
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [offset, setOffset] = useState(0),
    [revision, setRevision] = useState(0),
    [versions, setVersions] = useState<Draft[]>([]),
    [context, setContext] = useState<DraftQualityContext>();
  const [batchQuality, setBatchQuality] = useState<Record<string, ReturnType<typeof inspectDraft>>>(
    {},
  );
  const [batch, setBatch] = useState<string[]>([]),
    [confirmation, setConfirmation] = useState<Draft[] | null>(null),
    [qualityAcknowledged, setQualityAcknowledged] = useState(false);
  const listRef = useRef<HTMLDivElement>(null),
    lastFocus = useRef<HTMLElement | null>(null),
    titleRef = useRef<HTMLHeadingElement>(null);

  const project = workbench?.remoteProject ?? workbench?.project;
  const selected = drafts.find((draft) => draft.id === selectedId && draft.repoUrl === project?.repoUrl);
  const selectedRevision = selected?.revision;
  const previousDraftId = selected?.previousDraftId;
  const target = deliveryTarget(selected?.repoUrl || project?.repoUrl, workbench);
  const { platform, canWrite } = target;
  const buffer = selected ? buffers[selected.id] : undefined;
  const content = selected ? (buffer?.content ?? selected.content) : '';
  const unsaved = Boolean(selected && content !== selected.content);
  const hasUnsaved = Object.entries(buffers).some(
    ([id, value]) => !drafts.some((draft) => draft.id === id && draft.content === value.content),
  );
  const comparison =
    compareRevision === 'original'
      ? selected?.before || ''
      : compareRevision === 'previous'
        ? previousGeneration?.content || ''
        : (versions.find((row) => String(row.revision) === compareRevision)?.content ??
          selected?.before ??
          '');
  const deferredContent = useDeferredValue(content);
  const diff = useMemo(
    () => (selected && (mode === 'diff' || selected.kind === 'file') ? draftDiff(comparison, deferredContent) : { rows: [], additions: 0, deletions: 0, limited: false }),
    [selected, mode, comparison, deferredContent],
  );
  const shownDiff = useMemo(() => {
    if (mode !== 'diff') return [];
    if (showUnchanged) return diff.rows;
    const keep = new Uint8Array(diff.rows.length);
    for (let i = 0; i < diff.rows.length; i += 1) {
      if (diff.rows[i].type !== 'same') {
        const start = Math.max(0, i - 3);
        const end = Math.min(diff.rows.length - 1, i + 3);
        for (let j = start; j <= end; j += 1) keep[j] = 1;
      }
    }
    return diff.rows.filter((_, index) => keep[index] === 1);
  }, [diff.rows, mode, showUnchanged]);
  const batchBlocked = confirmation?.some((draft) =>
    batchQuality[draft.id]?.some((item) => item.level === 'blocker'),
  );
  const quality = useMemo(
    () => inspectDraft(deferredContent, selected?.before || '', selected?.path, context),
    [deferredContent, selected?.before, selected?.path, context],
  );
  const blockers = quality.some((item) => item.level === 'blocker');
  const filtered = useMemo(() => drafts.filter((draft) => page.ids.includes(draft.id)), [drafts, page.ids]);

  // 仅在列表态可见时为文件草稿预计算轻量 Diff 能量条数据，避免详情页编辑敲键时重复扫描 40 份文件
  const rowDiffStats = useMemo(() => {
    if (selected) return {};
    const map: Record<string, { additions: number | null; deletions: number | null; limited: boolean }> = {};
    for (const row of filtered.slice(0, 40)) {
      if (row.kind === 'file') {
        const afterText = buffers[row.id]?.content ?? row.content;
        if ((row.before?.length || 0) <= 120000 && afterText.length <= 120000) {
          const d = draftDiff(row.before || '', afterText);
          map[row.id] = { additions: d.additions, deletions: d.deletions, limited: d.limited };
        } else {
          map[row.id] = { additions: null, deletions: null, limited: true };
        }
      }
    }
    return map;
  }, [selected, filtered, buffers]);

  const available =
    report?.checks.filter(
      (check) => check.status !== 'pass' && supportedChecks.includes(check.id),
    ) || [];
  const returnTo = selected ? `/improvements?draft=${encodeURIComponent(selected.id)}` : '/improvements';
  const authorizationLink = platform === 'Gitee'
    ? <Link href={`/settings?section=gitee&returnTo=${encodeURIComponent(returnTo)}`}>设置 Gitee 授权并返回</Link>
    : <Link href={`/settings?section=github&returnTo=${encodeURIComponent(returnTo)}`}>设置 GitHub 授权并返回</Link>;

  const deliveryReasons = selected
    ? [
        selected.archived ? '已归档：请先取消归档。' : '',
        selected.status === 'uncertain'
          ? `发布结果待核对，请先读取 ${platform} 最新状态，避免重复提交。`
          : selected.status === 'published'
            ? '已交付：请在下方查看远端状态与后续验证。'
            : selected.status === 'publishing'
              ? '正在发布：请等待结果。'
              : '',
        unsaved ? '有未保存修改：请先保存当前内容。' : '',
        blockers ? '内容检查存在阻断：请按下方检查项修改。' : '',
        !canWrite ? `尚未授予 ${platform} 写入权限，仍可编辑和下载。` : '',
      ].filter(Boolean)
    : [];

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(query.trim());
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    setOffset(0);
    setSelectedId(null);
    setConfirmation(null);
    setBatch([]);
  }, [project?.repoUrl]);

  useEffect(() => {
    if (!project?.repoUrl) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    const params = new URLSearchParams({
      offset: String(offset),
      category,
      status,
      q: search,
      grouped: showOlder ? '0' : '1',
    });
    void fetch(`/api/workbench/drafts?${params}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        const value = await response.json();
        if (!response.ok) throw new Error(value.error || '无法读取草稿。');
        if (controller.signal.aborted) return;
        setDrafts(value.drafts);
        setReport(value.report);
        setPage({
          ids: value.drafts.map((draft: Draft) => draft.id),
          total: value.total,
          projectTotal: value.projectTotal,
          offset: value.offset,
          hasNext: value.hasNext,
          siblingCounts: value.siblingCounts || {},
        });
        setBatch((rows) =>
          rows.filter((id) =>
            value.drafts.some(
              (draft: Draft) => draft.id === id && !draft.archived && draft.status === 'draft',
            ),
          ),
        );
        setBuffers((current) => {
          const next = { ...current };
          for (const draft of value.drafts as Draft[]) {
            if (!next[draft.id]) {
              try {
                const saved = JSON.parse(sessionStorage.getItem(cacheKey(draft.id)) || 'null');
                if (
                  saved &&
                  typeof saved.content === 'string' &&
                  saved.content.length <= 120000 &&
                  Number.isInteger(saved.revision) &&
                  saved.revision > 0
                ) {
                  next[draft.id] = saved;
                }
              } catch {
                /* Optional cache. */
              }
            }
          }
          return next;
        });
        const id = new URL(window.location.href).searchParams.get('draft');
        if (id && !value.drafts.some((draft: Draft) => draft.id === id)) {
          await api<{ draft: Draft }>(`/api/workbench/drafts?id=${encodeURIComponent(id)}`)
            .then((result) => {
              if (!controller.signal.aborted) {
                setDrafts((rows) => [
                  ...rows.filter((row) => row.id !== result.draft.id),
                  result.draft,
                ]);
                try {
                  const saved = JSON.parse(
                    sessionStorage.getItem(cacheKey(result.draft.id)) || 'null',
                  );
                  if (
                    saved &&
                    typeof saved.content === 'string' &&
                    saved.content.length <= 30000 &&
                    Number.isInteger(saved.revision) &&
                    saved.revision > 0
                  ) {
                    setBuffers((rows) => ({
                      ...rows,
                      [result.draft.id]: rows[result.draft.id] || saved,
                    }));
                  }
                } catch {
                  /* Optional cache. */
                }
              }
            })
            .catch(() => {
              if (!controller.signal.aborted) setNotice('链接中的草稿不属于当前项目或已不可用。');
            });
        }
        if (controller.signal.aborted) return;
        setLoading(false);
        if (id) setSelectedId(id);
        if (new URL(window.location.href).searchParams.has('generate')) {
          setGenerationOpen(true);
          setTimeout(
            () => document.getElementById('draft-generation-title')?.scrollIntoView({ block: 'start' }),
            30,
          );
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setLoadError(cause instanceof Error ? cause.message : '读取失败。');
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [offset, revision, project?.repoUrl, category, status, search, showOlder]);

  useEffect(() => {
    let lastFocusAt = 0;
    const update = () => setRevision((value) => value + 1);
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFocusAt < 1500) return;
      lastFocusAt = now;
      setRevision((value) => value + 1);
    };
    const pop = () => {
      setSelectedId(new URL(window.location.href).searchParams.get('draft'));
      setConfirmation(null);
    };
    window.addEventListener('repocare-project-change', update);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    window.addEventListener('popstate', pop);
    return () => {
      window.removeEventListener('repocare-project-change', update);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.removeEventListener('popstate', pop);
    };
  }, []);

  useEffect(() => {
    setContext(undefined);
    setVersions([]);
    setPreviousGeneration(null);
    setQualityAcknowledged(false);
    setCompareRevision('original');
    if (!selectedId || selectedRevision === undefined) return;
    let disposed = false;
    void api<{ versions: Draft[]; qualityContext?: DraftQualityContext }>(
      `/api/workbench/drafts?id=${encodeURIComponent(selectedId)}`,
    )
      .then((result) => {
        if (!disposed) {
          setContext(result.qualityContext);
          setVersions(result.versions);
        }
      })
      .catch(() => {
        if (!disposed) setNotice('历史版本或快照依据读取失败，校验结果按未验证处理。');
      });
    if (previousDraftId) {
      void api<{ draft: Draft }>(
        `/api/workbench/drafts?id=${encodeURIComponent(previousDraftId)}`,
      )
        .then((result) => {
          if (!disposed) setPreviousGeneration(result.draft);
        })
        .catch(() => {
          /* Older generation may no longer be readable. */
        });
    }
    return () => {
      disposed = true;
    };
  }, [selectedId, selectedRevision, previousDraftId]);

  useEffect(() => {
    if (!hasUnsaved) return;
    const leave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    const navigate = (event: MouseEvent) => {
      const target = (event.target as HTMLElement).closest(
        'a[href],button[aria-label^="切换项目："]',
      );
      if (!target || (target.closest('.draft-center') && !(target instanceof HTMLAnchorElement))) {
        return;
      }
      if (!window.confirm('有未保存修改。内容已尽可能保留在当前标签页，仍要离开或切换项目吗？')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', leave);
    document.addEventListener('click', navigate, true);
    return () => {
      window.removeEventListener('beforeunload', leave);
      document.removeEventListener('click', navigate, true);
    };
  }, [hasUnsaved]);

  function edit(value: string) {
    if (!selected) return;
    const next = { content: value, revision: buffer?.revision || selected.revision };
    setBuffers((rows) => ({ ...rows, [selected.id]: next }));
    setQualityAcknowledged(false);
    setConfirmation(null);
    try {
      sessionStorage.setItem(cacheKey(selected.id), JSON.stringify(next));
    } catch {
      setNotice('浏览器无法暂存；离开前请保存或下载。');
    }
  }

  function clearBuffer(id: string) {
    setBuffers((rows) => {
      const next = { ...rows };
      delete next[id];
      return next;
    });
    try {
      sessionStorage.removeItem(cacheKey(id));
    } catch {
      /* Optional cache. */
    }
  }

  function open(draft: Draft, push = true) {
    lastFocus.current = document.activeElement as HTMLElement;
    setSelectedId(draft.id);
    setMode('diff');
    setCompareRevision('original');
    setShowUnchanged(false);
    setConfirmation(null);
    setNotice('');
    const url = new URL(window.location.href);
    url.searchParams.set('draft', draft.id);
    url.searchParams.delete('generate');
    window.history[push ? 'pushState' : 'replaceState']({}, '', url);
    setTimeout(() => titleRef.current?.focus(), 30);
  }

  function back() {
    setSelectedId(null);
    setConfirmation(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('draft');
    window.history.pushState({}, '', url);
    setTimeout(
      () => (lastFocus.current?.isConnected ? lastFocus.current.focus() : listRef.current?.focus()),
      30,
    );
  }

  async function operate(body: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setConfirmation(null);
    try {
      const result = await api<{ draft: Draft; drafts?: Draft[] }>('/api/workbench/drafts', body);
      if (['edit', 'restore'].includes(String(body.action))) clearBuffer(result.draft.id);
      setDrafts((rows) => {
        const replacements = result.drafts || [result.draft];
        return [
          ...replacements,
          ...rows.filter((row) => !replacements.some((draft) => draft.id === row.id)),
        ];
      });
      setBatch([]);
      changed();
      setNotice('操作已保存。');
      if (['file', 'item'].includes(String(body.action))) open(result.draft);
      if (body.action === 'publish-batch') open(result.draft);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败，编辑内容已保留。');
      setRevision((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }

  function previewHref(href?: string) {
    if (!href || !selected) return undefined;
    if (/^(https?:|mailto:)/i.test(href)) return href;
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) return undefined;
    const prefix = `${selected.repoUrl}/blob/${encodeURIComponent(selected.branch || 'HEAD')}/`;
    if (href.startsWith('/')) return prefix + href.replace(/^\/+/, '');
    if (href.startsWith('#')) return prefix + (selected.path || 'README.md') + href;
    return new URL(href, prefix + (selected.path || 'README.md')).href;
  }

  function download() {
    if (!selected) return;
    const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = selected.path?.split('/').pop() || `${selected.kind}-${selected.number}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 500);
  }

  async function requestPublish(rows: Draft[]) {
    if (busy) return;
    if (rows.some((draft) => buffers[draft.id] && buffers[draft.id].content !== draft.content)) {
      setError('请先保存批次所有文件的编辑内容。');
      return;
    }
    if (
      rows.length > 1 &&
      (rows.some(
        (draft) =>
          draft.kind !== 'file' ||
          draft.baseSha !== rows[0].baseSha ||
          draft.branch !== rows[0].branch,
      ) ||
        new Set(rows.map((draft) => draft.path)).size !== rows.length)
    ) {
      setError('请选择同分支、同基准的不同文件，不要同时选择同一文件的多个版本。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const checks: typeof batchQuality = {};
      for (const draft of rows) {
        const result = await api<{ draft: Draft; qualityContext?: DraftQualityContext }>(
          `/api/workbench/drafts?id=${encodeURIComponent(draft.id)}`,
        );
        if (result.draft.revision !== draft.revision) {
          throw new Error('草稿版本已变化，请重新读取并审阅。');
        }
        checks[draft.id] = inspectDraft(
          draft.content,
          draft.before,
          draft.path,
          result.qualityContext,
        );
      }
      setBatchQuality(checks);
      setConfirmation(rows);
      setQualityAcknowledged(false);
      setTimeout(() => document.getElementById('draft-confirmation-title')?.focus(), 30);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法校验待发布内容。');
    } finally {
      setBusy(false);
    }
  }

  const generation = (
    <section className="draft-generation" aria-labelledby="draft-generation-title">
      <div className="draft-gen-head">
        <div>
          <h2 id="draft-generation-title">从体检快照生成文档草稿</h2>
          <p>绑定当前分支最新体检依据生成，默认仅保存草稿不自动推送。</p>
        </div>
        {report && (
          <span className="draft-badge">
            <GitBranch size={12} aria-hidden="true" />
            {report.repository.branch} · {report.repository.sha.slice(0, 7)}{' '}
            <Link href={`/audit?run=${report.runId}`}>依据</Link>
          </span>
        )}
      </div>
      {!report ? (
        <p>
          当前分支尚无成功体检报告。<Link href="/audit?new=1">开始项目体检</Link>
        </p>
      ) : available.length ? (
        available.map((check) => {
          const existing = drafts.filter(
            (draft) =>
              draft.source?.type === 'audit-check' &&
              draft.source.checkId === check.id &&
              !draft.archived,
          );
          return (
            <div className="draft-generation-row" key={check.id}>
              <div>
                <strong>{check.title}</strong>
                <p>{check.summary}</p>
                {existing.length > 0 && <small>已有 {existing.length} 份同源草稿</small>}
              </div>
              <button
                type="button"
                className="button button-secondary"
                disabled={busy}
                onClick={() => void operate({ action: 'file', runId: report.runId, checkId: check.id })}
              >
                {busy ? '处理中…' : existing.length ? '生成新版本' : '生成草稿'}
              </button>
            </div>
          );
        })
      ) : (
        <p>当前报告无可自动生成的文档待完善项。</p>
      )}
    </section>
  );

  if (!project) return <div className="draft-center"><header className="draft-heading"><h1>草稿与交付</h1></header><ProjectConnectionState loaded={!!workbench} error={workbenchError} retry={refresh} description="先连接仓库，再整理和审阅这个项目的改进草稿。" /></div>;

  return (
    <div className="draft-center">
      {/* 精炼头部：状态胶囊取代冗余副文案 */}
      <header className="draft-heading">
        <div>
          <h1>草稿与交付</h1>
          <div className="draft-heading-pills">
            <span className="draft-badge is-accent">
              草稿生成 ➔ 审阅 ➔ 授权 ➔ 交付
            </span>
            <span className={`draft-badge ${canWrite ? 'is-ok' : ''}`}>
              <KeyRound size={11} aria-hidden="true" />
              {canWrite ? `${platform} 写入已就绪` : '只读审阅态（发布需授权）'}
            </span>
          </div>
        </div>
        <div className="draft-heading-pills">
          <span className="draft-count-pill">
            {loading
              ? '同步中…'
              : loadError
                ? '读取异常'
                : `共 ${page.projectTotal} 份草稿`}
          </span>
          <button
            type="button"
            className="button button-secondary"
            disabled={loading || busy}
            aria-label="刷新草稿列表"
            onClick={() => setRevision((value) => value + 1)}
          >
            <RefreshCw size={13} aria-hidden="true" />
            刷新
          </button>
        </div>
      </header>

      {loading && <p className="draft-loading-bar" role="status">正在同步当前项目草稿…</p>}
      {loadError && (
        <div className="draft-message error" role="alert">
          <span>{loadError}</span>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => setRevision((value) => value + 1)}
          >
            重试读取
          </button>
        </div>
      )}
      {error && (
        <div className="draft-message error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => {
              setError('');
              setRevision((value) => value + 1);
            }}
          >
            重新读取
          </button>
        </div>
      )}
      {notice && (
        <p className="draft-message" role="status">
          {notice}
        </p>
      )}

      {!selected && loadError ? null : selected ? (
        <>
          <div className="draft-editor-navigation">
            <button type="button" className="button button-secondary" disabled={busy} onClick={back}>
              <ArrowLeft size={15} aria-hidden="true" />
              返回草稿列表
            </button>
            <label>
              切换草稿
              <select
                value={selected.id}
                disabled={busy}
                onChange={(event) => {
                  const row = drafts.find((draft) => draft.id === event.target.value);
                  if (row) open(row);
                }}
              >
                {drafts.map((draft) => (
                  <option key={draft.id} value={draft.id}>
                    {pathLabel(draft)} · {statusLabels[draft.status]} · {draft.id.slice(0, 6)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <section className="draft-review">
            <header className="draft-editor-header">
              <div className="draft-editor-title-wrap">
                <div className="draft-editor-badges">
                  <span className="draft-badge is-accent">{draftTypeLabel(selected)}</span>
                  {selected.source?.type === 'maintenance-patch' && (
                    <span className={`draft-badge ${selected.source.verified ? 'is-ok' : ''}`}>
                      {selected.source.verified ? '双版对照已验证' : '待人工审阅补丁'}
                    </span>
                  )}
                  {selected.source?.type === 'cli-sync' && (
                    <span className={`draft-badge ${selected.source.verified ? 'is-ok' : ''}`}>
                      {selected.source.verified ? '服务端沙箱已验证' : 'CLI 本地同步 · 待工作台复核'}
                    </span>
                  )}
                  {selected.source?.type === 'local-bridge' && (
                    <span className={`draft-badge ${selected.source.verified ? 'is-ok' : ''}`}>
                      {selected.source.verified ? '本机双版对照已验证' : '本地桥接 · 待测试验证'}
                    </span>
                  )}
                  <span className="draft-badge">
                    {selected.archived ? '已归档' : statusLabels[selected.status]}
                  </span>
                  <span className="draft-badge">v{selected.revision}</span>
                  <span className="draft-badge is-mono">
                    {selected.branch || '讨论'} · {selected.baseSha.slice(0, 7) || '无快照'}
                  </span>
                  {selected.kind === 'file' && (
                    <DiffEnergyBar
                      additions={diff.additions}
                      deletions={diff.deletions}
                      limited={diff.limited}
                      compact
                    />
                  )}
                </div>

                <h2 ref={titleRef} tabIndex={-1}>
                  {pathLabel(selected)}
                </h2>
              </div>

              <DeliveryPipelineTrack steps={buildDeliverySteps(selected, { unsaved, blockers, ...target })} />
            </header>

            {selected.source?.type === 'maintenance-patch' && (
              <div className="draft-source-summary" role="region" aria-label="双版对照验证摘要">
                <div className="draft-readiness-head">
                  <strong>
                    <ShieldCheck size={14} aria-hidden="true" />
                    {selected.source.decisionTitle}
                  </strong>
                  <a
                    href={`/api/workbench/agent?id=${encodeURIComponent(selected.source.taskId)}&bundle=${encodeURIComponent(selected.source.patchId)}`}
                  >
                    下载 PR 证据包 (.md)
                  </a>
                </div>
                <p>{selected.source.evidenceSummary}</p>
              </div>
            )}

            {selected.source?.type === 'cli-sync' && (
              <div className="draft-source-summary" role="region" aria-label="CLI 终端联动溯源摘要">
                <div className="draft-readiness-head">
                  <strong>
                    <ShieldCheck size={14} aria-hidden="true" />
                    {selected.source.decisionTitle}
                  </strong>
                  <Link href="/settings?section=cli">查看 CLI 同步记录</Link>
                </div>
                <p>
                  来源命令：<code>{selected.source.command}</code>
                  {selected.source.localHeadSha ? ` · 本地快照 ${selected.source.localHeadSha.slice(0, 8)}` : ''}
                  。{selected.source.evidenceSummary || '本地 CLI 产出未经过服务端隔离容器重跑，对外创建 Draft PR 前请人工核对差异。'}
                </p>
              </div>
            )}

            {selected.source?.type === 'local-bridge' && (() => {
              const batchId = selected.source.bridgeBatchId;
              const batchSiblings = batchId
                ? (workbench?.drafts ?? [])
                    .filter(
                      (item) =>
                        !item.archived &&
                        item.status === 'draft' &&
                        item.kind === 'file' &&
                        item.repoUrl === selected.repoUrl &&
                        item.branch === selected.branch &&
                        item.baseSha === selected.baseSha &&
                        item.source?.type === 'local-bridge' &&
                        item.source.bridgeBatchId === batchId,
                    )
                    .slice(0, 8)
                : [];
              return (
                <section className="draft-source-summary" aria-label="本地桥接来源与证据">
                  <div className="draft-readiness-head">
                    <strong>
                      {selected.source.verified ? (
                        <ShieldCheck size={14} aria-hidden="true" />
                      ) : (
                        <GitBranch size={14} aria-hidden="true" />
                      )}
                      {selected.source.verified ? '本机隔离双版对照已验证' : '本地桥接来源'}
                      {batchSiblings.length > 1 && ` · 原子批次 (${batchSiblings.length} 文件)`}
                    </strong>
                    <Link href="/local">返回本地工作树与安检</Link>
                  </div>
                  <p>
                    本地分支 <code>{selected.source.localBranch}</code>
                    {' · '}本地提交 <code>{(selected.source.sourceCommitSha || selected.source.localHeadSha).slice(0, 8)}</code>
                    {' · '}AST 静态安全护栏评分 {selected.source.securityScore}/100
                    {!selected.source.securityPassed && '（本地静态安检未通过）'}
                    {selected.source.gateSummary && ` · 工程门禁：${selected.source.gateSummary}`}
                    {selected.source.dcoRequired && ' · 仓库要求 DCO Signed-off-by'}
                  </p>
                  {selected.source.matchedCodeowners && selected.source.matchedCodeowners.length > 0 && (
                    <p>
                      匹配上游 CODEOWNERS 审阅人：<strong>{selected.source.matchedCodeowners.join('、')}</strong>
                    </p>
                  )}
                  <p>
                    {selected.source.evidenceSummary
                      ? selected.source.evidenceSummary
                      : selected.source.verified
                        ? '已关联原版故障命中且候选版计划命令全通过的本机隔离双工作树对照记录。'
                        : '仅完成本地 AST 静态安检，尚未关联双版隔离测试通过记录。'}
                  </p>
                  {selected.source.provenanceMarkdown && (
                    <details className="draft-provenance-details">
                      <summary>查看将随 Draft PR 附带的 AI 贡献可信溯源单（服务端锁定）</summary>
                      <pre><code>{selected.source.provenanceMarkdown}</code></pre>
                    </details>
                  )}
                  {batchSiblings.length > 1 && (
                    <div className="draft-local-batch-box" role="group" aria-label="本地桥接同批次文件">
                      <div className="draft-local-batch-head">
                        <span>
                          <strong>{selected.source.batchTitle || '本地桥接原子批次'}</strong>
                          {' · '}可整批联合创建为同一个草稿 PR
                        </span>
                        <div className="draft-local-batch-actions">
                          <button
                            type="button"
                            className="button button-secondary"
                            disabled={busy}
                            onClick={() => setBatch(batchSiblings.map((d) => d.id))}
                          >
                            勾选本批 {batchSiblings.length} 文件
                          </button>
                          <button
                            type="button"
                            className="button button-primary"
                            disabled={busy || unsaved || blockers || !canWrite}
                            onClick={() => void requestPublish(batchSiblings)}
                          >
                            <GitPullRequest size={14} aria-hidden="true" />
                            整批联合创建草稿 PR ({batchSiblings.length})
                          </button>
                        </div>
                      </div>
                      <div className="draft-local-batch-pills">
                        {batchSiblings.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className="draft-local-batch-pill"
                            data-active={item.id === selected.id}
                            disabled={busy}
                            onClick={() => open(item)}
                          >
                            <code>{pathLabel(item)}</code>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </section>
              );
            })()}

            <div className="draft-editor">
              <div role="group" aria-label="审阅视图" className="draft-modes">
                {(['diff', 'edit', 'preview'] as Mode[]).map((item) => (
                  <button
                    type="button"
                    key={item}
                    aria-pressed={mode === item}
                    onClick={() => setMode(item)}
                  >
                    {item === 'diff' ? '差异' : item === 'edit' ? '编辑' : '预览'}
                  </button>
                ))}
              </div>

              {unsaved && (
                <div className="draft-buffer-notice" role="status">
                  <span>
                    未保存修改已暂存在当前标签页。
                    {buffer?.revision !== selected.revision && ' 远端版本已更新，请核对后再保存。'}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm('放弃此草稿的未保存修改？')) clearBuffer(selected.id);
                    }}
                  >
                    放弃本地修改
                  </button>
                </div>
              )}

              {mode === 'edit' && (
                <>
                  <label className="draft-label" htmlFor="draft-content">
                    编辑草稿内容
                  </label>
                  <textarea
                    id="draft-content"
                    value={content}
                    onChange={(event) => edit(event.target.value)}
                    disabled={busy || selected.status !== 'draft' || selected.archived}
                    maxLength={120000}
                    spellCheck={false}
                  />
                  <p className="draft-meta">
                    {content.length.toLocaleString('zh-CN')} / 120,000 字符
                  </p>
                </>
              )}

              {mode === 'preview' && (
                <article className="draft-markdown" aria-label="Markdown 预览">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    skipHtml
                    components={{
                      a: ({ children, href }) => (
                        <a href={previewHref(href)} target="_blank" rel="noopener noreferrer">
                          {children}
                        </a>
                      ),
                      img: ({ alt }) => (
                        <span className="draft-image-placeholder">
                          图片：{alt || '未加载'}（静态预览不请求外部图片）
                        </span>
                      ),
                    }}
                  >
                    {content}
                  </ReactMarkdown>
                </article>
              )}

              {mode === 'diff' && (
                <div className="draft-diff">
                  <div className="draft-diff-controls">
                    <label>
                      比较基准
                      <select
                        aria-label="差异比较基准"
                        value={compareRevision}
                        onChange={(event) => setCompareRevision(event.target.value)}
                      >
                        <option value="original">原始文件 / 发布前内容</option>
                        {previousGeneration && <option value="previous">上一份生成草稿</option>}
                        {versions.map((row) => (
                          <option key={row.revision} value={String(row.revision)}>
                            保存版本 {row.revision}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={showUnchanged}
                        onChange={(event) => setShowUnchanged(event.target.checked)}
                      />
                      展开未修改行
                    </label>

                    {/* 双色增删行数比例能量条 */}
                    <div className="draft-diff-stat-right">
                      <DiffEnergyBar
                        additions={diff.additions}
                        deletions={diff.deletions}
                        limited={diff.limited}
                      />
                    </div>
                  </div>

                  <div className="draft-diff-lines" aria-label="逐行差异">
                    {shownDiff.map((row, index) => (
                      <div className={`draft-diff-line ${row.type}`} key={index}>
                        <span aria-hidden="true">{row.oldLine}</span>
                        <span aria-hidden="true">{row.newLine}</span>
                        <span aria-hidden="true">
                          {row.type === 'add' ? '+' : row.type === 'remove' ? '−' : ' '}
                        </span>
                        <code>{row.text || ' '}</code>
                      </div>
                    ))}
                    {!diff.limited && !shownDiff.length && (
                      <p className="draft-meta">与当前基准完全一致，无差异行。</p>
                    )}
                    {!showUnchanged && shownDiff.length < diff.rows.length && (
                      <p className="draft-meta">未改动上下文已自动折叠。</p>
                    )}
                  </div>
                </div>
              )}
            </div>

            <section className="draft-delivery-readiness" aria-label="交付准备">
              <div className="draft-readiness-head">
                <strong>
                  {deliveryReasons.length ? (
                    <>
                      <AlertTriangle size={14} aria-hidden="true" />
                      交付前待处理项
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={14} aria-hidden="true" />
                      已满足交付就绪条件
                    </>
                  )}
                </strong>
                {!canWrite && authorizationLink}
              </div>
              {deliveryReasons.length ? (
                <ul>
                  {deliveryReasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              ) : (
                <p>当前版本已保存，可进入发布确认。</p>
              )}
            </section>

            <footer className="draft-actions">
              <button
                type="button"
                className="button button-ghost"
                onClick={download}
                disabled={busy}
              >
                <Download size={15} aria-hidden="true" />
                下载当前内容
              </button>
              <button
                type="button"
                className="button button-secondary"
                disabled={
                  busy || !unsaved || selected.status !== 'draft' || selected.archived || blockers
                }
                onClick={() =>
                  void operate({
                    action: 'edit',
                    id: selected.id,
                    revision: buffer?.revision || selected.revision,
                    content,
                  })
                }
              >
                <Check size={15} aria-hidden="true" />
                保存
              </button>
              <button
                type="button"
                className="button button-ghost"
                disabled={
                  busy ||
                  (selected.source?.type !== 'audit-check' && selected.source?.type !== 'github-item') ||
                  selected.archived ||
                  (selected.source.type === 'audit-check' && !report)
                }
                onClick={() => {
                  if (unsaved && !window.confirm('未保存编辑会保留在原草稿。继续调用模型生成新版本？')) {
                    return;
                  }
                  if (selected.source?.type === 'audit-check') {
                    void operate({
                      action: 'file',
                      runId: report?.runId,
                      checkId: selected.source.checkId,
                    });
                  } else if (selected.source?.type === 'github-item') {
                    void operate({
                      action: 'item',
                      kind: selected.source.kind,
                      number: selected.source.number,
                    });
                  }
                }}
              >
                <RefreshCw size={15} aria-hidden="true" />
                生成新版本
              </button>
              <button
                type="button"
                className="button button-ghost"
                disabled={busy || selected.status === 'publishing' || unsaved}
                onClick={() =>
                  void operate({
                    action: 'archive',
                    id: selected.id,
                    revision: selected.revision,
                    archived: !selected.archived,
                  })
                }
              >
                {selected.archived ? '取消归档' : '归档'}
              </button>
              <button
                type="button"
                className="button button-primary"
                disabled={
                  busy ||
                  selected.status !== 'draft' ||
                  selected.archived ||
                  unsaved ||
                  blockers ||
                  !canWrite
                }
                onClick={() => void requestPublish([selected])}
              >
                {publishLabels[selected.kind]}
              </button>
            </footer>
          </section>

          <SourceEvidence trace={selected.investigation} />
          {selected.kind === 'file' && (
            <MaintenanceSupport
              kind="docs"
              repoUrl={selected.repoUrl}
              anchor={`draft:${selected.id}:r${selected.revision}`}
              sourceCommitSha={selected.baseSha}
              title="改进影响核对"
              actionLabel="核对已保存的改动"
              disabled={busy || unsaved}
              goal={`读取当前绑定的已保存草稿（使用read_draft），对照固定提交 ${selected.baseSha} 的 ${selected.path} 与相关源码、项目命令及约定，核对改动中的事实和潜在遗漏，给出依据与具体建议。草稿属于未提交建议，不是已实现或验证的证据；不直接发布或执行。`}
            />
          )}

          <details className="draft-details" open>
            <summary>
              静态安全护栏
              <span>
                {quality.filter((item) => item.level === 'warning').length} 提醒 ·{' '}
                {quality.filter((item) => item.level === 'blocker').length} 阻断
              </span>
            </summary>
            {quality.length ? (
              <ul>
                {quality.map((item, index) => (
                  <li className={item.level} key={index}>
                    {item.level === 'blocker'
                      ? '阻断'
                      : item.level === 'warning'
                        ? '提醒'
                        : '边界'}
                    ：{item.message}
                  </li>
                ))}
              </ul>
            ) : (
              <p>静态快照检查全部通过。</p>
            )}
          </details>

          <details className="draft-details">
            <summary>溯源与历史版本</summary>
            <p>
              {selected.source?.type === 'audit-check'
                ? selected.source.checkTitle
                : selected.source?.type === 'github-item'
                  ? `${selected.source.kind === 'issue' ? 'Issue' : 'PR'} #${selected.source.number}`
                  : selected.source?.type === 'studio-assistant'
                    ? `AI 代码辅助 · ${selected.source.title}`
                    : selected.source?.type === 'maintenance-patch'
                      ? `维护调查候选补丁 · ${selected.source.decisionTitle}`
                      : selected.source?.type === 'cli-sync'
                        ? `CLI 终端同步（${selected.source.command}）· ${selected.source.decisionTitle}`
                        : selected.source?.type === 'local-bridge'
                          ? `本地桥接改动 · ${selected.source.rootName}`
                          : '未记录来源'}
            </p>
            {selected.source?.type === 'audit-check' ? (
              <>
                <Link href={`/audit?run=${selected.source.runId}`}>打开原始体检</Link>
                <ul>
                  {selected.source.evidence.map((item, index) => (
                    <li key={index}>
                      <code>{item.path}</code>
                      {item.excerpt && <p>{item.excerpt}</p>}
                    </li>
                  ))}
                </ul>
              </>
            ) : selected.source?.type === 'studio-assistant' ? (
              <Link href="/studio">返回代码辅助 Studio</Link>
            ) : selected.source?.type === 'cli-sync' ? (
              <Link href="/settings?section=cli">打开 CLI 与终端联动中心</Link>
            ) : selected.source?.type === 'maintenance-patch' ? (
              selected.source.issueNumber ? (
                <Link href={`/issues?number=${selected.source.issueNumber}`}>返回 Issue #{selected.source.issueNumber} 维护调查</Link>
              ) : selected.source.prNumber ? (
                <Link href={`/pull-requests?number=${selected.source.prNumber}`}>返回 PR #{selected.source.prNumber} 变更核对</Link>
              ) : null
            ) : selected.source?.type === 'local-bridge' ? (
              <div className="draft-heading-pills">
                <Link href="/local">打开本地工作树 (/local)</Link>
                {selected.source.issueNumber && (
                  <Link href={`/issues?number=${selected.source.issueNumber}`}>
                    查看关联 Issue #{selected.source.issueNumber}
                  </Link>
                )}
              </div>
            ) : (
              selected.number && (
                <Link
                  href={`${selected.kind === 'issue' ? '/issues' : '/pull-requests'}?number=${selected.number}`}
                >
                  返回原始讨论
                </Link>
              )
            )}
            {selected.previousDraftId && (
              <button
                type="button"
                className="button button-secondary"
                onClick={() => {
                  window.location.assign(`/improvements?draft=${selected.previousDraftId}`);
                }}
              >
                打开上一份生成版本
              </button>
            )}
            {versions.filter((row) => row.revision !== selected.revision).length > 0 && (
              <>
                <h3>历史保存版本</h3>
                {versions
                  .filter((row) => row.revision !== selected.revision)
                  .map((row) => (
                    <div className="draft-version" key={row.revision}>
                      <span>
                        v{row.revision} · {row.content.length} 字符
                      </span>
                      <button
                        type="button"
                        className="button button-secondary"
                        disabled={busy || selected.status !== 'draft' || selected.archived}
                        onClick={() => {
                          if (window.confirm('恢复此内容为新版本？本地未保存修改将被替换。')) {
                            void operate({
                              action: 'restore',
                              id: selected.id,
                              revision: selected.revision,
                              version: row.revision,
                            });
                          }
                        }}
                      >
                        恢复为新版本
                      </button>
                    </div>
                  ))}
              </>
            )}
          </details>

          {['published', 'uncertain'].includes(selected.status) && (
            <section className="draft-publication">
              <h2>远端交付与闭环验证</h2>
              <p>
                {selected.status === 'uncertain'
                  ? '发布结果待核对，已暂停重复提交。请先同步远端状态。'
                  : selected.kind === 'file'
                    ? `PR 状态：${
                        selected.publication?.state === 'merged'
                          ? '已合并'
                          : selected.publication?.state === 'closed'
                            ? '已关闭'
                            : '草稿 PR 已创建'
                      }`
                    : `评论已发布至 ${platform}。`}
              </p>
              <p>
                回归验证：
                {selected.publication?.verification === 'passed'
                  ? '合并提交已在最新体检中验证通过'
                  : selected.publication?.verification === 'needs-attention'
                    ? '最新体检关联项仍待完善'
                    : '等待重新体检验证'}
              </p>
              {(selected.publishedUrl || selected.publication?.url) && (
                <a
                  href={selected.publishedUrl || selected.publication?.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开 {platform} 结果
                </a>
              )}
              <button
                type="button"
                className="button button-secondary"
                disabled={busy}
                onClick={() =>
                  void operate({
                    action: 'check-publication',
                    id: selected.id,
                    revision: selected.revision,
                  })
                }
              >
                读取 {platform} 最新状态
              </button>
              {selected.kind === 'file' && (
                <Link className="button button-secondary" href="/audit?new=1">
                  重新体检验证
                </Link>
              )}
              {selected.publication?.verificationRunId && (
                <Link href={`/audit?run=${selected.publication.verificationRunId}`}>
                  查看验证报告
                </Link>
              )}
            </section>
          )}
        </>
      ) : (
        <div ref={listRef} tabIndex={-1}>
          <div className="draft-list-tools">
            <div className="draft-categories" role="group" aria-label="草稿分类">
              {[
                ['all', '全部'],
                ['file', '文档与补丁'],
                ['issue', 'Issue 回复'],
                ['review', 'PR 评论'],
              ].map(([value, label]) => (
                <button
                  type="button"
                  aria-pressed={category === value}
                  key={value}
                  onClick={() => {
                    setCategory(value);
                    setOffset(0);
                    setBatch([]);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            {page.projectTotal > 0 && (
              <>
                <label className="draft-search">
                  <Search size={15} aria-hidden="true" />
                  <input
                    maxLength={200}
                    aria-label="搜索项目草稿"
                    placeholder="搜索标题、路径或编号"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </label>
                <label>
                  状态
                  <select
                    aria-label="草稿状态"
                    value={status}
                    onChange={(event) => {
                      setStatus(event.target.value);
                      setOffset(0);
                      setBatch([]);
                    }}
                  >
                    <option value="active">待处理</option>
                    <option value="draft">待审阅</option>
                    <option value="uncertain">待核对</option>
                    <option value="published">已交付</option>
                    <option value="archived">已归档</option>
                    <option value="all">全部未归档</option>
                  </select>
                </label>
              </>
            )}
          </div>

          {!loading &&
            (category === 'all' || category === 'file') &&
            (available.length > 0 || !report ? (
              <details
                className="draft-generation-entry"
                open={generationOpen}
                onToggle={(event) => setGenerationOpen(event.currentTarget.open)}
              >
                <summary>
                  {report
                    ? `从体检生成文档改进 · ${available.length} 个可处理项`
                    : '文档草稿需要当前分支的体检依据'}
                </summary>
                {generation}
              </details>
            ) : (
              <p className="draft-meta">
                当前报告暂无可自动生成草稿的文档项。
                <Link href={`/audit?run=${report.runId}`}>查看体检依据</Link>
              </p>
            ))}

          {page.projectTotal > 0 && (
            <div className="draft-list-summary">
              <p className="draft-meta">
                筛选命中 {page.total} {showOlder ? '份草稿' : '个目标'}
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={showOlder}
                  onChange={(event) => {
                    setShowOlder(event.target.checked);
                    setOffset(0);
                    setBatch([]);
                  }}
                />
                展开同目标旧版
              </label>
            </div>
          )}

          {batch.length > 0 && (
            <div className="draft-batch">
              <span>
                已选 {batch.length}/8 个文件（须同分支 · 同基准 · 不同路径）。
                {batch.length < 2 && ' 再选 1 个即可合并 PR。'}
                {!canWrite && (
                  <>
                    {' '}
                    {authorizationLink}
                  </>
                )}
              </span>
              {(() => {
                const firstSelected = drafts.find((row) => row.id === batch[0]);
                const patchId = firstSelected?.source?.type === 'maintenance-patch' ? firstSelected.source.patchId : undefined;
                const siblings = patchId
                  ? filtered.filter((row) => row.kind === 'file' && row.status === 'draft' && !row.archived && row.source?.type === 'maintenance-patch' && row.source.patchId === patchId).slice(0, 8)
                  : [];
                return siblings.length > 1 && siblings.some((row) => !batch.includes(row.id)) ? (
                  <button
                    type="button"
                    className="button button-secondary"
                    onClick={() => setBatch(siblings.map((row) => row.id))}
                  >
                    全选同补丁 {siblings.length} 个文件
                  </button>
                ) : null;
              })()}
              <button
                type="button"
                className="button button-primary"
                disabled={batch.length < 2 || !canWrite || busy}
                onClick={() =>
                  void requestPublish(drafts.filter((draft) => batch.includes(draft.id)))
                }
              >
                审阅并创建一个草稿 PR
              </button>
              <button type="button" onClick={() => setBatch([])}>
                清除选择
              </button>
            </div>
          )}

          <div className="draft-list" aria-label="草稿列表">
            {loading ? null : filtered.length ? (
              filtered.map((draft) => {
                const siblings = page.siblingCounts[draft.id] || 1;
                const Icon =
                  draft.kind === 'file'
                    ? FileText
                    : draft.kind === 'issue'
                      ? MessageSquare
                      : GitPullRequest;
                const rowUnsaved =
                  buffers[draft.id]?.content !== undefined &&
                  buffers[draft.id].content !== draft.content;
                const rowSteps = buildDeliverySteps(draft, {
                  unsaved: rowUnsaved,
                  blockers: false,
                  ...deliveryTarget(draft.repoUrl || project.repoUrl, workbench),
                });
                const fileStat = rowDiffStats[draft.id];
                const sourceShort =
                  draft.source?.type === 'audit-check'
                    ? draft.source.checkTitle
                    : draft.source?.type === 'github-item'
                      ? `${draft.kind === 'issue' ? 'Issue' : 'PR'} #${draft.source.number}`
                      : draft.source?.type === 'studio-assistant'
                        ? `Studio · ${draft.source.title}`
                        : draft.source?.type === 'maintenance-patch'
                          ? `候选补丁 · ${draft.source.verified ? '已验证' : '待审阅'}`
                          : draft.source?.type === 'cli-sync'
                            ? `CLI 同步 · ${draft.source.verified ? '已验证' : '待复核'}`
                            : draft.source?.type === 'local-bridge'
                              ? `本地桥接 · ${draft.source.verified ? '双版已验证' : '待复核'}`
                              : '历史记录';

                return (
                  <div className="draft-row" key={draft.id}>
                    {draft.kind === 'file' && draft.status === 'draft' && !draft.archived && (
                      <input
                        type="checkbox"
                        aria-label={`选择 ${pathLabel(draft)} ${draft.id.slice(0, 6)}`}
                        checked={batch.includes(draft.id)}
                        disabled={busy || (!batch.includes(draft.id) && batch.length >= 8)}
                        onChange={(event) =>
                          setBatch((rows) =>
                            event.target.checked
                              ? [...rows, draft.id]
                              : rows.filter((id) => id !== draft.id),
                          )
                        }
                      />
                    )}
                    <button
                      type="button"
                      className="draft-open"
                      disabled={busy}
                      onClick={() => open(draft)}
                    >
                      <span className={`draft-kind-icon is-${draft.kind}`} aria-hidden="true">
                        <Icon size={17} />
                      </span>

                      <span className="draft-row-main">
                        <span className="draft-row-head">
                          <strong>{draft.title || pathLabel(draft)}</strong>
                          {rowUnsaved && <span className="draft-unsaved-tag">未保存</span>}
                        </span>
                        <span className="draft-row-chips">
                          <span className="draft-chip">{pathLabel(draft)}</span>
                          <span className="draft-chip">
                            {draft.kind === 'file'
                              ? draft.branch || '默认分支'
                              : kindLabels[draft.kind]}
                          </span>
                          <span className="draft-chip">v{draft.revision}</span>
                          {draft.source?.type === 'local-bridge' && (draft.source.batchSize ?? 0) > 1 && (
                            <span className="draft-chip">批次 · {draft.source.batchSize} 文件</span>
                          )}
                          {siblings > 1 && <span className="draft-chip">同目标 {siblings} 份</span>}
                          <span className="draft-chip is-subtle">
                            {sourceShort} · {draft.createdAt.slice(0, 10)}
                          </span>
                        </span>
                      </span>

                      {/* 右侧可视化信号：文件 Diff 双色比例能量条 + 四步交付迷你轨 */}
                      <span className="draft-row-visuals" aria-hidden="true">
                        {draft.kind === 'file' && fileStat && (
                          <DiffEnergyBar
                            additions={fileStat.additions}
                            deletions={fileStat.deletions}
                            limited={fileStat.limited}
                            compact
                          />
                        )}
                        <span className="draft-mini-track" title={rowSteps.map((step) => step.label).join(' ➔ ')}>
                          {rowSteps.map((s) => (
                            <i key={s.key} className={`is-${s.state}`} />
                          ))}
                          <em>{draft.archived ? '已归档' : statusLabels[draft.status]}</em>
                        </span>
                      </span>

                      <ArrowRight size={15} className="draft-row-arrow" aria-hidden="true" />
                    </button>
                  </div>
                );
              })
            ) : (
              <section className="draft-empty">
                <FileText size={24} />
                <h2>
                  {page.projectTotal
                    ? '当前筛选没有匹配草稿'
                    : category === 'issue'
                      ? '先选择一条 Issue，准备有依据的回复'
                      : category === 'review'
                        ? '先审阅一个 PR，再准备评论草稿'
                        : '从一个具体问题，准备第一份草稿'}
                </h2>
                <p>
                  {page.projectTotal
                    ? '可放宽状态、分类或关键词重新检索。'
                    : category === 'issue'
                      ? '前往 Issue 分诊台结合源码生成有依据的回复草稿。'
                      : category === 'review'
                        ? '前往 PR 审查台核对变更并保存评审草稿。'
                        : '草稿可由项目体检、Issue 回复、PR 评审或 AI Studio 一键汇入。'}
                </p>
                {page.projectTotal > 0 && (
                  <button
                    type="button"
                    className="button button-secondary"
                    onClick={() => {
                      setCategory('all');
                      setStatus('all');
                      setQuery('');
                      setOffset(0);
                    }}
                  >
                    清除筛选
                  </button>
                )}
                <div className="draft-empty-actions">
                  {!loading &&
                    (category === 'all' || category === 'file') &&
                    (available.length ? (
                      <button
                        type="button"
                        className="button button-primary"
                        onClick={() => setGenerationOpen(true)}
                      >
                        查看可生成的文档改进
                      </button>
                    ) : !report ? (
                      <Link className="button button-primary" href="/audit?new=1">
                        开始项目体检
                      </Link>
                    ) : null)}
                  {category !== 'review' && (
                    <Link
                      className={`button ${category === 'issue' ? 'button-primary' : 'button-secondary'}`}
                      href="/issues"
                    >
                      去 Issue 准备回复
                    </Link>
                  )}
                  {category !== 'issue' && (
                    <Link
                      className={`button ${category === 'review' ? 'button-primary' : 'button-secondary'}`}
                      href="/pull-requests"
                    >
                      去 PR 准备评论
                    </Link>
                  )}
                </div>
              </section>
            )}
          </div>

          {!loading && page.total > 100 && (
            <div className="draft-pagination">
              <button
                type="button"
                className="button button-secondary"
                disabled={loading || page.offset === 0 || busy}
                onClick={() => setOffset(Math.max(0, page.offset - 100))}
              >
                上一页
              </button>
              <span>
                第 {page.offset / 100 + 1} / {Math.ceil(page.total / 100)} 页
              </span>
              <button
                type="button"
                className="button button-secondary"
                disabled={loading || !page.hasNext || busy}
                onClick={() => setOffset(page.offset + 100)}
              >
                下一页
              </button>
            </div>
          )}
        </div>
      )}

      {confirmation && (
        <section className="draft-confirmation" role="region" aria-label="发布确认">
          <h2 id="draft-confirmation-title" tabIndex={-1}>
            {confirmation.length > 1 ? '创建一个多文件草稿 PR' : publishLabels[confirmation[0].kind]}
          </h2>
          <p>
            目标仓库：{confirmation[0].repoUrl}（仅推送已保存版本，绝不直接改写默认分支或自动合并）。
          </p>
          <ul>
            {confirmation.map((draft) => (
              <li key={draft.id}>
                {pathLabel(draft)} / v{draft.revision} / {draft.baseSha.slice(0, 8)}
                {(batchQuality[draft.id] || [])
                  .filter((item) => item.level !== 'info')
                  .map((item, index) => (
                    <p key={index} className={item.level}>
                      {item.level === 'blocker' ? '阻断' : '提醒'}：{item.message}
                    </p>
                  ))}{' '}
                <button type="button" onClick={() => open(draft)}>
                  重新审阅
                </button>
              </li>
            ))}
          </ul>
          <label>
            <input
              type="checkbox"
              checked={qualityAcknowledged}
              disabled={Boolean(batchBlocked)}
              onChange={(event) => setQualityAcknowledged(event.target.checked)}
            />
            {confirmation.every(
              (item) =>
                (item.source?.type === 'maintenance-patch' ||
                  item.source?.type === 'cli-sync' ||
                  item.source?.type === 'local-bridge') &&
                item.source.verified,
            )
              ? '我已审阅每份草稿的内容、差异及双版对照测试回执，确认发起受控草稿交付。'
              : '我已审阅每份草稿的内容、差异及检查提醒；理解未关联隔离测试通过记录的改动仍需人工验证。'}
          </label>
          <div>
            <button
              type="button"
              className="button button-primary"
              disabled={busy || !canWrite || !qualityAcknowledged || batchBlocked}
              onClick={() =>
                void operate(
                  confirmation.length > 1
                    ? {
                        action: 'publish-batch',
                        drafts: confirmation.map((draft) => ({
                          id: draft.id,
                          revision: draft.revision,
                        })),
                        confirmed: true,
                      }
                    : {
                        action: 'publish',
                        id: confirmation[0].id,
                        revision: confirmation[0].revision,
                        confirmed: true,
                      },
                )
              }
            >
              确认{confirmation.length > 1 ? '创建草稿 PR' : publishLabels[confirmation[0].kind]}
            </button>
            <button
              type="button"
              className="button button-secondary"
              disabled={busy}
              onClick={() => setConfirmation(null)}
            >
              取消
            </button>
          </div>
        </section>
      )}

      <p className="draft-footer">
        <ShieldCheck size={14} aria-hidden="true" />
        所有交付须经人工确认 · 合并后可回访体检闭环验证
      </p>
    </div>
  );
}
