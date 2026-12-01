'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Clock,
  Download,
  FileCode2,
  GitCommitHorizontal,
  GitCompareArrows,
  GitPullRequest,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type {
  LocalCommitInspection,
  LocalCommitLogEntry,
} from '@/contracts/zones';
import { isCliSnapshotWorkspace } from '@/contracts/zones';

const COMMITS_API = '/api/workbench/local/commits';

const commitKinds = {
  modified: ['M', '已修改'],
  added: ['A', '已添加'],
  deleted: ['D', '已删除'],
  renamed: ['R', '已重命名'],
} as const;

function formatCommitTime(iso: string) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return iso;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

type CommitPreviewActions = {
  renderDiff: (diff: string, truncated: boolean) => React.ReactNode;
  onDownloadPatch: (filename: string, patchContent: string, summary: string) => void;
  onPromoteCommit?: (commitSha: string, subject: string) => Promise<boolean>;
  promotingCommit?: boolean;
};

async function readHistory<T>(query: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${COMMITS_API}?${query}`, { cache: 'no-store', signal });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || '读取本地提交记录失败。');
  }
  return response.json();
}

export function CommitTimelineDeck({
  rootPath,
  mounted = true,
  ...props
}: CommitPreviewActions & {
  rootPath: string;
  headSha: string;
  mounted?: boolean;
}) {
  if (!mounted || !rootPath || isCliSnapshotWorkspace({ rootPath })) {
    return (
      <div className="lcw-card lcw-placeholder" role="status">
        <GitCommitHorizontal aria-hidden="true" />
        <strong>尚未挂载本机工作树</strong>
      </div>
    );
  }

  return <MountedCommitTimeline key={rootPath} {...props} />;
}

function MountedCommitTimeline({ headSha, ...previewActions }: CommitPreviewActions & { headSha: string }) {
  const [commits, setCommits] = useState<LocalCommitLogEntry[]>([]);
  const [selectedSha, setSelectedSha] = useState('');
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [listError, setListError] = useState('');
  const listRequest = useRef(0);
  const listController = useRef<AbortController | null>(null);

  const loadCommits = useCallback(async () => {
    listController.current?.abort();
    const controller = new AbortController();
    listController.current = controller;
    const sequence = ++listRequest.current;
    const isCurrent = () => !controller.signal.aborted && sequence === listRequest.current;
    setRefreshing(true);
    try {
      const { commits: list } = await readHistory<{ commits: LocalCommitLogEntry[] }>('limit=15', controller.signal);
      if (!isCurrent()) return;
      if (!Array.isArray(list)) throw new Error('服务未返回有效的提交列表。');
      setCommits(list);
      setSelectedSha(prev => list.some(c => c.sha === prev) ? prev : list[0]?.sha ?? '');
      setListError('');
    } catch (cause) {
      if (isCurrent()) setListError(cause instanceof Error ? cause.message : '读取近期本地提交失败。');
    } finally {
      if (isCurrent()) {
        setHasLoadedOnce(true);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadCommits();
    return () => listController.current?.abort();
  }, [loadCommits, headSha]);

  if (!hasLoadedOnce) {
    return (
      <div className="lcw-card lcw-placeholder" role="status">
        <GitCommitHorizontal aria-hidden="true" />
        <strong>正在读取本地近期提交记录…</strong>
      </div>
    );
  }

  const unpushedCount = commits.filter(c => c.unpushed).length;

  return (
    <div className="lcw-card lcw-inspector lcw-commit-inspector" aria-label="本地近期提交复盘舱">
      <aside className="lcw-files lcw-commit-list-pane" aria-label="本地提交时间线">
        <div className="lcw-section-head">
          <div>
            <h2>近期本地提交</h2>
            <span className="lcw-count">{commits.length}</span>
            {unpushedCount > 0 && (
              <span className="lcw-badge" data-tone="warning" title="领先远端上游分支尚未 git push 的本地提交">
                <ArrowUp size={11} aria-hidden="true" />{unpushedCount} 待推送
              </span>
            )}
          </div>
          <button
            type="button"
            className="lcw-btn lcw-small lcw-plain"
            aria-label="刷新本地提交历史"
            title="刷新本地提交历史"
            aria-disabled={refreshing}
            aria-busy={refreshing}
            onClick={() => { if (!refreshing) void loadCommits(); }}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {refreshing ? '刷新中…' : listError ? '重试读取' : null}
          </button>
        </div>

        {listError && <p className="lcw-notice" data-tone="error" role="alert">{listError}</p>}
        <ul className="lcw-file-list lcw-commit-timeline">
          {commits.map(commit => (
            <li key={commit.sha} className="lcw-file lcw-commit-item" data-focused={commit.sha === selectedSha}>
              <button
                type="button"
                className="lcw-file-open lcw-commit-open"
                aria-pressed={commit.sha === selectedSha}
                onClick={() => setSelectedSha(commit.sha)}
              >
                <span className="lcw-filename">
                  <span className="lcw-filename-row">
                    <strong>{commit.subject || '(无标题提交)'}</strong>
                  </span>
                  <span className="lcw-commit-subrow">
                    <code>{commit.shortSha}</code>
                    {commit.unpushed && <span className="lcw-stage-tag is-staged">待推送</span>}
                    <small><Clock size={11} aria-hidden="true" />{formatCommitTime(commit.committedAt)}</small>
                  </span>
                  <span className="lcw-file-stats">
                    <small>{commit.authorName}</small>
                    <small>{commit.filesChanged} 文件</small>
                    <small className="lcw-stat-nums">
                      <span className="lcw-added">+{commit.additions}</span>{' '}
                      <span className="lcw-removed">−{commit.deletions}</span>
                    </small>
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      {selectedSha ? (
        <CommitDetail key={selectedSha} sha={selectedSha} {...previewActions} />
      ) : !listError && (
        <section className="lcw-preview lcw-placeholder">
          <GitCommitHorizontal aria-hidden="true" />
          <strong>当前仓库尚无历史提交（Unborn HEAD）</strong>
          <p>完成首次受控本地提交后，可在此复盘每次 Commit 的代码差异、未推送状态与增量安全评分。</p>
        </section>
      )}
    </div>
  );
}

function CommitDetail({ sha, renderDiff, onDownloadPatch, onPromoteCommit, promotingCommit }: CommitPreviewActions & { sha: string }) {
  const [inspection, setInspection] = useState<LocalCommitInspection | null>(null);
  const [detailError, setDetailError] = useState('');
  const [detailRetryNonce, setDetailRetryNonce] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function loadDetail() {
      setDetailError('');
      try {
        const res = await readHistory<{ inspection: LocalCommitInspection | null }>(
          `sha=${encodeURIComponent(sha)}`, controller.signal,
        );
        if (controller.signal.aborted) return;
        if (!res.inspection) throw new Error('无法读取该提交详情。');
        setInspection(res.inspection);
      } catch (cause) {
        if (!controller.signal.aborted) {
          setDetailError(cause instanceof Error ? cause.message : '无法读取该提交详情。');
        }
      }
    }
    void loadDetail();
    return () => controller.abort();
  }, [sha, detailRetryNonce]);

  return (
    <section className="lcw-preview" aria-label="单次本地提交深度复盘" aria-busy={!inspection && !detailError}>
      {detailError ? (
        <div className="lcw-placeholder" data-tone="error" role="alert">
          <strong>{detailError}</strong>
          <button type="button" className="lcw-btn lcw-small" onClick={() => setDetailRetryNonce(nonce => nonce + 1)}>
            <RefreshCw size={13} aria-hidden="true" />重试读取详情
          </button>
        </div>
      ) : !inspection ? (
        <div className="lcw-placeholder" role="status">
          <GitCompareArrows aria-hidden="true" />
          <strong>正在解析提交差异与增量安检…</strong>
        </div>
      ) : (
        <>
          <div className="lcw-commit-detail-head">
            <div className="lcw-commit-detail-title">
              <h3>{inspection.commit.subject}</h3>
              {inspection.commit.body && <pre className="lcw-commit-body">{inspection.commit.body}</pre>}
              <div className="lcw-commit-meta-chips">
                <span className="lcw-badge">SHA: {inspection.commit.shortSha}</span>
                <span className="lcw-badge">{inspection.commit.authorName}</span>
                {inspection.commit.unpushed && (
                  <span className="lcw-badge" data-tone="warning">领先远端 · 尚未 Push</span>
                )}
                <span className="lcw-badge" data-tone={inspection.security.passed ? 'success' : 'warning'}>
                  <ShieldCheck size={12} aria-hidden="true" />
                  增量安检 {inspection.security.score} / 100
                  {inspection.security.findings.length > 0 ? ` (${inspection.security.findings.length} 项提示)` : ''}
                </span>
              </div>
            </div>
            <div className="lcw-command-btns">
              {onPromoteCommit && inspection.files.length > 0 && (
                <button
                  type="button"
                  className="lcw-btn lcw-small lcw-primary"
                  disabled={promotingCommit}
                  onClick={() => void onPromoteCommit(inspection.commit.sha, inspection.commit.subject)}
                >
                  <GitPullRequest size={13} aria-hidden="true" />
                  {promotingCommit ? '正在推送至远端草稿箱…' : '推送此提交至远端草稿箱'}
                </button>
              )}
              {inspection.patch && (
                <button
                  type="button"
                  className="lcw-btn lcw-small"
                  onClick={() =>
                    onDownloadPatch(
                      `commit-${inspection.commit.shortSha}.patch`,
                      inspection.patch,
                      `已导出提交 ${inspection.commit.shortSha} 的标准 format-patch 补丁包。`,
                    )
                  }
                >
                  <Download size={13} aria-hidden="true" />导出此提交 .patch
                </button>
              )}
            </div>
          </div>

          {inspection.files.length > 0 && (
            <div className="lcw-commit-files-strip" aria-label="本次提交变更文件">
              {inspection.files.slice(0, 12).map(file => {
                const [sym] = commitKinds[file.kind];
                return (
                  <span key={file.path} className="lcw-commit-file-pill" title={file.path}>
                    <span className="lcw-kind" data-kind={file.kind}>{sym}</span>
                    <FileCode2 size={12} aria-hidden="true" />
                    <code>{file.path}</code>
                    <small className="lcw-added">+{file.additions}</small>
                    <small className="lcw-removed">−{file.deletions}</small>
                  </span>
                );
              })}
              {inspection.files.length > 12 && (
                <small className="lcw-commit-more">等共 {inspection.files.length} 个文件</small>
              )}
            </div>
          )}

          {renderDiff(inspection.diff, inspection.diffTruncated)}
        </>
      )}
    </section>
  );
}
