'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Check,
  Copy,
  FileCode2,
  FlaskConical,
  GitFork,
  Save,
} from 'lucide-react';
import type {
  BlastRadiusReport,
  SecurityGuardFinding,
  SecurityGuardReport,
  StudioArtifact,
  StudioFileRiskSummary,
  StudioSandboxTestReport,
} from '@/contracts/studio';
import "./inline-review-stage.css";

export type ReviewRuleScope = 'all' | 'injection' | 'auth' | 'boundary';

export interface InlineReviewStageProps {
  selectedPath: string;
  fileLanguage?: string;
  fileContent: string;
  loadingFile: boolean;
  running: boolean;
  fileRisks?: StudioFileRiskSummary[];
  patchedFiles?: string[];
  ignoredIds?: ReadonlySet<string>;
  onToggleIgnore?: (findingId: string) => void;
  onClearIgnored?: () => void;
  securityReport: SecurityGuardReport | null;
  artifact: StudioArtifact | null;
  applyingPatch: boolean;
  savingDraft: boolean;
  patchedFilesCount: number;
  blastRadius?: BlastRadiusReport | null;
  sandboxReport?: StudioSandboxTestReport | null;
  runningSandbox?: boolean;
  onSelectFile: (filePath: string) => void;
  onRunScan: (promptOverride?: string) => void;
  onApplyPatch: (options: { targetPath?: string; content?: string; fixAll?: boolean }) => void;
  onRunSandbox?: () => void;
  onSwitchMode?: (mode: 'unit-tests' | 'api-docs' | 'architecture') => void;
  onSaveDraft: () => void;
  onNotify?: (msg: string) => void;
}

type SyntaxTokenKind = 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'punct';

interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

interface BlockLexState {
  mode: 'none' | 'c-block' | 'py-double' | 'py-single';
}

interface UnifiedDiffLine {
  kind: 'ctx' | 'del' | 'add';
  oldLine?: number;
  newLine?: number;
  text: string;
}

const RULE_SCOPE_PROMPTS: Record<ReviewRuleScope, { label: string; prompt: string }> = {
  all: {
    label: '全部规则',
    prompt: '检查当前文件与关联模块的安全漏洞、未限流参数及异常处理缺陷，定位真实行号并给出修复代码。',
  },
  injection: {
    label: '注入与转义',
    prompt: '重点排查 SQL 字符串拼接、XSS 未转义输出、命令注入与 Prompt 注入风险，给出最小修复补丁。',
  },
  auth: {
    label: '鉴权与密钥',
    prompt: '检查接口路由鉴权遗漏、越权数据访问及硬编码密钥风险，定位行号并给出修复代码。',
  },
  boundary: {
    label: '分页与边界',
    prompt: '排查查询未限制 pageSize 上限、空值未校验、异步异常吞没与竞态问题，给出最小修复代码。',
  },
};

const SYNTAX_KEYWORDS = new Set<string>([
  'export', 'import', 'from', 'as', 'default', 'function', 'async', 'await',
  'const', 'let', 'var', 'return', 'if', 'else', 'elif', 'switch', 'case',
  'break', 'continue', 'for', 'while', 'try', 'catch', 'finally', 'throw',
  'raise', 'new', 'this', 'interface', 'type', 'class', 'def', 'with', 'in',
  'of', 'typeof', 'true', 'false', 'null', 'undefined', 'None', 'True', 'False',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE',
]);

