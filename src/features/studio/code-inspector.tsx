'use client';

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import { AlertTriangle, Check, Copy, FileCode2, Search, ShieldAlert, ShieldCheck } from 'lucide-react';
import "./code-inspector.css";

/**
 * 无障碍可拖拽双栏容器属性。
 */
export interface ResizableSplitPaneProps {
  /** 左侧工作区内容 */
  left: React.ReactNode;
  /** 右侧工作区内容 */
  right: React.ReactNode;
  /** 默认左侧占比百分比（0 - 100），默认 50 */
  defaultLeftPercent?: number;
  /** 左侧允许的最小占比百分比，默认 24 */
  minLeftPercent?: number;
  /** 左侧允许的最大占比百分比，默认 76 */
  maxLeftPercent?: number;
  /** 分割条无障碍标签，默认“调整工作区栏宽” */
  dividerLabel?: string;
  /** 外部附加类名 */
  className?: string;
}

/**
 * 源码检视器中的 RAG 命中行区间。
 */
export interface CodeHighlightRange {
  /** 起始行号（1-based） */
  startLine: number;
  /** 结束行号（1-based） */
  endLine: number;
  /** 混合检索置信度分数 */
  score?: number;
}

/**
 * 源码检视器中展示的安全合规与幻觉审计批注。
 */
export interface CodeAuditFinding {
  /** 命中的文件路径 */
  filePath: string;
  /** 关联行号（1-based，省略时视为文件级批注） */
  line?: number;
  /** 风险等级 */
  severity: 'high' | 'medium' | 'low';
  /** 触发的规则名称 */
  ruleName: string;
  /** 修复或加固建议 */
  suggestion?: string;
}

/**
 * 源码检视器属性。
 */
export interface CodeInspectorProps {
  /** 当前展示的文件路径 */
  path: string;
  /** 显式指定的编程语言标识 */
  language?: string;
  /** 文件源码内容 */
  content: string;
  /** 内容是否因体积较大而被截断 */
  truncated?: boolean;
  /** 需要叠加 RAG 轨道高亮的行区间列表 */
  highlightRanges?: CodeHighlightRange[];
  /** 需要映射展示的安全审阅发现列表 */
  findings?: CodeAuditFinding[];
  /** 点击复制按钮成功后的回调 */
  onCopy?: (text: string) => void;
  /** 外部附加类名 */
  className?: string;
}

type TokenKind = 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'punct';

interface CodeToken {
  kind: TokenKind;
  text: string;
}

interface BlockCommentState {
  mode: 'none' | 'c-block' | 'py-triple-double' | 'py-triple-single';
}

const KEYWORDS = new Set<string>([
  'export',
  'import',
  'from',
  'as',
  'default',
  'function',
  'async',
  'await',
  'const',
  'let',
  'var',
  'return',
  'if',
  'else',
  'elif',
  'switch',
  'case',
  'break',
  'continue',
  'for',
  'while',
  'do',
  'try',
  'catch',
  'finally',
  'throw',
  'raise',
  'new',
  'this',
  'super',
  'interface',
  'type',
  'enum',
  'implements',
  'extends',
  'class',
  'def',
  'lambda',
  'pass',
  'with',
  'yield',
  'in',
  'of',
  'is',
  'not',
  'and',
  'or',
  'typeof',
  'keyof',
  'readonly',
  'public',
  'private',
  'protected',
  'static',
  'true',
  'false',
  'null',
  'undefined',
  'None',
  'True',
  'False',
  'void',
  'never',
  'unknown',
  'SELECT',
  'FROM',
  'WHERE',
  'INSERT',
  'UPDATE',
  'DELETE',
  'CREATE',
  'TABLE',
]);

const PUNCT_CHARS = new Set<string>(['(', ')', '[', ']', '{', '}', '<', '>', ';', ':', ',', '.', '=', '+', '-', '*', '/', '|', '&', '!', '?']);

