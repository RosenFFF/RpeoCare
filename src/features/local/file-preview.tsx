'use client';

import Link from 'next/link';
import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Code2, FileCode2, FlaskConical, GitCompareArrows, ShieldCheck } from 'lucide-react';
import type { SecurityGuardFinding, SecurityGuardReport } from '@/contracts/studio';
import type { LocalGitActionInput, LocalWorkingTreeSnapshot } from '@/contracts/zones';
import {
  parseUnifiedDiffRows,
  severities,
  UnifiedDiff,
  type ParsedDiffRow,
  type UnifiedDiffHunkActionConfig,
} from './lib/diff';
import { getPreferredIde, openFileInIde, setPreferredIde, type PreferredIde } from './lib/ide-link';
import { InlineQuickFixAction } from './quick-fix-panel';

const tabs = ['diff', 'report'] as const;
type DiffStageMode = 'head' | 'staged' | 'unstaged';

function FindingGroup({
  title, subtitle, items, emptyText, renderAction,
}: {
  title: string;
  subtitle: string;
  items: SecurityGuardFinding[];
  emptyText?: string;
  renderAction?: (finding: SecurityGuardFinding) => ReactNode;
}) {
  if (!items.length) {
    return emptyText ? <p className="lcw-finding-empty">{emptyText}</p> : null;
  }
  return <div className="lcw-finding-group">
    <div className="lcw-finding-group-head">
      <strong>{title}（{items.length}）</strong>
      <small>{subtitle}</small>
    </div>
    <ul className="lcw-findings">{items.map(finding =>
      <li key={finding.id}>
        <span className="lcw-badge" data-tone={severities[finding.severity][1]}>{severities[finding.severity][0]}</span>
        <strong>{finding.rule}{finding.line ? ` · 第 ${finding.line} 行` : ''}</strong>
        <p>{finding.message}</p><p>修复建议：{finding.suggestion}</p>
        {finding.fixPreview && <pre><code>{finding.fixPreview}</code></pre>}
        {renderAction?.(finding)}
      </li>)}</ul>
  </div>;
}

function SecurityReport({
  report,
  rootPath,
  filePath,
  canQuickFix,
  diffNewCount,
  legacyCount,
  onQuickFixApplied,
  onNotify,
}: {
  report: SecurityGuardReport;
  rootPath: string;
  filePath: string;
  canQuickFix: boolean;
  diffNewCount?: number;
  legacyCount?: number;
  onQuickFixApplied: () => void;
  onNotify: (message: string, tone?: 'success' | 'error') => void;
}) {
  const refs = report.referencedPaths;
  const diffNewFindings = report.findings.filter(finding => finding.diffScope === 'added');
  const legacyFindings = report.findings.filter(finding => finding.diffScope === 'legacy');
  // 老快照没有增量标记，沿用全文报告展示，写盘快修须有明确的新增行归属。
  const unscopedFindings = report.findings.filter(finding => finding.diffScope === undefined);

  const renderIdeButton = (finding: SecurityGuardFinding) =>
    canQuickFix ? (
      <button
        type="button"
        className="lcw-link-btn"
        onClick={() => {
          const res = openFileInIde(rootPath, filePath, finding.line);
          if (!res.ok) onNotify('无法构造本机编辑器路径。', 'error');
          else onNotify(`已请求编辑器打开 ${filePath}${finding.line ? `:${finding.line}` : ''}。`, 'success');
        }}
      >
        <Code2 size={12} aria-hidden="true" />编辑器直达{finding.line ? ` :${finding.line}` : ''}
      </button>
    ) : null;

  return <div className="lcw-report">
    <div className="lcw-report-badges">
      <span className="lcw-badge" data-tone={report.passed ? 'success' : 'warning'}>
        {report.passed ? '静态护栏通过' : '静态护栏需复核'}
      </span>
      {diffNewCount !== undefined && (
        <span className="lcw-badge" data-tone={diffNewCount > 0 ? 'error' : 'success'}>
          本次改动新增风险：{diffNewCount} 项
        </span>
      )}
      {legacyCount !== undefined && legacyCount > 0 && (
        <span className="lcw-badge">存量未改动代码提示：{legacyCount} 项</span>
      )}
    </div>
    <dl className="lcw-metrics">
      <div><dt>静态安检评分</dt><dd>{report.score} / 100</dd></div>
      <div><dt>引用核验率</dt><dd>{refs.length ? `${Math.round(report.verifiedReferenceRate * 100)}%` : '无待核验引用'}</dd></div>
    </dl>
    {!report.findings.length ? (
      <p>本次静态检查未发现需修复的问题。</p>
    ) : (
      <div className="lcw-finding-sections">
        {(diffNewFindings.length > 0 || legacyFindings.length > 0) && <FindingGroup
          title="本次改动新增风险"
          subtitle="位于当前未提交 Diff 新增行"
          items={diffNewFindings}
          emptyText="本次改动新增行未检出静态安全风险。"
          renderAction={canQuickFix ? finding => (
            <div className="lcw-finding-inline-actions">
              {renderIdeButton(finding)}
              <InlineQuickFixAction
                filePath={filePath}
                finding={finding}
                onApplied={onQuickFixApplied}
                onNotify={onNotify}
              />
            </div>
          ) : undefined}
        />}
        <FindingGroup
          title="文件历史存量提示"
          subtitle="位于未改动的历史基线行，仅供参考"
          items={legacyFindings}
          renderAction={renderIdeButton}
        />
        <FindingGroup
          title="静态检查发现"
          subtitle="按文件全文规则扫描"
          items={unscopedFindings}
          renderAction={renderIdeButton}
        />
      </div>
    )}
  </div>;
}

