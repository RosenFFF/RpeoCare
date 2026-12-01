'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, History, MessageSquareCode, Minus, Network, Plus, RotateCcw } from 'lucide-react';
import { BRIDGE_MAX_FILES } from '@/contracts/cli-bridge';
import type { LocalChangedFile, LocalGitActionInput } from '@/contracts/zones';
import { fileKinds } from './lib/diff';

export interface ChangeListProps {
  files: LocalChangedFile[];
  aheadCount: number;
  path: string;
  paths: string[];
  issuePaths?: string[];
  impactedPaths?: string[];
  locked: boolean;
  canMutateGit: boolean;
  onFocus: (path: string) => void;
  onToggle: (path: string) => void;
  onSelectAllBridgeable: () => void;
  onClearSelection: () => void;
  onGitAction: (input: LocalGitActionInput) => Promise<boolean>;
  onSwitchToCommits: () => void;
  onSendContextToChat?: () => void;
}

type PendingFocus = { removedPath: string; index: number };

/** 工作树变更文件清单。丢弃文件后将焦点留在相邻文件或清单控件内。 */
export function ChangeList({
  files,
  aheadCount,
  path,
  paths,
  issuePaths = [],
  impactedPaths = [],
  locked,
  canMutateGit,
  onFocus,
  onToggle,
  onSelectAllBridgeable,
  onClearSelection,
  onGitAction,
  onSwitchToCommits,
  onSendContextToChat,
}: ChangeListProps) {
  const [filter, setFilter] = useState<'all' | 'staged' | 'unstaged'>('all');
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const filterRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const emptyRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<PendingFocus | null>(null);
  const stagedCount = files.filter(file => file.staged).length;
  const unstagedCount = files.filter(file => file.unstaged || file.kind === 'untracked').length;
  const bridgeableCount = files.filter(file => file.bridgeable).length;
  const issuePathSet = useMemo(() => new Set(issuePaths), [issuePaths]);
  const impactedPathSet = useMemo(() => new Set(impactedPaths), [impactedPaths]);

  const filteredFiles = useMemo(() => {
    if (filter === 'staged') return files.filter(file => file.staged);
    if (filter === 'unstaged') return files.filter(file => file.unstaged || file.kind === 'untracked');
    return files;
  }, [files, filter]);

  useEffect(() => {
    if (confirmDiscardPath && !files.some(file => file.path === confirmDiscardPath)) setConfirmDiscardPath(null);
    const target = pendingFocus.current;
    if (!target) return;
    // 确认动作先完成、工作树随后异步刷新。保留待定位记录，直到旧行真正消失。
    if (filteredFiles.some(file => file.path === target.removedPath)) return;
    const frame = requestAnimationFrame(() => {
      const nextPath = filteredFiles[target.index]?.path;
      const button = nextPath
        ? Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-file-path]') ?? [])
          .find(candidate => candidate.dataset.filePath === nextPath)
        : null;
      (button ?? filterRef.current ?? listRef.current ?? emptyRef.current)?.focus({ preventScroll: true });
      pendingFocus.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [confirmDiscardPath, files, filteredFiles]);

  async function discard(file: LocalChangedFile, index: number) {
    pendingFocus.current = { removedPath: file.path, index };
    const ok = await onGitAction({
      action: 'discard-files',
      paths: [file.path],
      includeUntracked: file.kind === 'untracked',
    });
    if (!ok) pendingFocus.current = null;
    else setConfirmDiscardPath(null);
  }

  return <aside className="lcw-files" aria-label="变更文件">
    <div className="lcw-section-head">
      <div><h2>变更文件</h2><span className="lcw-count">{files.length}</span></div>
      {canMutateGit && files.length > 0 && <div className="lcw-stage-batch">
        {unstagedCount > 0 && <button type="button" className="lcw-link-btn" disabled={locked}
          onClick={() => void onGitAction({ action: 'stage-files', all: true })}>全部暂存</button>}
        {stagedCount > 0 && <button type="button" className="lcw-link-btn" disabled={locked}
          onClick={() => void onGitAction({ action: 'unstage-files', all: true })}>取消全暂存</button>}
      </div>}
    </div>
    {files.length > 0 && <div className="lcw-file-toolbar">
      <div className="lcw-filter-pills" role="group" aria-label="暂存状态筛选">
        <button ref={filterRef} type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部 {files.length}</button>
        <button type="button" aria-pressed={filter === 'staged'} onClick={() => setFilter('staged')}>已暂存 {stagedCount}</button>
        <button type="button" aria-pressed={filter === 'unstaged'} onClick={() => setFilter('unstaged')}>未暂存 {unstagedCount}</button>
      </div>
      {bridgeableCount > 0 && <div className="lcw-batch-select">
        {paths.length > 0
          ? <button type="button" className="lcw-link-btn" disabled={locked} onClick={onClearSelection}>清空勾选</button>
          : <button type="button" className="lcw-link-btn" disabled={locked} onClick={onSelectAllBridgeable}>
            全选可交付{bridgeableCount > BRIDGE_MAX_FILES ? `（前 ${BRIDGE_MAX_FILES}）` : ''}</button>}
      </div>}
    </div>}
    {filteredFiles.length === 0 ? <div className="lcw-placeholder" tabIndex={-1} ref={emptyRef}>
      <Check aria-hidden="true" /><strong>{files.length === 0 ? '当前工作树干净无未提交改动' : '该筛选下无变更文件'}</strong>
      {files.length === 0 && <><p>{aheadCount > 0
        ? `检测到当前分支有 ${aheadCount} 个尚未推送至上游的本地 Commit，可切换至提交时间线逐条复盘。`
        : '已在外部终端提交代码？可切换至「近期本地提交」检视历史 Diff 与安全评分。'}</p>
        <button type="button" className="lcw-btn lcw-small" onClick={onSwitchToCommits}><History size={13} aria-hidden="true" />查看近期本地提交</button></>}
    </div> : <ul className="lcw-file-list" ref={listRef} tabIndex={-1}>
      {filteredFiles.map((file, index) => {
        const slash = file.path.lastIndexOf('/');
        const baseName = file.path.slice(slash + 1);
        const checked = paths.includes(file.path);
        const limit = !checked && paths.length >= BRIDGE_MAX_FILES;
        const [symbol, kind] = fileKinds[file.kind];
        const diffNew = file.riskSummary?.diffNewCount ?? 0;
        const diffSev = file.riskSummary?.highestDiffSeverity ?? 'clean';
        const canStage = file.unstaged || file.kind === 'untracked';
        const canUnstage = file.staged;
        const canDiscard = file.unstaged || file.kind === 'untracked';
        const confirmingDiscard = confirmDiscardPath === file.path;
        return <li key={file.path} className="lcw-file-wrap">
          <div className="lcw-file" data-focused={path === file.path}>
            <label className="lcw-file-select"><input type="checkbox" aria-label={`选择 ${file.path} 纳入提交或桥接`}
              checked={checked} title={file.skipReason || (limit ? `每次最多选择 ${BRIDGE_MAX_FILES} 个文件` : undefined)}
              disabled={locked || !file.bridgeable || limit} onChange={() => onToggle(file.path)} /></label>
            <button type="button" className="lcw-file-open" data-file-path={file.path} onClick={() => onFocus(file.path)}
              disabled={locked} aria-pressed={path === file.path} aria-label={`检视 ${file.path}（${kind}）`} title={file.path}>
              <span className="lcw-kind" data-kind={file.kind} aria-hidden="true">{symbol}</span>
              <span className="lcw-filename"><span className="lcw-filename-row"><strong>{baseName}</strong>
                {issuePathSet.has(file.path) && <span className="lcw-stage-tag is-issue" title="挂起远端 Issue 关联目标文件">Issue 目标</span>}
                {!issuePathSet.has(file.path) && impactedPathSet.has(file.path) && <span className="lcw-stage-tag is-impact" title="位于本次变更依赖波及链">波及模块</span>}
                {file.staged && file.unstaged ? <span className="lcw-stage-tag is-mixed">部分暂存</span> : file.staged ? <span className="lcw-stage-tag is-staged">已暂存</span> : null}
                {diffNew > 0 && <span className={`lcw-risk-dot is-${diffSev}`} title={`本次改动新增 ${diffNew} 项静态风险`}>+{diffNew} 风险</span>}
              </span>{slash >= 0 && <small>{file.path.slice(0, slash + 1)}</small>}
                <span className="lcw-file-stats">{file.previousPath && <small>原 {file.previousPath}</small>}
                  {(file.additions !== undefined || file.deletions !== undefined) && <small className="lcw-stat-nums"><span className="lcw-added">+{file.additions ?? 0}</span>{' '}<span className="lcw-removed">−{file.deletions ?? 0}</span></small>}</span>
                {!file.bridgeable && <em>{file.skipReason || '此文件不可桥接'}</em>}
              </span>
            </button>
            {canMutateGit && <div className="lcw-file-ops" role="group" aria-label={`${baseName} 暂存与还原操作`}>
              {canStage && <button type="button" className="lcw-icon-op" disabled={locked} title={`暂存 ${file.path}`} aria-label={`暂存 ${file.path}`}
                onClick={() => void onGitAction({ action: 'stage-files', paths: [file.path] })}><Plus size={13} aria-hidden="true" /></button>}
              {canUnstage && <button type="button" className="lcw-icon-op" disabled={locked} title={`取消暂存 ${file.path}`} aria-label={`取消暂存 ${file.path}`}
                onClick={() => void onGitAction({ action: 'unstage-files', paths: [file.path] })}><Minus size={13} aria-hidden="true" /></button>}
              {canDiscard && <button type="button" className="lcw-icon-op is-danger" disabled={locked}
                title={file.kind === 'untracked' ? `移除未跟踪文件 ${file.path}` : `放弃 ${file.path} 的未暂存修改`} aria-label={file.kind === 'untracked' ? `移除未跟踪文件 ${file.path}` : `放弃 ${file.path} 的未暂存修改`}
                onClick={() => setConfirmDiscardPath(previous => previous === file.path ? null : file.path)}><RotateCcw size={12} aria-hidden="true" /></button>}
            </div>}
          </div>
          {confirmingDiscard && <div className="lcw-discard-confirm" role="alert"><span>{file.kind === 'untracked'
            ? `确认删除未跟踪新文件 ${baseName}？` : `确认丢弃 ${baseName} 的未暂存修改并还原？`}</span>
            <div className="lcw-discard-btns"><button type="button" className="lcw-btn lcw-small lcw-danger-btn" disabled={locked}
              onClick={() => void discard(file, index)}>确认丢弃</button>
              <button type="button" className="lcw-btn lcw-small" onClick={() => setConfirmDiscardPath(null)}>取消</button></div>
          </div>}
        </li>;
      })}
    </ul>}
    {files.length > 0 && <div className="lcw-actions lcw-file-foot-links">
      {path && <button className="lcw-btn lcw-small lcw-plain" disabled={locked} onClick={() => onFocus('')}>查看全部差异</button>}
      {onSendContextToChat && (
        <button type="button" className="lcw-btn lcw-small" disabled={locked} onClick={onSendContextToChat} title="携带当前工作树变更上下文打开智能体开发台">
          <MessageSquareCode size={12} aria-hidden="true" />进智能体台讨论
        </button>
      )}
      <Link href="/studio?zone=local" className="lcw-btn lcw-small lcw-plain" title="在 3D 架构与代码台查看当前工作树依赖爆炸半径">
        <Network size={12} aria-hidden="true" />3D 爆炸半径
      </Link>
    </div>}
  </aside>;
}