function clampPercent(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeFilePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function isFindingForPath(findingPath: string, currentPath: string): boolean {
  const a = normalizeFilePath(findingPath);
  const b = normalizeFilePath(currentPath);
  if (!a || !b) return false;
  return a === b || b.endsWith(`/${a}`) || a.endsWith(`/${b}`);
}

function resolveLanguageLabel(path: string, explicit?: string): string {
  const candidate = (explicit ?? '').trim().toLowerCase();
  if (candidate) return candidate;
  const cleanPath = path.trim().toLowerCase();
  const dotIdx = cleanPath.lastIndexOf('.');
  if (dotIdx === -1) return 'text';
  const ext = cleanPath.slice(dotIdx + 1);
  const extMap: Record<string, string> = {
    ts: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    jsx: 'jsx',
    mjs: 'javascript',
    cjs: 'javascript',
    py: 'python',
    json: 'json',
    css: 'css',
    scss: 'scss',
    md: 'markdown',
    mdx: 'markdown',
    yml: 'yaml',
    yaml: 'yaml',
    sql: 'sql',
    sh: 'shell',
    bash: 'shell',
  };
  return extMap[ext] ?? ext;
}

function isPythonStyleLang(lang: string): boolean {
  return lang === 'python' || lang === 'py' || lang === 'yaml' || lang === 'yml' || lang === 'shell' || lang === 'sh' || lang === 'bash';
}

function isSqlLang(lang: string): boolean {
  return lang === 'sql';
}

function isWordStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isWordStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * 线性时间单行词汇扫描器（O(N) 指针推进，无正则表达式回溯风险）。
 * 配合跨行块注释状态机输出安全的 React Token 片段。
 */
function tokenizeLine(
  line: string,
  lang: string,
  state: BlockCommentState,
  maxScanLength: number,
): CodeToken[] {
  if (!line) return [];

  const tokens: CodeToken[] = [];
  let plainBuf = '';

  const flushPlain = () => {
    if (plainBuf) {
      tokens.push({ kind: 'plain', text: plainBuf });
      plainBuf = '';
    }
  };

  const pushToken = (kind: TokenKind, text: string) => {
    if (!text) return;
    if (kind === 'plain') {
      plainBuf += text;
      return;
    }
    flushPlain();
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind) {
      last.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  const scanLimit = Math.min(line.length, maxScanLength);
  const pyLike = isPythonStyleLang(lang);
  const sqlLike = isSqlLang(lang);
  let i = 0;

  while (i < scanLimit) {
    // 1. 延续跨行块注释或 Python 三引号注释
    if (state.mode === 'c-block') {
      const endIdx = line.indexOf('*/', i);
      if (endIdx === -1 || endIdx >= scanLimit) {
        pushToken('comment', line.slice(i, scanLimit));
        break;
      }
      pushToken('comment', line.slice(i, endIdx + 2));
      state.mode = 'none';
      i = endIdx + 2;
      continue;
    }

    if (state.mode === 'py-triple-double' || state.mode === 'py-triple-single') {
      const delimiter = state.mode === 'py-triple-double' ? '"""' : "'''";
      const endIdx = line.indexOf(delimiter, i);
      if (endIdx === -1 || endIdx >= scanLimit) {
        pushToken('comment', line.slice(i, scanLimit));
        break;
      }
      pushToken('comment', line.slice(i, endIdx + 3));
      state.mode = 'none';
      i = endIdx + 3;
      continue;
    }

    const ch = line[i];
    const next = i + 1 < scanLimit ? line[i + 1] : '';

    // 2. 块注释起始 /* ... */
    if (!pyLike && ch === '/' && next === '*') {
      const endIdx = line.indexOf('*/', i + 2);
      if (endIdx === -1 || endIdx >= scanLimit) {
        pushToken('comment', line.slice(i, scanLimit));
        state.mode = 'c-block';
        break;
      }
      pushToken('comment', line.slice(i, endIdx + 2));
      i = endIdx + 2;
      continue;
    }

    // 3. 单行注释 // ... 、# ... 、-- ...
    if (
      (!pyLike && ch === '/' && next === '/') ||
      (pyLike && ch === '#') ||
      (sqlLike && ch === '-' && next === '-')
    ) {
      pushToken('comment', line.slice(i, scanLimit));
      break;
    }

    // 4. Python 三引号块字符串 / 文档注释
    if (pyLike && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      const delimiter = line.startsWith('"""', i) ? '"""' : "'''";
      const endIdx = line.indexOf(delimiter, i + 3);
      if (endIdx === -1 || endIdx >= scanLimit) {
        pushToken('comment', line.slice(i, scanLimit));
        state.mode = delimiter === '"""' ? 'py-triple-double' : 'py-triple-single';
        break;
      }
      pushToken('comment', line.slice(i, endIdx + 3));
      i = endIdx + 3;
      continue;
    }

    // 5. 字符串字面量 ("..." / '...' / `...`)，正确跳过转义字符
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < scanLimit) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken('string', line.slice(i, Math.min(j, scanLimit)));
      i = Math.min(j, scanLimit);
      continue;
    }

    // 6. 数字字面量（含十六进制 0x... / 二进制 / 浮点 / 下划线分隔符）
    if (isDigit(ch) && (i === 0 || !isWordChar(line[i - 1]))) {
      let j = i + 1;
      while (j < scanLimit) {
        const c = line[j];
        if (
          isDigit(c) ||
          c === '.' ||
          c === '_' ||
          c === 'x' ||
          c === 'X' ||
          c === 'b' ||
          c === 'B' ||
          (c >= 'a' && c <= 'f') ||
          (c >= 'A' && c <= 'F')
        ) {
          j += 1;
        } else {
          break;
        }
      }
      pushToken('number', line.slice(i, j));
      i = j;
      continue;
    }

    // 7. 标识符与编程语言关键字
    if (isWordStart(ch)) {
      let j = i + 1;
      while (j < scanLimit && isWordChar(line[j])) {
        j += 1;
      }
      const word = line.slice(i, j);
      if (KEYWORDS.has(word)) {
        pushToken('keyword', word);
      } else {
        pushToken('plain', word);
      }
      i = j;
      continue;
    }

    // 8. 标点与括号符号
    if (PUNCT_CHARS.has(ch)) {
      pushToken('punct', ch);
      i += 1;
      continue;
    }

    // 9. 空白及其他字符合并进 plain 缓冲
    plainBuf += ch;
    i += 1;
  }

  // 超出扫描上限的行尾按原文显示。
  if (scanLimit < line.length) {
    plainBuf += line.slice(scanLimit);
  }

  flushPlain();
  return tokens;
}