function FileChangeSummary({ size, rows }: { size: number; rows: ParsedDiffRow[] }) {
  const { additions, deletions } = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const row of rows) {
      if (row.type === 'add') additions++;
      else if (row.type === 'del') deletions++;
    }
    return { additions, deletions };
  }, [rows]);
  return <span className="lcw-change-summary">
    <span>{size.toLocaleString('zh-CN')} 字节</span>
    <span className="lcw-added" title={`新增 ${additions} 行`}>+{additions}</span>
    <span className="lcw-removed" title={`删除 ${deletions} 行`}>−{deletions}</span>
  </span>;
}

export function FilePreview({
  tree,
  path,
  loading,
  error,
  canQuickFix,
  gitBusy,
  onGitAction,
  onRefreshAfterFix,
  onNotify,
}: {
  tree: LocalWorkingTreeSnapshot;
  path: string;
  loading: boolean;
  error: string;
  canQuickFix: boolean;
  gitBusy?: boolean;
  onGitAction?: (input: LocalGitActionInput) => Promise<boolean>;
  onRefreshAfterFix: () => void;
  onNotify: (message: string, tone?: 'success' | 'error') => void;
}) {
  const [tab, setTab] = useState<typeof tabs[number]>('diff');
  const [diffMode, setDiffMode] = useState<DiffStageMode>('head');
  const [preferredIde, setIdeState] = useState<PreferredIde>('vscode');
  const id = useId();
  const file = tree.focusedFile?.path === path ? tree.focusedFile : undefined;
  const entry = tree.files.find(item => item.path === path);
  const hasStageSplit = Boolean(file && (file.stagedDiff || file.unstagedDiff) && entry?.staged && entry?.unstaged);
  const isCodeFile = Boolean(file && entry && entry.kind !== 'deleted' && /\.(?:[cm]?[jt]sx?|py|go|java|rs|vue|svelte)$/i.test(file.path));
  const isInspectableInStudio = Boolean(file && entry && entry.kind !== 'deleted' && /\.(?:[cm]?[jt]sx?|py|go|java|rs|vue|svelte|md|json|ya?ml|toml)$/i.test(file.path));

  useEffect(() => {
    setIdeState(getPreferredIde());
  }, []);

  useEffect(() => {
    setDiffMode('head');
  }, [path]);

  // 摘要始终统计相对 HEAD 的完整文件差异，默认视图与摘要共用一次解析。
  const fileDiff = file?.diff;
  const fileRows = useMemo(() => fileDiff === undefined ? undefined : parseUnifiedDiffRows(fileDiff), [fileDiff]);
  const activeDiffText = useMemo(() => {
    if (!file) return tree.diffPreview;
    if (!hasStageSplit) return file.diff;
    if (diffMode === 'staged' && file.stagedDiff !== undefined) return file.stagedDiff;
    if (diffMode === 'unstaged' && file.unstagedDiff !== undefined) return file.unstagedDiff;
    return file.diff;
  }, [diffMode, file, hasStageSplit, tree.diffPreview]);

  // 计算当前激活 Diff 视图是否支持精确单 Hunk 级操作（仅针对已跟踪 modified 文件的纯未暂存或纯已暂存差异）
  const hunkActions = useMemo<UnifiedDiffHunkActionConfig | undefined>(() => {
    if (!canQuickFix || !onGitAction || !file || !entry || entry.kind !== 'modified') return undefined;
    const targetMode: 'unstaged' | 'staged' | null =
      hasStageSplit
        ? diffMode === 'staged'
          ? 'staged'
          : diffMode === 'unstaged'
            ? 'unstaged'
            : null
        : entry.staged && !entry.unstaged
          ? 'staged'
          : entry.unstaged && !entry.staged
            ? 'unstaged'
            : null;
    if (!targetMode) return undefined;
    return {
      mode: targetMode,
      busy: gitBusy,
      onStageHunk: hunkPatch => void onGitAction({ action: 'stage-hunk', path: file.path, hunkPatch }),
      onUnstageHunk: hunkPatch => void onGitAction({ action: 'unstage-hunk', path: file.path, hunkPatch }),
      onDiscardHunk: hunkPatch => void onGitAction({ action: 'discard-hunk', path: file.path, hunkPatch }),
    };
  }, [canQuickFix, diffMode, entry, file, gitBusy, hasStageSplit, onGitAction]);

  function handleOpenInIde() {
    if (!file) return;
    const firstAddedLine = file.addedLines?.[0];
    const res = openFileInIde(tree.workspace.rootPath, file.path, firstAddedLine, preferredIde);
    if (!res.ok) {
      onNotify('无法打开本机编辑器，请检查路径有效性。', 'error');
    } else {
      onNotify(`已调用 ${preferredIde === 'cursor' ? 'Cursor' : 'VS Code'} 打开 ${file.path}${firstAddedLine ? `:${firstAddedLine}` : ''}。`, 'success');
    }
  }

  function handleToggleIde() {
    const next: PreferredIde = preferredIde === 'vscode' ? 'cursor' : 'vscode';
    setIdeState(next);
    setPreferredIde(next);
    onNotify(`已将默认本机直达编辑器切换为 ${next === 'cursor' ? 'Cursor' : 'VS Code'}。`, 'success');
  }

  const changeTab = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'diff' : event.key === 'End' ? 'report' : tab === 'diff' ? 'report' : 'diff';
    setTab(next);
    document.getElementById(`${id}-${next}`)?.focus();
  };

  return <section className="lcw-preview" aria-label="文件检视器">
    <div className="lcw-tabs" role="tablist" aria-label="检视方式" onKeyDown={changeTab}>
      {tabs.map(key => <button key={key} role="tab" id={`${id}-${key}`} aria-controls={`${id}-panel-${key}`}
        aria-selected={key === tab} tabIndex={key === tab ? 0 : -1} onClick={() => setTab(key)}>
        {key === 'diff'
          ? <><GitCompareArrows size={15} aria-hidden="true" />Git Unified Diff 视图</>
          : <><ShieldCheck size={15} aria-hidden="true" />增量 AST 安全护栏与快修{file?.diffNewFindingCount ? ` (${file.diffNewFindingCount})` : ''}</>}
      </button>)}
    </div>
    <div className="lcw-preview-path">
      <span className="lcw-preview-name"><FileCode2 size={14} aria-hidden="true" /><code>{path || '工作树全部差异'}</code></span>
      {hasStageSplit && tab === 'diff' && (
        <div className="lcw-filter-pills" role="group" aria-label="差异对比基准">
          <button type="button" aria-pressed={diffMode === 'head'} onClick={() => setDiffMode('head')}>相对 HEAD</button>
          <button type="button" aria-pressed={diffMode === 'staged'} onClick={() => setDiffMode('staged')}>已暂存</button>
          <button type="button" aria-pressed={diffMode === 'unstaged'} onClick={() => setDiffMode('unstaged')}>未暂存</button>
        </div>
      )}
      {file && entry && !loading && !error && <>
        {fileRows && <FileChangeSummary size={entry.size} rows={fileRows} />}
        <span className="lcw-badge" data-tone={file.security.passed ? 'success' : 'warning'}>静态评分 {file.security.score} / 100</span>
        {canQuickFix && entry.kind !== 'deleted' && (
          <div className="lcw-ide-group" role="group" aria-label="在本机编辑器中直达打开">
            <button type="button" className="lcw-btn lcw-small" onClick={handleOpenInIde} title={`使用 ${preferredIde === 'cursor' ? 'Cursor' : 'VS Code'} 打开此文件并定位到改动行`}>
              <Code2 size={12} aria-hidden="true" />在 {preferredIde === 'cursor' ? 'Cursor' : 'VS Code'} 打开
            </button>
            <button type="button" className="lcw-btn lcw-small lcw-plain" onClick={handleToggleIde} title="切换本机编辑器（VS Code / Cursor）">
              切换
            </button>
          </div>
        )}
        {isInspectableInStudio && (
          <Link href={`/studio?file=${encodeURIComponent(file.path)}`} className="lcw-btn lcw-small">在代码台审查</Link>
        )}
        {isCodeFile && !/(?:\.test|\.spec|_test)\./i.test(file.path) && (
          <Link href={`/studio?panel=testing&file=${encodeURIComponent(file.path)}`} className="lcw-btn lcw-small">
            <FlaskConical size={12} aria-hidden="true" />起草单测
          </Link>
        )}
      </>}
    </div>
    {hasStageSplit && tab === 'diff' && diffMode === 'head' && canQuickFix && (
      <p className="lcw-hunk-tip">提示：切换到「已暂存」或「未暂存」视图即可对每个代码块执行单 Hunk 级暂存、撤回或放弃。</p>
    )}
    {tabs.map(key => <div role="tabpanel" hidden={key !== tab} tabIndex={0} aria-labelledby={`${id}-${key}`}
      id={`${id}-panel-${key}`} key={key} aria-busy={loading}>
      {key === tab && (loading || error ? <div className="lcw-placeholder" role="status"><strong>{loading ? '正在读取工作树…' : '未能读取当前预览'}</strong></div>
        : key === 'diff' && (!path || file) ? (
          <UnifiedDiff
            diff={activeDiffText}
            rows={activeDiffText === fileDiff ? fileRows : undefined}
            truncated={!path && tree.diffTruncated}
            hunkActions={hunkActions}
          />
        )
        : key === 'diff' ? <div className="lcw-placeholder"><FileCode2 aria-hidden="true" /><strong>此文件没有单独的差异预览</strong><p>{entry?.skipReason || '可查看工作树全部差异。'}</p></div>
        : file ? (
          <SecurityReport
            report={file.security}
            rootPath={tree.workspace.rootPath}
            filePath={file.path}
            canQuickFix={canQuickFix && !!entry && entry.kind !== 'deleted'}
            diffNewCount={file.diffNewFindingCount}
            legacyCount={file.legacyFindingCount}
            onQuickFixApplied={onRefreshAfterFix}
            onNotify={onNotify}
          />
        )
        : <div className="lcw-placeholder"><ShieldCheck size={23} aria-hidden="true" />
          <strong>{path ? '此文件暂无静态安检记录' : '选择文件查看增量安全护栏与原地快修'}</strong>
          <p>{entry?.skipReason || (path ? '当前快照未提供此文件的安检报告。' : '点击左侧变更文件列表中的文件名，对比本次改动新增风险并可一键合成最小修复补丁。')}</p>
        </div>)}
    </div>)}
  </section>;
}