const SYNTAX_PUNCT = new Set<string>([
  '(', ')', '[', ']', '{', '}', '<', '>', ';', ':', ',', '.', '=', '+', '-', '*', '/', '|', '&', '!', '?',
]);

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function isSameOrSuffixPath(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const na = normalizePath(a);
  const nb = normalizePath(b);
  return Boolean(na && nb && (na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`)));
}

function cleanPreviewSnippet(raw?: string): string {
  if (!raw) return '';
  return raw.replace(/^L\d+\s*:\s*/i, '').trim();
}

function inferLanguage(path: string, explicit?: string): string {
  if (explicit) return explicit.toLowerCase();
  const lower = path.toLowerCase();
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.sql')) return 'sql';
  return 'typescript';
}

function isWordHead(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || ch === '_' || ch === '$';
}

function isWordBody(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isWordHead(ch) || (c >= 48 && c <= 57);
}

function isAsciiDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function tokenizeSourceLine(line: string, lang: string, blockState: BlockLexState): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const limit = Math.min(line.length, 480);
  const pyLike = lang.includes('py');
  const sqlLike = lang.includes('sql');
  let plainBuf = '';

  const flushPlain = () => {
    if (plainBuf) {
      tokens.push({ kind: 'plain', text: plainBuf });
      plainBuf = '';
    }
  };
  const push = (kind: SyntaxTokenKind, text: string) => {
    if (!text) return;
    if (kind === 'plain') {
      plainBuf += text;
    } else {
      flushPlain();
      tokens.push({ kind, text });
    }
  };

  let i = 0;
  while (i < limit) {
    if (blockState.mode === 'c-block') {
      const closeIdx = line.indexOf('*/', i);
      if (closeIdx === -1 || closeIdx >= limit) {
        push('comment', line.slice(i, limit));
        break;
      }
      push('comment', line.slice(i, closeIdx + 2));
      blockState.mode = 'none';
      i = closeIdx + 2;
      continue;
    }
    if (blockState.mode === 'py-double' || blockState.mode === 'py-single') {
      const quote = blockState.mode === 'py-double' ? '"""' : "'''";
      const closeIdx = line.indexOf(quote, i);
      if (closeIdx === -1 || closeIdx >= limit) {
        push('comment', line.slice(i, limit));
        break;
      }
      push('comment', line.slice(i, closeIdx + 3));
      blockState.mode = 'none';
      i = closeIdx + 3;
      continue;
    }

    const ch = line[i];
    const next = i + 1 < limit ? line[i + 1] : '';

    if (!pyLike && ch === '/' && next === '*') {
      const closeIdx = line.indexOf('*/', i + 2);
      if (closeIdx === -1 || closeIdx >= limit) {
        push('comment', line.slice(i, limit));
        blockState.mode = 'c-block';
        break;
      }
      push('comment', line.slice(i, closeIdx + 2));
      i = closeIdx + 2;
      continue;
    }

    if (
      (!pyLike && ch === '/' && next === '/') ||
      (pyLike && ch === '#') ||
      (sqlLike && ch === '-' && next === '-')
    ) {
      push('comment', line.slice(i, limit));
      break;
    }

    if (pyLike && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      const quote = line.startsWith('"""', i) ? '"""' : "'''";
      const closeIdx = line.indexOf(quote, i + 3);
      if (closeIdx === -1 || closeIdx >= limit) {
        push('comment', line.slice(i, limit));
        blockState.mode = quote === '"""' ? 'py-double' : 'py-single';
        break;
      }
      push('comment', line.slice(i, closeIdx + 3));
      i = closeIdx + 3;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      let end = i + 1;
      while (end < limit) {
        if (line[end] === '\\') {
          end += 2;
          continue;
        }
        if (line[end] === ch) {
          end += 1;
          break;
        }
        end += 1;
      }
      push('string', line.slice(i, Math.min(end, limit)));
      i = Math.min(end, limit);
      continue;
    }

    if (isWordHead(ch)) {
      let end = i + 1;
      while (end < limit && isWordBody(line[end])) end += 1;
      const word = line.slice(i, end);
      push(SYNTAX_KEYWORDS.has(word) ? 'keyword' : 'plain', word);
      i = end;
      continue;
    }

    if (isAsciiDigit(ch)) {
      let end = i + 1;
      while (end < limit && (isAsciiDigit(line[end]) || line[end] === '.')) end += 1;
      push('number', line.slice(i, end));
      i = end;
      continue;
    }

    if (SYNTAX_PUNCT.has(ch)) {
      push('punct', ch);
      i += 1;
      continue;
    }

    push('plain', ch);
    i += 1;
  }

  if (line.length > limit) push('plain', line.slice(limit));
  flushPlain();
  return tokens;
}

function renderTokens(tokens: SyntaxToken[]) {
  if (tokens.length === 0) return '\u00A0';
  return tokens.map((tok, idx) => {
    if (tok.kind === 'plain') return <Fragment key={idx}>{tok.text}</Fragment>;
    return (
      <span key={idx} className={`crv-tok-${tok.kind}`}>
        {tok.text}
      </span>
    );
  });
}

function buildUnifiedDiffLines(beforeText: string, afterText: string): UnifiedDiffLine[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n');
  const b = afterText.replace(/\r\n/g, '\n').split('\n');
  const m = a.length;
  const n = b.length;

  if (m * n > 90_000) {
    return [
      ...a.map((text, idx) => ({ kind: 'del' as const, oldLine: idx + 1, text })),
      ...b.map((text, idx) => ({ kind: 'add' as const, newLine: idx + 1, text })),
    ];
  }

  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out: UnifiedDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'ctx', oldLine: i + 1, newLine: j + 1, text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: 'del', oldLine: i + 1, text: a[i] });
      i += 1;
    } else {
      out.push({ kind: 'add', newLine: j + 1, text: b[j] });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: 'del', oldLine: i + 1, text: a[i] });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: 'add', newLine: j + 1, text: b[j] });
    j += 1;
  }
  return out;
}

export function InlineReviewStage({
  selectedPath,
  fileLanguage,
  fileContent,
  loadingFile,
  running,
  fileRisks = [],
  patchedFiles = [],
  ignoredIds,
  onToggleIgnore,
  onClearIgnored,
  securityReport,
  artifact,
  applyingPatch,
  savingDraft,
  patchedFilesCount,
  sandboxReport = null,
  runningSandbox = false,
  onRunScan,
  onApplyPatch,
  onRunSandbox,
  onSwitchMode,
  onSaveDraft,
  onNotify,
}: InlineReviewStageProps) {
  const [ruleScope, setRuleScope] = useState<ReviewRuleScope>('all');
  const [viewKind, setViewKind] = useState<'inline' | 'diff'>('inline');
  const [copiedSource, setCopiedSource] = useState(false);

  const firstIssueRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const hasPatchedDiffForCurrent = Boolean(
    artifact?.patchedCode &&
      (!artifact.patchedFilePath || isSameOrSuffixPath(artifact.patchedFilePath, selectedPath)),
  );

  // 切换文件且无可用新补丁时自动回到行内标注视图
  const effectiveViewKind = hasPatchedDiffForCurrent ? viewKind : 'inline';

  const lang = useMemo(
    () => inferLanguage(selectedPath, fileLanguage),
    [selectedPath, fileLanguage],
  );

  const tokenizedLines = useMemo(() => {
    if (!fileContent) return [];
    const rawLines = fileContent.replace(/\r\n/g, '\n').split('\n');
    const state: BlockLexState = { mode: 'none' };
    return rawLines.map((raw) => ({
      raw,
      tokens: tokenizeSourceLine(raw, lang, state),
    }));
  }, [fileContent, lang]);

  const unifiedDiffLines = useMemo(() => {
    if (!hasPatchedDiffForCurrent || !artifact?.patchedCode) return [];
    return buildUnifiedDiffLines(fileContent, artifact.patchedCode);
  }, [artifact?.patchedCode, fileContent, hasPatchedDiffForCurrent]);

  // 计算当前文件的行内待处理问题（过滤掉用户手动忽略的项）
  const { inlineByLine, firstIssueLine, activeTotalIssues } = useMemo(() => {
    const byLine = new Map<number, SecurityGuardFinding[]>();
    let earliestLine: number | null = null;

    const pushLine = (lineNo: number, finding: SecurityGuardFinding) => {
      if (ignoredIds?.has(finding.id)) return;
      const list = byLine.get(lineNo) ?? [];
      list.push(finding);
      byLine.set(lineNo, list);
      if (earliestLine === null || lineNo < earliestLine) {
        earliestLine = lineNo;
      }
    };

    if (!securityReport) {
      const isAlreadyPatched = patchedFiles.some((p) => isSameOrSuffixPath(p, selectedPath));
      if (!isAlreadyPatched && selectedPath && tokenizedLines.length > 0 && !loadingFile) {
        const preRisk = fileRisks.find(
          (r) =>
            isSameOrSuffixPath(r.path, selectedPath) &&
            r.highestSeverity !== 'clean' &&
            r.issueCount > 0,
        );
        if (preRisk) {
          const lineNo = Math.min(Math.max(1, preRisk.line ?? 1), tokenizedLines.length);
          pushLine(lineNo, {
            id: `prerisk-${selectedPath}`,
            severity: preRisk.highestSeverity === 'clean' ? 'low' : preRisk.highestSeverity,
            rule: preRisk.topRule || '静态规则检查',
            message: preRisk.topMessage || '存在输入校验或边界遗漏',
            filePath: selectedPath,
            line: lineNo,
            linePreview: tokenizedLines[lineNo - 1]?.raw.trim(),
            suggestion: '',
          });
        }
      }
      const preTotal = fileRisks.reduce((sum, r) => {
        if (patchedFiles.some((p) => isSameOrSuffixPath(p, r.path))) return sum;
        if (ignoredIds?.has(`prerisk-${r.path}`)) return sum;
        return sum + (r.issueCount || 0);
      }, 0);
      return { inlineByLine: byLine, firstIssueLine: earliestLine, activeTotalIssues: preTotal };
    }

    const activeReportFindings = securityReport.findings.filter((f) => !ignoredIds?.has(f.id));
    for (const finding of activeReportFindings) {
      const snippet = cleanPreviewSnippet(finding.linePreview);
      const matchesCurrent =
        Boolean(selectedPath) &&
        (!finding.filePath || isSameOrSuffixPath(finding.filePath, selectedPath));
      if (!matchesCurrent || tokenizedLines.length === 0 || loadingFile) continue;

      let matchedLine: number | null = null;
      if (
        typeof finding.line === 'number' &&
        finding.line >= 1 &&
        finding.line <= tokenizedLines.length
      ) {
        matchedLine = finding.line;
      } else if (snippet.length >= 5) {
        const idx = tokenizedLines.findIndex((item) => item.raw.includes(snippet));
        if (idx !== -1) matchedLine = idx + 1;
      }
      pushLine(matchedLine ?? 1, finding);
    }

    return {
      inlineByLine: byLine,
      firstIssueLine: earliestLine,
      activeTotalIssues: activeReportFindings.length,
    };
  }, [fileRisks, ignoredIds, loadingFile, patchedFiles, securityReport, selectedPath, tokenizedLines]);

  const scrollToFirstIssue = useCallback(() => {
    if (!firstIssueRef.current) return;
    const prefersReduced =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    firstIssueRef.current.scrollIntoView({
      behavior: prefersReduced ? 'auto' : 'smooth',
      block: 'center',
    });
  }, []);

  useEffect(() => {
    if (!loadingFile && firstIssueLine !== null && effectiveViewKind === 'inline') {
      const timer = setTimeout(scrollToFirstIssue, 50);
      return () => clearTimeout(timer);
    }
  }, [effectiveViewKind, firstIssueLine, loadingFile, scrollToFirstIssue, selectedPath]);

  const currentFileIssueCount = Array.from(inlineByLine.values()).reduce(
    (sum, list) => sum + list.length,
    0,
  );
  const ignoredCount = ignoredIds?.size ?? 0;
  const noPendingIssues = Boolean(
    (securityReport && activeTotalIssues === 0) ||
      (patchedFilesCount > 0 && activeTotalIssues === 0),
  );

  function handleCopyCode() {
    if (!fileContent || typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(fileContent).then(() => {
      setCopiedSource(true);
      onNotify?.(`已复制 ${selectedPath}`);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedSource(false), 1500);
    });
  }

  return (
    <div className="crv-root">
      <div className="crv-toolbar">
        <div className="crv-toolbar-left">
          <span className="crv-filepath" title={selectedPath}>
            <FileCode2 size={15} aria-hidden="true" />
            <span>{selectedPath || '未选择文件'}</span>
          </span>

          {hasPatchedDiffForCurrent && (
            <div className="crv-seg" role="tablist" aria-label="代码对比视图">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveViewKind === 'inline'}
                className={effectiveViewKind === 'inline' ? 'is-active' : ''}
                onClick={() => setViewKind('inline')}
              >
                行内标注
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveViewKind === 'diff'}
                className={effectiveViewKind === 'diff' ? 'is-active' : ''}
                onClick={() => setViewKind('diff')}
              >
                完整 Diff
              </button>
            </div>
          )}

          {currentFileIssueCount > 0 && effectiveViewKind === 'inline' && (
            <button
              type="button"
              className="crv-text-btn"
              onClick={scrollToFirstIssue}
            >
              <ArrowDown size={13} aria-hidden="true" />
              定位问题行（{currentFileIssueCount} 项）
            </button>
          )}

          {noPendingIssues && (
            <span className="crv-status-text">
              待处理问题 0 项
            </span>
          )}

          {ignoredCount > 0 && onClearIgnored && (
            <button type="button" className="crv-text-btn" onClick={onClearIgnored}>
              恢复已忽略 ({ignoredCount})
            </button>
          )}

          {sandboxReport && (
            <span
              className={`crv-status-text ${sandboxReport.failed === 0 ? 'is-ok' : 'is-warn'}`}
            >
              静态规则通过 {sandboxReport.passed}/{sandboxReport.total}
            </span>
          )}
        </div>

        <div className="crv-toolbar-right">
          <select
            className="crv-select"
            aria-label="审查规则范围"
            value={ruleScope}
            onChange={(e) => setRuleScope(e.target.value as ReviewRuleScope)}
          >
            {(Object.keys(RULE_SCOPE_PROMPTS) as ReviewRuleScope[]).map((key) => (
              <option key={key} value={key}>
                {RULE_SCOPE_PROMPTS[key].label}
              </option>
            ))}
          </select>

          <button
            type="button"
            className={`crv-action-btn ${!securityReport && activeTotalIssues > 0 ? 'is-primary' : ''}`}
            disabled={running}
            onClick={() => onRunScan(RULE_SCOPE_PROMPTS[ruleScope].prompt)}
          >
            {running ? '检查中…' : '检查代码'}
          </button>

          {activeTotalIssues > 0 && (
            <button
              type="button"
              className="crv-action-btn is-primary"
              disabled={applyingPatch}
              onClick={() => onApplyPatch({ fixAll: true })}
            >
              {applyingPatch ? '应用中…' : '应用全部补丁'}
            </button>
          )}

          {onRunSandbox && selectedPath && (
            <button
              type="button"
              className="crv-action-btn"
              disabled={runningSandbox || applyingPatch}
              onClick={onRunSandbox}
            >
              <FlaskConical size={13} aria-hidden="true" />
              {runningSandbox ? '扫描中…' : '静态扫描'}
            </button>
          )}

          {artifact && (
            <button
              type="button"
              className="crv-text-btn"
              disabled={savingDraft}
              onClick={onSaveDraft}
            >
              <Save size={13} aria-hidden="true" />
              {savingDraft ? '保存中…' : '保存草稿'}
            </button>
          )}

          {onSwitchMode && (
            <button
              type="button"
              className="crv-text-btn"
              onClick={() => onSwitchMode('architecture')}
              title="在架构与依赖图中查看该文件的调用链"
            >
              <GitFork size={13} aria-hidden="true" />
              依赖图
            </button>
          )}

          {selectedPath && fileContent && (
            <button
              type="button"
              className="crv-text-btn"
              onClick={handleCopyCode}
              aria-label="复制源码"
              title="复制源码"
            >
              {copiedSource ? <Check size={13} /> : <Copy size={13} />}
            </button>
          )}
        </div>
      </div>

      <div
        className="crv-viewport"
        role="region"
        aria-label={selectedPath ? `${selectedPath} 源码审查画布` : '源码审查画布'}
      >
        {loadingFile ? (
          <div className="crv-empty">正在读取文件…</div>
        ) : effectiveViewKind === 'diff' && unifiedDiffLines.length > 0 ? (
          <div>
            {unifiedDiffLines.map((row, idx) => (
              <div
                key={idx}
                className={`crv-row ${
                  row.kind === 'del' ? 'diff-del' : row.kind === 'add' ? 'diff-add' : ''
                }`}
              >
                <span className="crv-gutter-dual">
                  <span>{row.oldLine ?? ''}</span>
                  <span>{row.newLine ?? ''}</span>
                </span>
                <span className="crv-diff-sign">
                  {row.kind === 'del' ? '-' : row.kind === 'add' ? '+' : ' '}
                </span>
                <span className="crv-code">{row.text || '\u00A0'}</span>
              </div>
            ))}
          </div>
        ) : selectedPath && tokenizedLines.length > 0 ? (
          <div>
            {tokenizedLines.map((lineObj, idx) => {
              const lineNo = idx + 1;
              const rowFindings = inlineByLine.get(lineNo);
              const topSev = rowFindings?.[0]?.severity;
              const isFirst = firstIssueLine === lineNo;

              return (
                <Fragment key={lineNo}>
                  <div className={`crv-row ${topSev ? `has-${topSev}` : ''}`}>
                    <span className="crv-gutter">{lineNo}</span>
                    <span className="crv-code">{renderTokens(lineObj.tokens)}</span>
                  </div>

                  {rowFindings && rowFindings.length > 0 && (
                    <div ref={isFirst ? firstIssueRef : undefined}>
                      {rowFindings.map((finding) => {
                        const rawCode =
                          cleanPreviewSnippet(finding.linePreview) || lineObj.raw.trim();
                        const fixCode = finding.fixPreview;
                        const sevText =
                          finding.severity === 'high'
                            ? '高危'
                            : finding.severity === 'medium'
                              ? '中危'
                              : '提示';
                        const patchTarget = finding.filePath || selectedPath;

                        return (
                          <div
                            key={finding.id}
                            className={`crv-inline-note sev-${finding.severity}`}
                          >
                            <div className="crv-note-bar">
                              <div className="crv-note-title">
                                <span className="crv-sev-label">
                                  [{sevText} · {finding.rule}]
                                </span>
                                <span>{finding.message}</span>
                              </div>

                              <div className="crv-note-actions">
                                {patchTarget && (
                                  <button
                                    type="button"
                                    className="crv-mini-btn"
                                    disabled={applyingPatch}
                                    onClick={() => onApplyPatch({ targetPath: patchTarget })}
                                  >
                                    {applyingPatch ? '应用中…' : '应用此补丁'}
                                  </button>
                                )}
                                {onToggleIgnore && (
                                  <button
                                    type="button"
                                    className="crv-mini-btn is-ghost"
                                    onClick={() => onToggleIgnore(finding.id)}
                                  >
                                    忽略
                                  </button>
                                )}
                              </div>
                            </div>

                            {fixCode && (
                              <div className="crv-inline-diff" role="group" aria-label="行内差异预览">
                                {rawCode && (
                                  <div className="crv-diff-line is-del">
                                    <span className="crv-diff-sign">-</span>
                                    <span>{rawCode}</span>
                                  </div>
                                )}
                                <div className="crv-diff-line is-add">
                                  <span className="crv-diff-sign">+</span>
                                  <span>{fixCode}</span>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Fragment>
              );
            })}
          </div>
        ) : (
          <div className="crv-empty">选择左侧源码文件查看检查结果。</div>
        )}
      </div>
    </div>
  );
}