/**
 * 在不支持 navigator.clipboard 的沙箱/HTTP 环境下安全回退复制。
 */
async function copyTextSafely(text: string, button: HTMLButtonElement): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到 DOM execCommand
    }
  }
  if (!button.isConnected || button.closest('[inert]')) return false;
  const previousFocus = document.activeElement;
  const textarea = document.createElement('textarea');
  try {
    textarea.value = text;
    textarea.tabIndex = -1;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    button.after(textarea);
    textarea.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previousFocus instanceof HTMLElement) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}

/**
 * 严重级别文案映射。
 */
function severityLabel(severity: CodeAuditFinding['severity']): string {
  if (severity === 'high') return '高危';
  if (severity === 'medium') return '中危';
  return '低危';
}

/**
 * 无障碍双栏拖拽分割容器。
 *
 * 特性：
 * - 桌面端采用 CSS Grid 比例布局，拖动时加宽分隔线；
 * - 完整支持指针捕获拖拽（`onPointerDown` + `setPointerCapture`）及键盘方向键、`Home`/`End` 调节；
 * - 窄屏（`<= 960px`）自动退化为垂直堆叠布局并彻底隐藏分隔条以避免焦点残留。
 */
export function ResizableSplitPane({
  left,
  right,
  defaultLeftPercent = 50,
  minLeftPercent = 24,
  maxLeftPercent = 76,
  dividerLabel = '调整工作区栏宽',
  className,
}: ResizableSplitPaneProps): JSX.Element {
  const minVal = clampPercent(minLeftPercent, 10, 85);
  const maxVal = clampPercent(maxLeftPercent, minVal, 90);
  const initialVal = clampPercent(defaultLeftPercent, minVal, maxVal);

  const containerRef = useRef<HTMLDivElement>(null);
  const [leftPercent, setLeftPercent] = useState<number>(initialVal);
  const [dragging, setDragging] = useState<boolean>(false);

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const rawPct = ((clientX - rect.left) / rect.width) * 100;
      setLeftPercent(clampPercent(Number(rawPct.toFixed(2)), minVal, maxVal));
    },
    [maxVal, minVal],
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    updateFromClientX(event.clientX);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    updateFromClientX(event.clientX);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const STEP = 3;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setLeftPercent((prev) => clampPercent(prev - STEP, minVal, maxVal));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setLeftPercent((prev) => clampPercent(prev + STEP, minVal, maxVal));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setLeftPercent(minVal);
    } else if (event.key === 'End') {
      event.preventDefault();
      setLeftPercent(maxVal);
    }
  };

  const roundedPercent = Math.round(leftPercent);

  return (
    <div
      ref={containerRef}
      className={[
        'cs-split-pane',
        dragging ? 'is-dragging' : '',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        gridTemplateColumns: `minmax(0, calc(${leftPercent}% - 5px)) 10px minmax(0, 1fr)`,
      }}
    >
      <div className="cs-split-pane-panel">{left}</div>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={dividerLabel}
        aria-valuemin={Math.round(minVal)}
        aria-valuemax={Math.round(maxVal)}
        aria-valuenow={roundedPercent}
        aria-valuetext={`左侧工作区占比 ${roundedPercent}%`}
        tabIndex={0}
        className={dragging ? 'cs-split-divider is-active' : 'cs-split-divider'}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={() => setLeftPercent(initialVal)}
        onKeyDown={handleKeyDown}
      >
        <span className="cs-split-grip" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
      </div>

      <div className="cs-split-pane-panel">{right}</div>
    </div>
  );
}

