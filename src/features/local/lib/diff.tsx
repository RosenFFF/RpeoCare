'use client';

import { useMemo, useState } from 'react';
import { GitCompareArrows, Minus, Plus, RotateCcw } from 'lucide-react';

export const fileKinds = {
  modified: ['M', '已修改'], added: ['A', '已添加'], deleted: ['D', '已删除'],
  renamed: ['R', '已重命名'], untracked: ['?', '未跟踪'],
} as const;
export const severities = { high: ['高风险', 'error'], medium: ['中风险', 'warning'], low: ['低风险', 'info'] } as const;

export function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : '请求失败，请重试。';
}

export function inferRunnerCommandForTestFile(testFile: string): string {
  const clean = testFile.replace(/\\/g, '/');
  if (/\.(?:mjs|cjs|js)$/i.test(clean)) return `node --test ${clean}`;
  if (/\.(?:[cm]?tsx?)$/i.test(clean)) return `npx tsx --test ${clean}`;
  if (/\.py$/i.test(clean)) return `pytest ${clean}`;
  if (/_test\.go$/i.test(clean)) {
    const slash = clean.lastIndexOf('/');
    return slash > 0 ? `go test ./${clean.slice(0, slash)}` : 'go test .';
  }
  if (/\.rs$/i.test(clean)) return 'cargo test';
  return `node --test ${clean}`;
}

export function copyViaSelection(value: string) {
  const previousFocus = document.activeElement;
  const text = document.createElement('textarea');
  text.className = 'lcw-copy-buffer';
  text.value = value;
  text.readOnly = true;
  text.tabIndex = -1;
  document.body.append(text);
  try {
    text.focus({ preventScroll: true });
    text.select();
    return document.execCommand('copy');
  } finally {
    text.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
  }
}

export function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/x-patch;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export interface ParsedDiffRow {
  type: 'meta' | 'hunk' | 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  /** 若为 hunk 行，记录该 hunk 在当前 diff 中的 0-based 序号 */
  hunkIndex?: number;
}

export interface UnifiedDiffHunkActionConfig {
  mode: 'unstaged' | 'staged';
  busy?: boolean;
  onStageHunk?: (hunkPatch: string) => void;
  onUnstageHunk?: (hunkPatch: string) => void;
  onDiscardHunk?: (hunkPatch: string) => void;
}

/** 从单文件 Unified Diff 文本中按序提取每个 @@ 差异块的独立补丁文本。 */
export function extractDiffHunks(diff: string): string[] {
  if (!diff) return [];
  const lines = diff.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const hunks: string[] = [];
  let current: string[] | null = null;
  let oldCursor = 0;
  let newCursor = 0;
  let oldEnd = 0;
  let newEnd = 0;

  const flush = () => {
    if (current && current.length >= 2) {
      hunks.push(`${current.join('\n')}\n`);
    }
    current = null;
  };

  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      flush();
      oldCursor = Number(hunk[1]);
      newCursor = Number(hunk[3]);
      oldEnd = oldCursor + Number(hunk[2] ?? 1);
      newEnd = newCursor + Number(hunk[4] ?? 1);
      current = [line];
    } else if (current) {
      if (line.startsWith('+') && newCursor < newEnd) {
        newCursor += 1;
        current.push(line);
      } else if (line.startsWith('-') && oldCursor < oldEnd) {
        oldCursor += 1;
        current.push(line);
      } else if ((line.startsWith(' ') || line === '') && oldCursor < oldEnd && newCursor < newEnd) {
        oldCursor += 1;
        newCursor += 1;
        current.push(line === '' ? ' ' : line);
      } else if (line.startsWith('\\ No newline at end of file')) {
        current.push(line);
      } else {
        flush();
      }
    }
  }
  flush();
  return hunks;
}

/** 根据差异块声明的行数识别文件头，保留内容恰好以 --- 或 +++ 开头的源码行。 */
export function parseUnifiedDiffRows(diff: string): ParsedDiffRow[] {
  if (!diff) return [];
  const lines = diff.replace(/\r?\n$/, '').split(/\r?\n/);
  const rows: ParsedDiffRow[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let oldEnd = 0;
  let newEnd = 0;
  let hunkCount = 0;

  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldCursor = Number(hunk[1]);
      newCursor = Number(hunk[3]);
      oldEnd = oldCursor + Number(hunk[2] ?? 1);
      newEnd = newCursor + Number(hunk[4] ?? 1);
      rows.push({ type: 'hunk', oldLine: null, newLine: null, text: line, hunkIndex: hunkCount++ });
    } else if (newCursor < newEnd && line.startsWith('+')) {
      rows.push({ type: 'add', oldLine: null, newLine: newCursor++, text: line });
    } else if (oldCursor < oldEnd && line.startsWith('-')) {
      rows.push({ type: 'del', oldLine: oldCursor++, newLine: null, text: line });
    } else if (oldCursor < oldEnd && newCursor < newEnd && (line.startsWith(' ') || line === '')) {
      rows.push({ type: 'context', oldLine: oldCursor++, newLine: newCursor++, text: line });
    } else {
      rows.push({ type: 'meta', oldLine: null, newLine: null, text: line });
    }
  }
  return rows;
}

export function UnifiedDiff({
  diff,
  truncated,
  rows: parsedRows,
  hunkActions,
}: {
  diff: string;
  truncated: boolean;
  /** 文件摘要已经解析过相同差异时，表格直接复用这些行。 */
  rows?: ParsedDiffRow[];
  /** 可选的单文件 Hunk 级精细暂存/撤回/放弃操作回调 */
  hunkActions?: UnifiedDiffHunkActionConfig;
}) {
  const [visibleRows, setVisibleRows] = useState(600);
  const [confirmDiscardIdx, setConfirmDiscardIdx] = useState<number | null>(null);
  const rows = useMemo(() => parsedRows ?? parseUnifiedDiffRows(diff), [diff, parsedRows]);
  const hunks = useMemo(() => (hunkActions ? extractDiffHunks(diff) : []), [diff, hunkActions]);

  if (!diff || !rows.length) {
    return <div className="lcw-placeholder"><GitCompareArrows aria-hidden="true" /><strong>暂无可展示的文本差异</strong></div>;
  }
  return <>
    {truncated && <p className="lcw-notice" data-tone="warning">差异较长，当前仅显示截取的预览。</p>}
    <div className="lcw-diff-dual-wrap" tabIndex={0} role="region" aria-label="Git Unified Diff 代码">
      <table className="lcw-diff-table">
        <tbody>
          {rows.slice(0, visibleRows).map((row, index) => {
            const hunkPatch = row.type === 'hunk' && row.hunkIndex !== undefined ? hunks[row.hunkIndex] : undefined;
            const showHunkOps = Boolean(hunkActions && hunkPatch);
            const confirmingDiscard = showHunkOps && confirmDiscardIdx === row.hunkIndex;

            return (
              <tr key={index} className="lcw-diff-tr" data-type={row.type}>
                <td className="lcw-diff-ln" aria-hidden="true">{row.oldLine ?? ''}</td>
                <td className="lcw-diff-ln" aria-hidden="true">{row.newLine ?? ''}</td>
                <td className="lcw-diff-code">
                  {showHunkOps ? (
                    <div className="lcw-hunk-head-row">
                      <code>{row.text}</code>
                      <div className="lcw-hunk-ops" role="group" aria-label={`差异块 ${(row.hunkIndex ?? 0) + 1} 操作`}>
                        {hunkActions?.mode === 'unstaged' && hunkActions.onStageHunk && (
                          <button
                            type="button"
                            className="lcw-hunk-btn"
                            disabled={hunkActions.busy}
                            onClick={() => hunkActions.onStageHunk?.(hunkPatch!)}
                          >
                            <Plus size={11} aria-hidden="true" />暂存此块
                          </button>
                        )}
                        {hunkActions?.mode === 'staged' && hunkActions.onUnstageHunk && (
                          <button
                            type="button"
                            className="lcw-hunk-btn"
                            disabled={hunkActions.busy}
                            onClick={() => hunkActions.onUnstageHunk?.(hunkPatch!)}
                          >
                            <Minus size={11} aria-hidden="true" />撤回此块
                          </button>
                        )}
                        {hunkActions?.mode === 'unstaged' && hunkActions.onDiscardHunk && (
                          confirmingDiscard ? (
                            <>
                              <button
                                type="button"
                                className="lcw-hunk-btn is-danger"
                                disabled={hunkActions.busy}
                                onClick={() => {
                                  setConfirmDiscardIdx(null);
                                  hunkActions.onDiscardHunk?.(hunkPatch!);
                                }}
                              >
                                确认放弃此块
                              </button>
                              <button
                                type="button"
                                className="lcw-hunk-btn"
                                onClick={() => setConfirmDiscardIdx(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="lcw-hunk-btn is-danger"
                              disabled={hunkActions.busy}
                              onClick={() => setConfirmDiscardIdx(row.hunkIndex ?? null)}
                            >
                              <RotateCcw size={11} aria-hidden="true" />放弃此块
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  ) : (
                    <code>{row.text}</code>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    {rows.length > visibleRows && <button className="lcw-btn lcw-small" onClick={() => setVisibleRows(count => count + 600)}>
      继续显示差异（已展示 {visibleRows} / {rows.length} 行）
    </button>}
  </>;
}