/**
 * 以 React 文本节点呈现源码分词、检索命中区间与行内审计批注。
 */
export function CodeInspector({
  path,
  language,
  content,
  truncated = false,
  highlightRanges = [],
  findings = [],
  onCopy,
  className,
}: CodeInspectorProps): JSX.Element {
  const headingId = useId();
  const [copied, setCopied] = useState<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const resolvedLanguage = useMemo(() => resolveLanguageLabel(path, language), [language, path]);

  const pathParts = useMemo(() => {
    const normalized = path.replace(/\\/g, '/').trim();
    if (!normalized) return { dirs: [] as string[], fileName: 'untitled' };
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length <= 1) {
      return { dirs: [] as string[], fileName: segments[0] ?? normalized };
    }
    return {
      dirs: segments.slice(0, -1),
      fileName: segments[segments.length - 1],
    };
  }, [path]);

  // 将源码按行拆分并使用 O(N) 状态机分词；超过 1000 行时压缩单行扫描预算确保帧率稳定
  const tokenizedLines = useMemo(() => {
    if (!content) return [] as CodeToken[][];
    const rawLines = content.split(/\r?\n/);
    const maxScanLength = rawLines.length > 1000 ? 280 : 1200;
    const blockState: BlockCommentState = { mode: 'none' };
    return rawLines.map((line) => tokenizeLine(line, resolvedLanguage, blockState, maxScanLength));
  }, [content, resolvedLanguage]);

  const lineCount = tokenizedLines.length;

  // 索引 RAG 命中行号与起始行得分
  const highlightLookup = useMemo(() => {
    const highlightedLines = new Set<number>();
    const startLineScores = new Map<number, number | undefined>();

    for (const range of highlightRanges) {
      const start = Math.max(1, Math.min(range.startLine, range.endLine));
      const end = Math.max(start, range.endLine);
      for (let ln = start; ln <= end; ln += 1) {
        highlightedLines.add(ln);
      }
      const existing = startLineScores.get(start);
      if (existing === undefined || (range.score ?? 0) > existing) {
        startLineScores.set(start, range.score);
      }
    }

    return { highlightedLines, startLineScores };
  }, [highlightRanges]);

  // 过滤并按行号聚合匹配当前文件的安全审计 findings
  const { lineFindingsMap, fileLevelFindings, matchedFindingsCount } = useMemo(() => {
    const byLine = new Map<number, CodeAuditFinding[]>();
    const unpinned: CodeAuditFinding[] = [];
    let total = 0;

    for (const item of findings) {
      if (!isFindingForPath(item.filePath, path)) continue;
      total += 1;
      if (typeof item.line === 'number' && item.line >= 1 && item.line <= Math.max(1, lineCount)) {
        const list = byLine.get(item.line) ?? [];
        list.push(item);
        byLine.set(item.line, list);
      } else {
        unpinned.push(item);
      }
    }

    return {
      lineFindingsMap: byLine,
      fileLevelFindings: unpinned,
      matchedFindingsCount: total,
    };
  }, [findings, lineCount, path]);

  const handleCopy = async (event: React.MouseEvent<HTMLButtonElement>) => {
    const ok = await copyTextSafely(content, event.currentTarget);
    if (!ok) return;
    onCopy?.(content);
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 2000);
  };

  return (
    <section
      className={className ? `cs-ci-root ${className}` : 'cs-ci-root'}
      aria-labelledby={headingId}
    >
      <header className="cs-ci-header">
        <div id={headingId} className="cs-ci-breadcrumbs" title={path}>
          <FileCode2 size={14} className="cs-ci-file-icon" aria-hidden="true" />
          {pathParts.dirs.length > 0 ? (
            <span className="cs-ci-path-dir">
              {pathParts.dirs.map((seg, idx) => (
                <span key={`${seg}-${idx}`}>
                  {seg}
                  <span className="cs-ci-path-sep">/</span>
                </span>
              ))}
            </span>
          ) : null}
          <span className="cs-ci-path-name">{pathParts.fileName}</span>
        </div>

        <div className="cs-ci-meta-actions">
          <span className="cs-ci-badge">{resolvedLanguage.toUpperCase()}</span>
          <span className="cs-ci-badge">{lineCount} 行</span>

          {highlightRanges.length > 0 ? (
            <span className="cs-ci-badge is-rag">
              <Search size={11} aria-hidden="true" />
              {highlightRanges.length} 处检索命中
            </span>
          ) : null}

          {matchedFindingsCount > 0 ? (
            <span className="cs-ci-badge is-finding">
              <ShieldAlert size={11} aria-hidden="true" />
              {matchedFindingsCount} 项审计批注
            </span>
          ) : null}

          <button
            type="button"
            className={copied ? 'cs-ci-copy-btn is-copied' : 'cs-ci-copy-btn'}
            onClick={handleCopy}
            disabled={!content}
            aria-label={copied ? '源码已复制' : '复制文件源码'}
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </header>

      {truncated ? (
        <div className="cs-ci-banner" role="note">
          <AlertTriangle size={13} className="cs-ci-banner-icon" aria-hidden="true" />
          <span>文件较大，仅显示开头部分。</span>
        </div>
      ) : null}

      {fileLevelFindings.length > 0 ? (
        <div className="cs-ci-file-findings" aria-label="文件级安全审阅摘要">
          {fileLevelFindings.map((item, idx) => (
            <div key={`${item.ruleName}-${idx}`} className={`cs-ci-finding-card sev-${item.severity}`}>
              <span className="cs-ci-sev-pill">
                {item.severity === 'low' ? (
                  <ShieldCheck size={11} aria-hidden="true" />
                ) : (
                  <ShieldAlert size={11} aria-hidden="true" />
                )}
                {severityLabel(item.severity)}
              </span>
              <span className="cs-ci-rule-name">{item.ruleName}</span>
              {item.suggestion ? <span className="cs-ci-suggestion">{item.suggestion}</span> : null}
            </div>
          ))}
        </div>
      ) : null}

      <div
        className="cs-ci-viewport"
        role="region"
        aria-label={`${pathParts.fileName} 源码内容`}
        tabIndex={lineCount ? 0 : undefined}
      >
        {lineCount === 0 ? (
          <div className="cs-ci-empty">
            <span>文件为空或源码尚未加载。</span>
          </div>
        ) : (
          <div className="cs-ci-code-table">
            {tokenizedLines.map((tokens, index) => {
              const lineNumber = index + 1;
              const isHighlighted = highlightLookup.highlightedLines.has(lineNumber);
              const isRangeStart = highlightLookup.startLineScores.has(lineNumber);
              const rangeScore = highlightLookup.startLineScores.get(lineNumber);
              const lineFindings = lineFindingsMap.get(lineNumber);

              return (
                <Fragment key={lineNumber}>
                  <div className={`cs-ci-row${isHighlighted ? ' is-highlighted' : ''}${lineFindings ? ' has-finding' : ''}`}>
                    <span className="cs-ci-gutter" aria-hidden="true">
                      {lineNumber}
                    </span>
                    <code className="cs-ci-cell">
                      {tokens.length === 0
                        ? ' '
                        : tokens.map((tok, tokIdx) =>
                            tok.kind === 'plain' ? (
                              tok.text
                            ) : (
                              <span key={tokIdx} className={`cs-ci-tok-${tok.kind}`}>
                                {tok.text}
                              </span>
                            ),
                          )}
                      {isRangeStart ? (
                        <span className="cs-ci-rag-tag">
                          RAG 命中
                          {typeof rangeScore === 'number'
                            ? rangeScore <= 1
                              ? ` ${Math.round(rangeScore * 100)}%`
                              : ` ${rangeScore.toFixed(2)}`
                            : ''}
                        </span>
                      ) : null}
                    </code>
                  </div>

                  {lineFindings?.map((finding, fIdx) => (
                    <div
                      key={`finding-${lineNumber}-${fIdx}`}
                      className="cs-ci-finding-row"
                      role="note"
                    >
                      <span className="cs-ci-finding-gutter" aria-hidden="true" />
                      <div className="cs-ci-finding-cell">
                        <div className={`cs-ci-finding-card sev-${finding.severity}`}>
                          <span className="cs-ci-sev-pill">
                            {finding.severity === 'low' ? (
                              <ShieldCheck size={11} aria-hidden="true" />
                            ) : (
                              <ShieldAlert size={11} aria-hidden="true" />
                            )}
                            {severityLabel(finding.severity)}
                          </span>
                          <span className="cs-ci-rule-name">{finding.ruleName}</span>
                          {finding.suggestion ? (
                            <span className="cs-ci-suggestion">{finding.suggestion}</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  ))}
                </Fragment>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
