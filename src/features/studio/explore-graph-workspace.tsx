'use client';

import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  AlertTriangle,
  Boxes,
  FileCode2,
  GitFork,
  Network,
  Search,
  X,
} from 'lucide-react';
import type { StudioContextResponse, StudioFileRiskSummary } from '@/contracts/studio';
import {
  ArchitectureConstellation,
  type ConstellationEdge,
  type ConstellationNode,
} from './architecture-constellation';
import { layerNames, mapLayer, type MapLayer } from './architecture-map-model';
import { HolographicCodeGalaxy } from './holographic-code-galaxy';
import { StudioCodeDrawer } from './studio-code-drawer';
import {
  CodeInspector,
  type CodeAuditFinding,
  type CodeHighlightRange,
} from './code-inspector';
import './explore-graph-workspace.css';

export type ExploreLensMode = '3d' | '2d' | 'blueprint';

/**
 * 模块依赖图、源码检索和 Mermaid 视图共享的工作台属性。
 */
export interface ExploreGraphWorkspaceProps {
  /** 工程全部源码文件元信息集合 */
  files: Array<{ path: string; language: string; size: number }>;
  /** 模块依赖图节点 */
  graphNodes: ConstellationNode[];
  /** 从引用方指向依赖模块的边 */
  graphEdges: ConstellationEdge[];
  /** 3D 视图使用的单文件风险摘要 */
  fileRisks?: StudioFileRiskSummary[];
  /** 本次会话已应用补丁的文件列表 */
  patchedFiles?: string[];
  /** 当前选中的源码文件相对路径 */
  selectedPath: string;
  /** 当前选中文件的完整源码文本 */
  fileContent: string;
  /** 是否正在异步读取源码文件 */
  loadingFile: boolean;
  /** 需要在依赖图中高亮的检索结果路径 */
  highlightedGraphPaths: string[];
  /** 当前源码检视器中需要高亮的 RAG 命中行区间 */
  highlightRanges: CodeHighlightRange[];
  /** 当前源码关联的审查批注 */
  findings: CodeAuditFinding[];
  /** 初始架构视图 */
  defaultLens?: ExploreLensMode;
  drawerOpen: boolean;
  onDrawerOpenChange: (open: boolean) => void;
  /** Mermaid 架构图与时序图视图 */
  blueprintSlot?: ReactNode;
  /** 切换聚焦模块源码路径回调 */
  onSelectPath: (filePath: string) => void;
  /** 检索源码并返回命中数量及可选的耗时 */
  onRunSemanticSearch: (query: string) => Promise<{ hitCount: number; elapsedMs?: number }>;
  /** 本机真实 Git 工作树未提交变更与多源联合爆炸半径快照 */
  localWorkingTree?: StudioContextResponse['localWorkingTree'];
  /** 是否默认展开本机未提交 Diff 爆炸半径透视 */
  defaultDiffBlastOpen?: boolean;
  /** 一键跳转至指定测试文件的单元测试辅助面板 */
  onJumpToTestFile?: (testPath: string) => void;
  /** 全局轻提示通知回调 */
  onNotify?: (msg: string) => void;
}

type LayerTone = MapLayer;

interface SemanticPresetItem {
  id: string;
  label: string;
  query: string;
}

interface DependencyPeerItem {
  id: string;
  shortName: string;
  fullPath: string;
  layerBadge: string;
  layerTone: LayerTone;
  hop?: number;
}

type SymbolKind = 'http' | 'fn' | 'component' | 'class' | 'type' | 'anchor';

interface ExtractedCodeSymbol {
  /** 符号展示名（如 GET / sanitizeHtmlText / TaskBoard） */
  name: string;
  /** 符号语义类型 */
  kind: SymbolKind;
  /** 1-based 定义起始行号 */
  line: number;
  /** 1-based 高亮结束行号 */
  endLine: number;
}

/**
 * 搜索框获得焦点时展示的常用查询。
 */
const SEMANTIC_HOT_PRESETS: readonly SemanticPresetItem[] = [
  {
    id: 'auth',
    label: '鉴权校验',
    query: 'verifySessionToken auth session cookie role 鉴权校验',
  },
  {
    id: 'task',
    label: '任务状态流转',
    query: 'listTasks createTask transitionTaskStatus memoryStore cache 任务状态流转',
  },
  {
    id: 'inject',
    label: '安全与转义校验',
    query: 'sanitizeHtmlText buildUnsafeSqlPreview detect_prompt_injection security 注入防线',
  },
  {
    id: 'route',
    label: 'API 路由入口',
    query: 'GET POST PATCH NextResponse APIRouter completions route 路由入口',
  },
] as const;

const HTTP_METHOD_SET = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const TONE_CSS_COLOR: Record<LayerTone, string> = {
  ui: 'var(--accent)',
  api: 'var(--data-blue)',
  service: 'var(--data-green)',
  security: 'var(--data-rose)',
  test: 'var(--accent)',
  support: 'var(--subtle)',
};

/**
 * 规范化文件路径，统一正斜杠并去除冗余前导符。
 */
function normalizeModulePath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * 判断两个模块路径是否精确相等或满足目录后缀匹配。
 */
function isModulePathMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const na = normalizeModulePath(a);
  const nb = normalizeModulePath(b);
  if (!na || !nb) return false;
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

/**
 * 提取路径尾部简洁短文件名；对 Next.js 同名 `route.ts` / `page.tsx` 带上一级业务目录以消除歧义。
 */
function extractShortFileName(path: string, withRouteContext = false): string {
  const clean = normalizeModulePath(path);
  const parts = clean.split('/').filter(Boolean);
  const tail = parts[parts.length - 1] || path;
  if (
    withRouteContext &&
    parts.length >= 2 &&
    /^route\.(ts|tsx|js|jsx|py)$|^page\.(tsx|jsx|ts|js)$/i.test(tail)
  ) {
    return `${parts[parts.length - 2]}/${tail}`;
  }
  return tail;
}

/**
 * 按显示宽度截断 SVG 标签文本（ASCII 计 1，宽字符计 2）。
 */
function truncateVisualLabel(text: string, maxUnits: number): string {
  let units = 0;
  let out = '';
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 127 ? 2 : 1;
    if (units + w > maxUnits) {
      return `${out.slice(0, Math.max(1, out.length - 1))}…`;
    }
    out += ch;
    units += w;
  }
  return out;
}

/**
 * 生成 SVG 圆弧路径指令。
 */
function describeSvgArc(
  cx: number,
  cy: number,
  r: number,
  startRad: number,
  endRad: number,
): string {
  const x1 = cx + r * Math.cos(startRad);
  const y1 = cy + r * Math.sin(startRad);
  const x2 = cx + r * Math.cos(endRad);
  const y2 = cy + r * Math.sin(endRad);
  const largeArc = Math.abs(endRad - startRad) > Math.PI ? 1 : 0;
  const sweep = endRad >= startRad ? 1 : 0;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} ${sweep} ${x2.toFixed(
    2,
  )} ${y2.toFixed(2)}`;
}

/**
 * 根据模块路径与分组选择架构层标签及颜色。
 */
function inferModuleLayerMeta(
  path: string,
  group?: string,
): { badge: string; humanRole: string; tone: LayerTone } {
  const tone = mapLayer(path, group);
  return { badge: layerNames[tone], humanRole: layerNames[tone], tone };
}

/**
 * 判断模块是否为对外暴露的 API 路由入口文件。
 */
function isApiRouteModule(path: string, group?: string): boolean {
  return mapLayer(path, group) === 'api';
}

/**
 * 从当前源码文本中零依赖实时提取导出函数、路由处理器、组件、类或章节锚点（含精确行号）。
 */
function extractExportedSymbols(content: string, filePath: string): ExtractedCodeSymbol[] {
  if (!content || content.startsWith('// 正在读取模块源码')) return [];

  const cleanPath = normalizeModulePath(filePath).toLowerCase();
  const lines = content.split(/\r?\n/);
  const maxLines = Math.min(lines.length, 1600);
  const isTsxLike = cleanPath.endsWith('.tsx') || cleanPath.endsWith('.jsx');
  const isPython = cleanPath.endsWith('.py');
  const isMarkdown = cleanPath.endsWith('.md') || cleanPath.endsWith('.mdx');
  const isJson = cleanPath.endsWith('.json');

  const collected: Array<ExtractedCodeSymbol & { priority: number }> = [];
  const seenNames = new Set<string>();

  const pushSymbol = (name: string, kind: SymbolKind, line: number, priority: number) => {
    const trimmed = name.trim();
    if (!trimmed || seenNames.has(trimmed)) return;
    seenNames.add(trimmed);
    collected.push({
      name: trimmed,
      kind,
      line,
      endLine: Math.min(lines.length, line + 3),
      priority,
    });
  };

  if (isMarkdown) {
    for (let i = 0; i < maxLines; i += 1) {
      const m = lines[i].match(/^(#{1,3})\s+(.+?)\s*$/);
      if (m) {
        const headingText = m[2].replace(/[`*_~]/g, '').trim();
        pushSymbol(headingText, 'anchor', i + 1, m[1].length);
      }
    }
    return collected.slice(0, 8);
  }

  if (isJson) {
    let inScripts = false;
    for (let i = 0; i < maxLines; i += 1) {
      const raw = lines[i];
      if (/"scripts"\s*:\s*\{/.test(raw)) {
        inScripts = true;
        continue;
      }
      if (inScripts) {
        if (/\}/.test(raw)) {
          inScripts = false;
          continue;
        }
        const scriptMatch = raw.match(/^\s*"([^"]+)"\s*:/);
        if (scriptMatch) {
          pushSymbol(`npm:${scriptMatch[1]}`, 'anchor', i + 1, 1);
        }
      } else {
        const topMatch = raw.match(/^\s{1,2}"([a-zA-Z0-9_-]+)"\s*:/);
        if (topMatch && !['name', 'version', 'private'].includes(topMatch[1])) {
          pushSymbol(topMatch[1], 'anchor', i + 1, 3);
        }
      }
    }
    return collected.slice(0, 8);
  }

  if (isPython) {
    for (let i = 0; i < maxLines; i += 1) {
      const line = lines[i];
      const fnMatch = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
      if (fnMatch && !fnMatch[1].startsWith('__')) {
        const name = fnMatch[1];
        const prevLine = i > 0 ? lines[i - 1] : '';
        const isRoute = /@(?:app|router)\.(get|post|put|patch|delete)/i.test(prevLine);
        pushSymbol(
          name,
          isRoute ? 'http' : 'fn',
          i + 1,
          isRoute ? 0 : name.startsWith('_') ? 3 : 1,
        );
        continue;
      }
      const clsMatch = line.match(/^\s*class\s+([A-Za-z_][\w]*)/);
      if (clsMatch) {
        pushSymbol(clsMatch[1], 'class', i + 1, 2);
      }
    }
    return collected.sort((a, b) => a.priority - b.priority || a.line - b.line).slice(0, 8);
  }

  // TypeScript / JavaScript / Go / Rust 通用符号扫描
  let inBlockComment = false;
  const fallbackDecls: Array<{ name: string; kind: SymbolKind; line: number }> = [];

  for (let i = 0; i < maxLines; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//')) continue;

    // 1. export [default] [async] function Name
    const expFn = trimmed.match(
      /^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
    );
    if (expFn) {
      const fnName = expFn[1];
      if (HTTP_METHOD_SET.has(fnName)) {
        pushSymbol(fnName, 'http', i + 1, 0);
      } else if (isTsxLike && /^[A-Z]/.test(fnName)) {
        pushSymbol(fnName, 'component', i + 1, 1);
      } else {
        pushSymbol(fnName, 'fn', i + 1, 1);
      }
      continue;
    }

    // 2. export const Name = (...) => 或普通导出常量
    const expConst = trimmed.match(/^export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.*)$/);
    if (expConst) {
      const constName = expConst[1];
      const rhs = expConst[2] ?? '';
      const isArrowFn = /^(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(rhs) || rhs.includes('forwardRef') || rhs.includes('memo(');
      if (HTTP_METHOD_SET.has(constName)) {
        pushSymbol(constName, 'http', i + 1, 0);
      } else if (isArrowFn) {
        pushSymbol(constName, isTsxLike && /^[A-Z]/.test(constName) ? 'component' : 'fn', i + 1, 1);
      } else {
        pushSymbol(constName, 'fn', i + 1, 2);
      }
      continue;
    }

    // 3. export [default] class Name
    const expCls = trimmed.match(/^export\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/);
    if (expCls) {
      pushSymbol(expCls[1], 'class', i + 1, 2);
      continue;
    }

    // 4. export interface / type / enum Name
    const expType = trimmed.match(/^export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/);
    if (expType) {
      pushSymbol(expType[1], 'type', i + 1, 4);
      continue;
    }

    // 5. Go / Rust 公开函数支持
    const goRustFn =
      trimmed.match(/^func\s+(?:\([^)]+\)\s*)?([A-Z][\w]*)\s*\(/) ??
      trimmed.match(/^pub\s+(?:async\s+)?fn\s+([a-zA-Z_][\w]*)/);
    if (goRustFn) {
      pushSymbol(goRustFn[1], 'fn', i + 1, 1);
      continue;
    }

    // 6. 顶层未带 export 的关键函数（用于测试文件或脚本文件兜底）
    const plainFn = trimmed.match(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/);
    if (plainFn) {
      fallbackDecls.push({
        name: plainFn[1],
        kind: isTsxLike && /^[A-Z]/.test(plainFn[1]) ? 'component' : 'fn',
        line: i + 1,
      });
    }
  }

  if (collected.length === 0 && fallbackDecls.length > 0) {
    for (const item of fallbackDecls) {
      pushSymbol(item.name, item.kind, item.line, 2);
    }
  }

  return collected.sort((a, b) => a.priority - b.priority || a.line - b.line).slice(0, 8);
}

/**
 * 按依赖方向排列直接引用方、选中模块和直接依赖。
 */
function MicroDependencyTopologySvg({
  currentShortName,
  currentFullPath,
  inbound,
  outbound,
  totalAffectedCount,
  expandedSide,
  onToggleExpand,
  onSelectPeer,
}: {
  currentShortName: string;
  currentFullPath: string;
  inbound: DependencyPeerItem[];
  outbound: DependencyPeerItem[];
  totalAffectedCount: number;
  expandedSide: 'in' | 'out' | null;
  onToggleExpand: (side: 'in' | 'out') => void;
  onSelectPeer: (fullPath: string) => void;
}): JSX.Element {
  const uid = useId().replace(/:/g, '');
  const arrowInId = `egw-arr-in-${uid}`;
  const arrowOutId = `egw-arr-out-${uid}`;

  const inCount = inbound.length;
  const outCount = outbound.length;
  const visibleIn = inbound.slice(0, 2);
  const extraIn = Math.max(0, inCount - 2);
  const visibleOut = outbound.slice(0, 2);
  const extraOut = Math.max(0, outCount - 2);

  const maxSweep = Math.PI * 0.56;
  const inRatio = inCount > 0 ? Math.min(1, Math.max(0.28, inCount / 4)) : 0;
  const outRatio = outCount > 0 ? Math.min(1, Math.max(0.28, outCount / 4)) : 0;
  const leftTrackPath = describeSvgArc(179, 48, 22, Math.PI - maxSweep / 2, Math.PI + maxSweep / 2);
  const rightTrackPath = describeSvgArc(261, 48, 22, -maxSweep / 2, maxSweep / 2);
  const leftActivePath =
    inRatio > 0
      ? describeSvgArc(
          179,
          48,
          22,
          Math.PI - (maxSweep * inRatio) / 2,
          Math.PI + (maxSweep * inRatio) / 2,
        )
      : null;
  const rightActivePath =
    outRatio > 0
      ? describeSvgArc(261, 48, 22, -(maxSweep * outRatio) / 2, (maxSweep * outRatio) / 2)
      : null;

  const handleSvgKeyActivate = (
    e: React.KeyboardEvent<SVGGElement>,
    action: () => void,
  ) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      action();
    }
  };

  return (
    <svg
      className="cs-egw-micro-svg"
      viewBox="0 0 440 84"
      preserveAspectRatio="xMidYMid meet"
      role="group"
      aria-label="模块依赖关系图"
    >
      <defs>
        <marker
          id={arrowInId}
          viewBox="0 0 8 8"
          refX="6.8"
          refY="4"
          markerWidth="5.5"
          markerHeight="5.5"
          orient="auto"
        >
          <path d="M 0 1 L 7.2 4 L 0 7 z" fill="var(--egw-blast-amber)" />
        </marker>
        <marker
          id={arrowOutId}
          viewBox="0 0 8 8"
          refX="6.8"
          refY="4"
          markerWidth="5.5"
          markerHeight="5.5"
          orient="auto"
        >
          <path d="M 0 1 L 7.2 4 L 0 7 z" fill="var(--egw-blast-emerald)" />
        </marker>
      </defs>

      <text
        x="10"
        y="13"
        fill="var(--egw-blast-amber)"
        fontSize="9.2"
        fontWeight="700"
        fontFamily="var(--font-sans, sans-serif)"
      >
        {`直接引用方 (${inCount})`}
      </text>
      <text
        x="220"
        y="13"
        textAnchor="middle"
        fill="var(--subtle)"
        fontSize="8.8"
        fontWeight="600"
        fontFamily="var(--font-sans, sans-serif)"
      >
        选择模块查看源码
      </text>
      <text
        x="430"
        y="13"
        textAnchor="end"
        fill="var(--egw-blast-emerald)"
        fontSize="9.2"
        fontWeight="700"
        fontFamily="var(--font-sans, sans-serif)"
      >
        {`直接依赖 (${outCount})`}
      </text>

      {/* 直接引用方 */}
      {inCount === 0 ? (
        <g>
          <rect
            x="8"
            y="34"
            width="116"
            height="26"
            rx="13"
            fill="none"
            stroke="var(--line)"
            strokeDasharray="3 3"
          />
          <circle cx="21" cy="47" r="2.8" fill="var(--egw-blast-emerald)" />
          <text
            x="29"
            y="50.5"
            fill="var(--subtle)"
            fontSize="9.5"
            fontFamily="var(--font-sans, sans-serif)"
          >
            未发现引用方
          </text>
          <path
            d="M 124 47 L 154 47"
            fill="none"
            stroke="var(--line)"
            strokeWidth="1.1"
            strokeDasharray="3 3"
          />
        </g>
      ) : (
        visibleIn.map((caller, idx) => {
          const isSingle = visibleIn.length === 1;
          const hasMoreOnRow = idx === 1 && extraIn > 0;
          const pillX = 8;
          const pillY = isSingle ? 34 : idx === 0 ? 22 : 51;
          const pillW = hasMoreOnRow ? 86 : 118;
          const pillH = isSingle ? 26 : 22;
          const centerY = pillY + pillH / 2;
          const lineStartX = hasMoreOnRow ? 126 : pillX + pillW;
          const maxChars = hasMoreOnRow ? 9 : 13;
          const curveD = `M ${lineStartX} ${centerY} C 142 ${centerY}, 144 47, 154 47`;

          return (
            <g key={caller.fullPath}>
              <path
                d={curveD}
                fill="none"
                stroke="var(--egw-blast-amber)"
                strokeOpacity="0.22"
                strokeWidth="1.8"
              />
              <path
                d={curveD}
                fill="none"
                stroke="var(--egw-blast-amber)"
                strokeWidth="1.5"
                className="cs-egw-svg-flow"
                markerEnd={`url(#${arrowInId})`}
              />

              <g
                className="cs-egw-svg-node is-caller"
                role="button"
                tabIndex={0}
                aria-label={`查看引用方 ${caller.shortName}`}
                onClick={() => onSelectPeer(caller.fullPath)}
                onKeyDown={(e) => handleSvgKeyActivate(e, () => onSelectPeer(caller.fullPath))}
              >
                <title>{`${caller.fullPath} (${caller.layerBadge})`}</title>
                <rect
                  className="cs-egw-svg-pill-bg"
                  x={pillX}
                  y={pillY}
                  width={pillW}
                  height={pillH}
                  rx={pillH / 2}
                />
                <circle
                  cx={pillX + 10}
                  cy={centerY}
                  r="3"
                  fill={TONE_CSS_COLOR[caller.layerTone]}
                />
                <text x={pillX + 17} y={centerY + 3.5} className="cs-egw-svg-node-label">
                  {truncateVisualLabel(caller.shortName, maxChars)}
                </text>
              </g>

              {hasMoreOnRow ? (
                <g
                  className="cs-egw-svg-more-btn"
                  role="button"
                  tabIndex={0}
                  aria-label={`其余 ${extraIn} 个直接引用方`}
                  aria-expanded={expandedSide === 'in'}
                  onClick={() => onToggleExpand('in')}
                  onKeyDown={(e) => handleSvgKeyActivate(e, () => onToggleExpand('in'))}
                >
                  <title>{`全部 ${inCount} 个直接引用方`}</title>
                  <rect x="97" y={pillY} width="29" height={pillH} rx={pillH / 2} />
                  <text
                    x="111.5"
                    y={centerY + 3.4}
                    textAnchor="middle"
                    fill="var(--egw-blast-amber)"
                    fontSize="9.5"
                    fontWeight="700"
                    fontFamily="var(--font-mono, ui-monospace, monospace)"
                  >
                    {`+${extraIn}`}
                  </text>
                </g>
              ) : null}
            </g>
          );
        })
      )}

      {/* 当前模块 */}
      <g>
        <title>{currentFullPath}</title>
        <path
          d={leftTrackPath}
          fill="none"
          stroke="var(--line)"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
        {leftActivePath ? (
          <path
            d={leftActivePath}
            fill="none"
            stroke="var(--egw-blast-amber)"
            strokeWidth="3"
            strokeLinecap="round"
          />
        ) : null}

        <path
          d={rightTrackPath}
          fill="none"
          stroke="var(--line)"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
        {rightActivePath ? (
          <path
            d={rightActivePath}
            fill="none"
            stroke="var(--egw-blast-emerald)"
            strokeWidth="3"
            strokeLinecap="round"
          />
        ) : null}

        <rect
          x="169"
          y="27"
          width="102"
          height="40"
          rx="11"
          fill="var(--accent-tint)"
          stroke="var(--accent)"
          strokeWidth="1.35"
        />
        <text
          x="220"
          y="43"
          textAnchor="middle"
          fill="var(--ink)"
          fontSize="10.6"
          fontWeight="700"
          fontFamily="var(--font-mono, ui-monospace, monospace)"
        >
          {truncateVisualLabel(currentShortName, 13)}
        </text>
        <text
          x="220"
          y="57.5"
          textAnchor="middle"
          fill={totalAffectedCount > 0 ? 'var(--egw-blast-amber)' : 'var(--egw-blast-emerald)'}
          fontSize="8.8"
          fontWeight="650"
          fontFamily="var(--font-sans, sans-serif)"
        >
          {`上游模块 ${totalAffectedCount} 个`}
        </text>
      </g>

      {/* 直接依赖 */}
      {outCount === 0 ? (
        <g>
          <path
            d="M 286 47 L 316 47"
            fill="none"
            stroke="var(--line)"
            strokeWidth="1.1"
            strokeDasharray="3 3"
          />
          <rect
            x="316"
            y="34"
            width="116"
            height="26"
            rx="13"
            fill="none"
            stroke="var(--line)"
            strokeDasharray="3 3"
          />
          <circle cx="329" cy="47" r="2.8" fill="var(--border-strong)" />
          <text
            x="337"
            y="50.5"
            fill="var(--subtle)"
            fontSize="9.5"
            fontFamily="var(--font-sans, sans-serif)"
          >
            未发现依赖
          </text>
        </g>
      ) : (
        visibleOut.map((callee, idx) => {
          const isSingle = visibleOut.length === 1;
          const hasMoreOnRow = idx === 1 && extraOut > 0;
          const pillX = 314;
          const pillY = isSingle ? 34 : idx === 0 ? 22 : 51;
          const pillW = hasMoreOnRow ? 86 : 118;
          const pillH = isSingle ? 26 : 22;
          const centerY = pillY + pillH / 2;
          const maxChars = hasMoreOnRow ? 9 : 13;
          const curveD = `M 286 47 C 298 47, 300 ${centerY}, ${pillX - 2} ${centerY}`;

          return (
            <g key={callee.fullPath}>
              <path
                d={curveD}
                fill="none"
                stroke="var(--egw-blast-emerald)"
                strokeOpacity="0.22"
                strokeWidth="1.7"
              />
              <path
                d={curveD}
                fill="none"
                stroke="var(--egw-blast-emerald)"
                strokeWidth="1.45"
                className="cs-egw-svg-flow"
                markerEnd={`url(#${arrowOutId})`}
              />

              <g
                className="cs-egw-svg-node is-callee"
                role="button"
                tabIndex={0}
                aria-label={`查看依赖模块 ${callee.shortName}`}
                onClick={() => onSelectPeer(callee.fullPath)}
                onKeyDown={(e) => handleSvgKeyActivate(e, () => onSelectPeer(callee.fullPath))}
              >
                <title>{`${callee.fullPath} (${callee.layerBadge})`}</title>
                <rect
                  className="cs-egw-svg-pill-bg"
                  x={pillX}
                  y={pillY}
                  width={pillW}
                  height={pillH}
                  rx={pillH / 2}
                />
                <circle
                  cx={pillX + 10}
                  cy={centerY}
                  r="3"
                  fill={TONE_CSS_COLOR[callee.layerTone]}
                />
                <text x={pillX + 17} y={centerY + 3.5} className="cs-egw-svg-node-label">
                  {truncateVisualLabel(callee.shortName, maxChars)}
                </text>
              </g>

              {hasMoreOnRow ? (
                <g
                  className="cs-egw-svg-more-btn"
                  role="button"
                  tabIndex={0}
                  aria-label={`其余 ${extraOut} 个直接依赖`}
                  aria-expanded={expandedSide === 'out'}
                  onClick={() => onToggleExpand('out')}
                  onKeyDown={(e) => handleSvgKeyActivate(e, () => onToggleExpand('out'))}
                >
                  <title>{`全部 ${outCount} 个直接依赖`}</title>
                  <rect x="403" y={pillY} width="29" height={pillH} rx={pillH / 2} />
                  <text
                    x="417.5"
                    y={centerY + 3.4}
                    textAnchor="middle"
                    fill="var(--egw-blast-emerald)"
                    fontSize="9.5"
                    fontWeight="700"
                    fontFamily="var(--font-mono, ui-monospace, monospace)"
                  >
                    {`+${extraOut}`}
                  </text>
                </g>
              ) : null}
            </g>
          );
        })
      )}
    </svg>
  );
}

/**
 * 在共享的模块选择下切换架构视图，并在源码抽屉中查看依赖关系。
 */
export function ExploreGraphWorkspace({
  files,
  graphNodes,
  graphEdges,
  fileRisks = [],
  patchedFiles = [],
  selectedPath,
  fileContent,
  loadingFile,
  highlightedGraphPaths,
  highlightRanges,
  findings,
  defaultLens = '3d',
  drawerOpen,
  onDrawerOpenChange,
  blueprintSlot,
  onSelectPath,
  onRunSemanticSearch,
  localWorkingTree,
  defaultDiffBlastOpen = false,
  onJumpToTestFile,
  onNotify,
}: ExploreGraphWorkspaceProps): JSX.Element {
  const [lens, setLens] = useState<ExploreLensMode>(defaultLens);
  const [queryInput, setQueryInput] = useState<string>('');
  const [diffBlastActive, setDiffBlastActive] = useState<boolean>(defaultDiffBlastOpen);

  useEffect(() => {
    if (defaultDiffBlastOpen && localWorkingTree && localWorkingTree.changedCount > 0) {
      setDiffBlastActive(true);
    }
  }, [defaultDiffBlastOpen, localWorkingTree]);

  useEffect(() => {
    setLens(defaultLens);
  }, [defaultLens]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [searching, setSearching] = useState<boolean>(false);
  const [searchFocused, setSearchFocused] = useState<boolean>(false);
  const [searchTelemetry, setSearchTelemetry] = useState<{
    hitCount: number;
    elapsedMs?: number;
  } | null>(null);
  const [moduleFilter, setModuleFilter] = useState<string>('');
  const [expandedPeerSide, setExpandedPeerSide] = useState<'in' | 'out' | null>(null);
  const [focusedSymbol, setFocusedSymbol] = useState<ExtractedCodeSymbol | null>(null);

  const filmTrackRef = useRef<HTMLDivElement>(null);
  const itemBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const inspectorSlotRef = useRef<HTMLDivElement>(null);
  const radarBlurTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (radarBlurTimerRef.current !== null) {
        window.clearTimeout(radarBlurTimerRef.current);
      }
    };
  }, []);

  // 切换文件时自动复位符号定点高亮
  useEffect(() => {
    setFocusedSymbol(null);
  }, [selectedPath]);

  const filteredFiles = useMemo(() => {
    const keyword = moduleFilter.trim().toLowerCase();
    if (!keyword) return files;
    return files.filter((item) => item.path.toLowerCase().includes(keyword));
  }, [files, moduleFilter]);

  const activeFileMeta = useMemo(
    () => files.find((f) => isModulePathMatch(f.path, selectedPath)) ?? null,
    [files, selectedPath],
  );

  const isPathHighlighted = useCallback(
    (candidatePath: string): boolean =>
      highlightedGraphPaths.some((hp) => isModulePathMatch(candidatePath, hp)),
    [highlightedGraphPaths],
  );

  // 统计当前文件命中的安全或性能审计隐患数
  const currentFileFindingCount = useMemo(() => {
    if (!selectedPath || findings.length === 0) return 0;
    return findings.filter((item) => isModulePathMatch(item.filePath, selectedPath)).length;
  }, [findings, selectedPath]);

  // 文件导航用节点的入度与出度之和表示连接数。
  const fileDegreeMap = useMemo(() => {
    const degreeByNodeId = new Map<string, number>();
    for (const edge of graphEdges) {
      if (!edge.from || !edge.to || edge.from === edge.to) continue;
      degreeByNodeId.set(edge.from, (degreeByNodeId.get(edge.from) ?? 0) + 1);
      degreeByNodeId.set(edge.to, (degreeByNodeId.get(edge.to) ?? 0) + 1);
    }

    const byFilePath = new Map<string, number>();
    for (const file of files) {
      const matched =
        graphNodes.find((n) => isModulePathMatch(n.path, file.path)) ??
        graphNodes.find((n) => isModulePathMatch(n.id, file.path));
      byFilePath.set(file.path, matched ? (degreeByNodeId.get(matched.id) ?? 0) : 0);
    }
    return byFilePath;
  }, [files, graphEdges, graphNodes]);

  // 沿依赖边反向查找直接、间接引用方及关联 API 路由。
  const impactAnalysis = useMemo(() => {
    const currentLayer = inferModuleLayerMeta(selectedPath || '');
    const isSelfApi = isApiRouteModule(selectedPath || '');
    const emptyResult = {
      inbound: [] as DependencyPeerItem[],
      cascadeCallers: [] as DependencyPeerItem[],
      outbound: [] as DependencyPeerItem[],
      affectedApiRoutes: [] as DependencyPeerItem[],
      affectedPathHopMap: new Map<string, number>(),
      directCount: 0,
      cascadeCount: 0,
      totalAffectedCount: 0,
      isSelfApi,
      currentLayer,
    };
    if (!selectedPath) return emptyResult;

    const nodeById = new Map<string, ConstellationNode>();
    for (const node of graphNodes) {
      nodeById.set(node.id, node);
    }

    const matchedNode =
      graphNodes.find((n) => isModulePathMatch(n.path, selectedPath)) ??
      graphNodes.find((n) => isModulePathMatch(n.id, selectedPath));

    const resolvedLayer = inferModuleLayerMeta(selectedPath, matchedNode?.group);
    const resolvedSelfApi = isApiRouteModule(selectedPath, matchedNode?.group);
    if (!matchedNode) {
      return { ...emptyResult, currentLayer: resolvedLayer, isSelfApi: resolvedSelfApi };
    }

    const resolveJumpPath = (node: ConstellationNode | undefined, fallbackId: string): string => {
      if (node?.path) {
        const exactFile = files.find((f) => isModulePathMatch(f.path, node.path));
        return exactFile?.path ?? node.path;
      }
      const matchedFile = files.find((f) => isModulePathMatch(f.path, node?.id ?? fallbackId));
      return matchedFile?.path ?? node?.label ?? fallbackId;
    };

    const reverseAdj = new Map<string, string[]>();
    const outboundMap = new Map<string, DependencyPeerItem>();

    for (const edge of graphEdges) {
      if (!edge.from || !edge.to || edge.from === edge.to) continue;
      let callers = reverseAdj.get(edge.to);
      if (!callers) {
        callers = [];
        reverseAdj.set(edge.to, callers);
      }
      callers.push(edge.from);

      if (edge.from === matchedNode.id) {
        const calleeNode = nodeById.get(edge.to);
        const fullPath = resolveJumpPath(calleeNode, edge.to);
        if (!outboundMap.has(fullPath)) {
          const meta = inferModuleLayerMeta(fullPath, calleeNode?.group);
          outboundMap.set(fullPath, {
            id: edge.to,
            shortName: calleeNode?.label || extractShortFileName(fullPath),
            fullPath,
            layerBadge: meta.badge,
            layerTone: meta.tone,
          });
        }
      }
    }

    // 广度优先遍历，保留每个上游模块的最短依赖距离。
    const hopByNodeId = new Map<string, number>();
    const queue: Array<{ id: string; hop: number }> = [{ id: matchedNode.id, hop: 0 }];
    let qHead = 0;
    while (qHead < queue.length) {
      const curr = queue[qHead];
      qHead += 1;
      const callers = reverseAdj.get(curr.id) ?? [];
      for (const callerId of callers) {
        if (callerId === matchedNode.id || hopByNodeId.has(callerId)) continue;
        const nextHop = curr.hop + 1;
        hopByNodeId.set(callerId, nextHop);
        queue.push({ id: callerId, hop: nextHop });
      }
    }

    const inboundMap = new Map<string, DependencyPeerItem>();
    const cascadeMap = new Map<string, DependencyPeerItem>();
    const apiRouteMap = new Map<string, DependencyPeerItem>();
    const affectedPathHopMap = new Map<string, number>();

    for (const [callerId, hop] of hopByNodeId.entries()) {
      const callerNode = nodeById.get(callerId);
      const fullPath = resolveJumpPath(callerNode, callerId);
      const meta = inferModuleLayerMeta(fullPath, callerNode?.group);
      const item: DependencyPeerItem = {
        id: callerId,
        shortName: callerNode?.label || extractShortFileName(fullPath, true),
        fullPath,
        layerBadge: meta.badge,
        layerTone: meta.tone,
        hop,
      };
      affectedPathHopMap.set(fullPath, hop);

      if (hop === 1) {
        if (!inboundMap.has(fullPath)) inboundMap.set(fullPath, item);
      } else if (!cascadeMap.has(fullPath)) {
        cascadeMap.set(fullPath, item);
      }

      if (isApiRouteModule(fullPath, callerNode?.group) && !apiRouteMap.has(fullPath)) {
        apiRouteMap.set(fullPath, {
          ...item,
          shortName: extractShortFileName(fullPath, true),
        });
      }
    }

    const inbound = Array.from(inboundMap.values());
    const cascadeCallers = Array.from(cascadeMap.values());
    const affectedApiRoutes = Array.from(apiRouteMap.values());

    return {
      inbound,
      cascadeCallers,
      outbound: Array.from(outboundMap.values()),
      affectedApiRoutes,
      affectedPathHopMap,
      directCount: inbound.length,
      cascadeCount: cascadeCallers.length,
      totalAffectedCount: inbound.length + cascadeCallers.length,
      isSelfApi: resolvedSelfApi,
      currentLayer: resolvedLayer,
    };
  }, [files, graphEdges, graphNodes, selectedPath]);

  // 实时从当前源码中提取可点击定位的导出函数、路由处理器与组件符号
  const exportedSymbols = useMemo(
    () => extractExportedSymbols(fileContent, selectedPath),
    [fileContent, selectedPath],
  );

  // 合并 RAG 检索行区间与用户点击的导出符号定义行区间
  const mergedHighlightRanges = useMemo<CodeHighlightRange[]>(() => {
    if (!focusedSymbol) return highlightRanges;
    return [
      ...highlightRanges,
      {
        startLine: focusedSymbol.line,
        endLine: focusedSymbol.endLine,
      },
    ];
  }, [focusedSymbol, highlightRanges]);

  const handleSelectModulePath = useCallback(
    (nextPath: string) => {
      setExpandedPeerSide(null);
      setFocusedSymbol(null);
      onSelectPath(nextPath);
      onDrawerOpenChange(true);
    },
    [onSelectPath, onDrawerOpenChange],
  );

  // 在源码检视器中定位并高亮符号定义。
  const handleJumpToSymbol = useCallback((sym: ExtractedCodeSymbol) => {
    setFocusedSymbol((prev) =>
      prev && prev.name === sym.name && prev.line === sym.line ? null : sym,
    );

    const slot = inspectorSlotRef.current;
    if (!slot) return;

    window.requestAnimationFrame(() => {
      const viewport = slot.querySelector<HTMLElement>('.cs-ci-viewport');
      const rows = slot.querySelectorAll<HTMLElement>('.cs-ci-row');
      const targetRow = rows[Math.max(0, sym.line - 1)];
      if (!viewport || !targetRow) return;

      const prefersReduced =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

      const viewportRect = viewport.getBoundingClientRect();
      const rowRect = targetRow.getBoundingClientRect();
      const targetScrollTop =
        viewport.scrollTop +
        (rowRect.top - viewportRect.top) -
        viewport.clientHeight * 0.28;

      viewport.scrollTo({
        top: Math.max(0, targetScrollTop),
        behavior: prefersReduced ? 'auto' : 'smooth',
      });
    });
  }, []);

  // 切换模块时将文件导航滚动至当前文件。
  useEffect(() => {
    if (!selectedPath) return;
    const track = filmTrackRef.current;
    const targetBtn = itemBtnRefs.current.get(selectedPath);
    if (!track || !targetBtn) return;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    const targetLeft = targetBtn.offsetLeft - track.clientWidth / 2 + targetBtn.offsetWidth / 2;
    track.scrollTo({
      left: Math.max(0, targetLeft),
      behavior: prefersReduced ? 'auto' : 'smooth',
    });
  }, [selectedPath]);

  const executeSemanticSearch = useCallback(
    async (rawQuery: string, presetId: string | null = null) => {
      const trimmed = rawQuery.trim();
      setQueryInput(rawQuery);
      setActivePresetId(presetId);
      setSearchFocused(false);

      if (!trimmed) {
        setSearchTelemetry(null);
        try {
          await onRunSemanticSearch('');
        } catch {
          // 忽略清空复位异常
        }
        return;
      }

      setSearching(true);
      try {
        const result = await onRunSemanticSearch(trimmed);
        setSearchTelemetry({
          hitCount: result.hitCount,
          elapsedMs: result.elapsedMs,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '源码语义检索失败';
        onNotify?.(msg);
      } finally {
        setSearching(false);
      }
    },
    [onNotify, onRunSemanticSearch],
  );

  const handleFilmWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const track = filmTrackRef.current;
    if (!track) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && track.scrollWidth > track.clientWidth) {
      track.scrollLeft += event.deltaY;
    }
  };

  const effectiveHitCount =
    searchTelemetry?.hitCount ??
    (highlightedGraphPaths.length > 0 ? highlightedGraphPaths.length : null);

  const sourceSearchControls = (
    <div className="cs-egw-hud-radar" role="search" aria-label="源码语义检索">
      <div className="cs-egw-radar-input-wrap">
        <input
          type="text"
          className="cs-egw-radar-input"
          value={queryInput}
          onFocus={() => {
            if (radarBlurTimerRef.current !== null) {
              window.clearTimeout(radarBlurTimerRef.current);
            }
            setSearchFocused(true);
          }}
          onBlur={() => {
            radarBlurTimerRef.current = window.setTimeout(() => {
              setSearchFocused(false);
            }, 160);
          }}
          onChange={(e) => {
            setQueryInput(e.target.value);
            if (activePresetId) setActivePresetId(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void executeSemanticSearch(queryInput, activePresetId);
            } else if (e.key === 'Escape') {
              setSearchFocused(false);
            }
          }}
          placeholder="搜索文件名、函数或功能关键词…"
          aria-label="源码语义检索关键词"
        />

        {searching || effectiveHitCount !== null ? (
          <span
            className="cs-egw-sonar-pill"
            role="status"
            aria-live="polite"
            title={
              typeof searchTelemetry?.elapsedMs === 'number'
                ? `检索耗时 ${searchTelemetry.elapsedMs.toFixed(1)} ms`
                : '已在图中标出匹配模块'
            }
          >
            {searching ? '检索中…' : `${effectiveHitCount} 项匹配`}
          </span>
        ) : null}

        {(queryInput || searchTelemetry || highlightedGraphPaths.length > 0) && (
          <button
            type="button"
            className="cs-egw-radar-clear"
            aria-label="清除搜索"
            title="清除搜索"
            onClick={() => void executeSemanticSearch('', null)}
          >
            <X size={11} aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          className="cs-egw-radar-submit"
          aria-label="检索源码"
          title="检索源码"
          disabled={searching}
          onClick={() => void executeSemanticSearch(queryInput, activePresetId)}
        >
          <Search size={14} aria-hidden="true" />
        </button>

        {searchFocused ? (
          <div className="cs-egw-radar-popover" role="group" aria-label="建议搜索">
            {SEMANTIC_HOT_PRESETS.map((preset) => {
              const isActive =
                activePresetId === preset.id || queryInput.trim() === preset.query;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`cs-egw-preset-pill ${isActive ? 'is-active' : ''}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void executeSemanticSearch(preset.query, preset.id)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );

  const overflowPeers =
    expandedPeerSide === 'in'
      ? impactAnalysis.inbound
      : expandedPeerSide === 'out'
        ? impactAnalysis.outbound
        : null;

  return (
    <div className="cs-egw-root" data-lens={lens}>
      <div className="cs-egw-lens-bar">
        <div className="cs-egw-lens-pills" role="tablist" aria-label="架构视图">
          <button
            type="button"
            role="tab"
            title="3D 模块拓扑"
            aria-selected={lens === '3d'}
            className={`cs-egw-lens-tab ${lens === '3d' ? 'is-active' : ''}`}
            onClick={() => setLens('3d')}
          >
            <Boxes size={15} aria-hidden="true" />
            <span>3D</span>
          </button>

          <button
            type="button"
            role="tab"
            title="2D 模块依赖图"
            aria-selected={lens === '2d'}
            className={`cs-egw-lens-tab ${lens === '2d' ? 'is-active' : ''}`}
            onClick={() => setLens('2d')}
          >
            <Network size={15} aria-hidden="true" />
            <span>2D 泳道</span>
          </button>

          {blueprintSlot ? (
            <button
              type="button"
              role="tab"
              title="Mermaid 架构图与时序图"
              aria-selected={lens === 'blueprint'}
              className={`cs-egw-lens-tab ${lens === 'blueprint' ? 'is-active' : ''}`}
              onClick={() => setLens('blueprint')}
            >
              <GitFork size={15} aria-hidden="true" />
              <span>Mermaid</span>
            </button>
          ) : null}
        </div>

        <div className="cs-egw-lens-hint">
          {localWorkingTree && localWorkingTree.changedCount > 0 && (
            <button
              type="button"
              aria-pressed={diffBlastActive}
              className={`cs-egw-diff-blast-toggle ${diffBlastActive ? 'is-active' : ''}`}
              onClick={() => setDiffBlastActive((v) => !v)}
              title="在架构沙盘中点亮本机当前未提交的所有 Git Diff 改动文件及其上下游波及范围"
            >
              <span className="cs-egw-blast-dot" aria-hidden="true" />
              <span>透视未提交改动影响面 ({localWorkingTree.changedCount})</span>
            </button>
          )}
          <button
            type="button"
            className="button button-secondary"
            onClick={() => onDrawerOpenChange(true)}
          >
            <FileCode2 size={14} aria-hidden="true" />
            <span>模块源码</span>
          </button>
        </div>
      </div>

      {diffBlastActive && localWorkingTree && localWorkingTree.changedCount > 0 && (
        <section className="cs-egw-diff-blast-banner" aria-label="本机未提交改动联合爆炸半径">
          <div className="cs-egw-diff-blast-main">
            <strong>
              Live Diff Blast Radius · 当前工作树 {localWorkingTree.changedCount} 处未提交变更联合影响面
            </strong>
            {localWorkingTree.diffBlastRadius ? (
              <div className="cs-egw-diff-blast-metrics">
                <span className="cs-egw-blast-chip is-focus">
                  震源源码 {localWorkingTree.diffBlastRadius.changedPaths.length}
                </span>
                <span className="cs-egw-blast-chip is-hop1">
                  1-Hop 直接调用方 {localWorkingTree.diffBlastRadius.directDependents.length}
                </span>
                <span className="cs-egw-blast-chip is-hop2">
                  2-Hop 级联上游 {localWorkingTree.diffBlastRadius.transitiveDependents.length}
                </span>
                {localWorkingTree.diffBlastRadius.reverseEdgesTouched.length > 0 && (
                  <span className="cs-egw-blast-chip is-reverse">
                    触及逆向耦合 {localWorkingTree.diffBlastRadius.reverseEdgesTouched.length}
                  </span>
                )}
                <span className="cs-egw-blast-chip">
                  影响风险分 {localWorkingTree.diffBlastRadius.riskScore}/100
                </span>
              </div>
            ) : null}
          </div>

          {localWorkingTree.diffBlastRadius &&
            (localWorkingTree.diffBlastRadius.affectedEndpoints.length > 0 ||
              localWorkingTree.diffBlastRadius.recommendedTestFiles.length > 0) && (
              <div className="cs-egw-diff-blast-links">
                {localWorkingTree.diffBlastRadius.affectedEndpoints.slice(0, 4).map((ep) => (
                  <button
                    key={`${ep.method}:${ep.path}`}
                    type="button"
                    className="cs-egw-blast-ep"
                    onClick={() => handleSelectModulePath(ep.sourceFile)}
                    title={`受波及接口所在文件：${ep.sourceFile}`}
                  >
                    <b>{ep.method}</b> <code>{ep.path}</code>
                  </button>
                ))}
                {localWorkingTree.diffBlastRadius.recommendedTestFiles.slice(0, 4).map((testPath) => (
                  <button
                    key={testPath}
                    type="button"
                    className="cs-egw-blast-test"
                    onClick={() =>
                      onJumpToTestFile ? onJumpToTestFile(testPath) : handleSelectModulePath(testPath)
                    }
                    title="建议优先运行回归验证的关联测试"
                  >
                    建议回归测试：<code>{extractShortFileName(testPath, true)}</code> →
                  </button>
                ))}
              </div>
            )}
        </section>
      )}

      {lens === 'blueprint' && blueprintSlot ? (
        <div className="cs-egw-blueprint-stage">{blueprintSlot}</div>
      ) : (
        <div className="cs-egw-bento">
          <div className="cs-egw-canvas-viewport">
            {lens === '3d' ? (
              <HolographicCodeGalaxy
                files={files}
                nodes={graphNodes}
                edges={graphEdges}
                fileRisks={fileRisks}
                patchedFiles={patchedFiles}
                highlightedPaths={highlightedGraphPaths}
                focusPaths={diffBlastActive && localWorkingTree ? localWorkingTree.changedPaths : undefined}
                activeFilePath={selectedPath || null}
                onSelectPath={handleSelectModulePath}
                hudRightSlot={sourceSearchControls}
              />
            ) : (
              <ArchitectureConstellation
                nodes={graphNodes}
                edges={graphEdges}
                highlightedPaths={
                  diffBlastActive && localWorkingTree
                    ? Array.from(
                        new Set([
                          ...highlightedGraphPaths,
                          ...localWorkingTree.changedPaths,
                          ...(localWorkingTree.diffBlastRadius?.directDependents ?? []),
                        ]),
                      )
                    : highlightedGraphPaths
                }
                activeFilePath={selectedPath || null}
                onSelectPath={handleSelectModulePath}
                embedded
                hudRightSlot={sourceSearchControls}
              />
            )}
          </div>

          <nav className="cs-egw-filmstrip" aria-label="源码文件导航">
            <div className="cs-egw-film-meta">
              <span className="cs-egw-film-count" title="当前匹配模块数">
                {filteredFiles.length} 模块
              </span>
              <input
                type="text"
                className="cs-egw-film-filter"
                value={moduleFilter}
                onChange={(e) => setModuleFilter(e.target.value)}
                placeholder="筛选文件…"
                aria-label="按路径过滤工程源码文件"
              />
            </div>

            <div
              ref={filmTrackRef}
              className="cs-egw-film-track"
              onWheel={handleFilmWheel}
            >
              {filteredFiles.map((file) => {
                const isSelected = isModulePathMatch(selectedPath, file.path);
                const isRagHit = isPathHighlighted(file.path);
                const blastHop = impactAnalysis.affectedPathHopMap.get(file.path);
                const layerMeta = inferModuleLayerMeta(file.path, graphNodes.find(node => node.path === file.path)?.group);
                const shortName = extractShortFileName(file.path, true);
                const degree = fileDegreeMap.get(file.path) ?? 0;
                const litBars = degree >= 3 ? 3 : degree >= 1 ? 2 : 1;

                const btnClasses = [
                  'studio-file-btn',
                  isRagHit ? 'is-rag-hit' : '',
                  blastHop === 1 ? 'is-blast-1hop' : '',
                  blastHop && blastHop >= 2 ? 'is-blast-2hop' : '',
                ]
                  .filter(Boolean)
                  .join(' ');

                return (
                  <button
                    key={file.path}
                    ref={(el) => {
                      if (el) {
                        itemBtnRefs.current.set(file.path, el);
                      } else {
                        itemBtnRefs.current.delete(file.path);
                      }
                    }}
                    type="button"
                    className={btnClasses}
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => handleSelectModulePath(file.path)}
                    title={
                      blastHop
                        ? `${file.path} · 距选中模块 ${blastHop} 跳（上游）`
                        : `${file.path} · ${layerMeta.badge}`
                    }
                  >
                    <span
                      className={`cs-egw-tone-dot tone-${layerMeta.tone}`}
                      aria-hidden="true"
                    />
                    <span className="cs-egw-film-name">{shortName}</span>
                    <span
                      className={`cs-egw-heat-bars ${degree >= 4 ? 'is-hot' : ''}`}
                      aria-hidden="true"
                    >
                      <i className={litBars >= 1 ? 'is-lit' : ''} />
                      <i className={litBars >= 2 ? 'is-lit' : ''} />
                      <i className={litBars >= 3 ? 'is-lit' : ''} />
                    </span>
                  </button>
                );
              })}
            </div>
          </nav>
        </div>
      )}

      <StudioCodeDrawer
        open={drawerOpen}
        onOpenChange={onDrawerOpenChange}
        title="模块调用影响与源码检视"
        selectedPath={selectedPath}
        files={files}
        onSelectFile={handleSelectModulePath}
        badgeCount={currentFileFindingCount}
      >
        <div className="cs-egw-drawer-content">
          {selectedPath ? (
            <>
              <header className="cs-egw-xray-bar">
                <div className="cs-egw-xray-module" title={selectedPath}>
                  <span
                    className={`cs-egw-layer-badge tone-${impactAnalysis.currentLayer.tone}`}
                  >
                    {impactAnalysis.currentLayer.badge}
                  </span>
                  <strong className="cs-egw-module-short">
                    {extractShortFileName(selectedPath, true)}
                  </strong>
                  {currentFileFindingCount > 0 ? (
                    <span
                      className="cs-egw-risk-chip"
                      title="查看源码中的审查标注"
                    >
                      <AlertTriangle size={10} aria-hidden="true" />
                      <span>{currentFileFindingCount} 条审查发现</span>
                    </span>
                  ) : null}
                </div>

                <Link
                  href={`/studio?file=${encodeURIComponent(selectedPath)}`}
                  className="cs-egw-agent-cta"
                  title="在代码审查工作台打开此文件"
                >
                  <span>审查模块代码</span>
                </Link>
              </header>

              <section
                className="cs-egw-impact-card"
                aria-label="模块依赖与改动影响"
              >
                <div className="cs-egw-impact-grid">
                  <div className="cs-egw-gauge-cell">
                    <span className="cs-egw-gauge-label">上游引用方</span>
                    <strong className="cs-egw-gauge-value">
                      {impactAnalysis.directCount} 个直接 / {impactAnalysis.cascadeCount} 个间接
                    </strong>
                  </div>

                  <div className="cs-egw-gauge-cell">
                    <span className="cs-egw-gauge-label">关联 API 路由</span>
                    <strong className="cs-egw-gauge-value">
                      {impactAnalysis.affectedApiRoutes.length > 0
                        ? `${impactAnalysis.affectedApiRoutes.length} 个上游路由模块`
                        : impactAnalysis.isSelfApi
                          ? '当前模块是路由入口'
                          : '未发现上游路由模块'}
                    </strong>

                    {impactAnalysis.affectedApiRoutes.length > 0 ? (
                      <div className="cs-egw-route-pills" aria-label="上游 API 路由模块">
                        {impactAnalysis.affectedApiRoutes.slice(0, 3).map((routePeer) => (
                          <button
                            key={routePeer.fullPath}
                            type="button"
                            className="cs-egw-route-pill"
                            onClick={() => handleSelectModulePath(routePeer.fullPath)}
                            title={routePeer.fullPath}
                          >
                            {routePeer.shortName}
                          </button>
                        ))}
                        {impactAnalysis.affectedApiRoutes.length > 3 ? (
                          <span className="cs-egw-route-more">
                            +{impactAnalysis.affectedApiRoutes.length - 3}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  <div className="cs-egw-gauge-cell is-full-span">
                    <div className="cs-egw-symbols-head">
                      <span className="cs-egw-gauge-label">
                        源码符号
                        {exportedSymbols.length > 0 ? (
                          <em className="cs-egw-symbol-count">{exportedSymbols.length}</em>
                        ) : null}
                      </span>
                      <span className="cs-egw-symbols-hint">
                        {focusedSymbol
                          ? `已定位 ${focusedSymbol.name} · 第 ${focusedSymbol.line} 行`
                          : exportedSymbols.length > 0
                            ? '选择符号定位到定义行'
                            : null}
                      </span>
                    </div>

                    {exportedSymbols.length > 0 ? (
                      <div className="cs-egw-symbol-rail" role="group" aria-label="定位源码符号">
                        {exportedSymbols.map((sym) => {
                          const isFocused =
                            focusedSymbol?.name === sym.name && focusedSymbol?.line === sym.line;
                          return (
                            <button
                              key={`${sym.name}-${sym.line}`}
                              type="button"
                              className={`cs-egw-symbol-pill kind-${sym.kind} ${
                                isFocused ? 'is-active' : ''
                              }`}
                              aria-pressed={isFocused}
                              onClick={() => handleJumpToSymbol(sym)}
                              title={`点击跳转并高亮第 ${sym.line} 行：${sym.name}`}
                            >
                              <span className="cs-egw-symbol-name">
                                {sym.kind === 'fn' ? `${sym.name}()` : sym.name}
                              </span>
                              <span className="cs-egw-symbol-line">L{sym.line}</span>
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <span className="cs-egw-symbols-empty">
                        {loadingFile
                          ? '正在读取源码…'
                          : '当前文件未识别到可定位的符号'}
                      </span>
                    )}
                  </div>
                </div>

                <div
                  className="cs-egw-micro-stage"
                  role="region"
                  aria-label="模块上下游依赖"
                >
                  <MicroDependencyTopologySvg
                    currentShortName={extractShortFileName(selectedPath)}
                    currentFullPath={selectedPath}
                    inbound={impactAnalysis.inbound}
                    outbound={impactAnalysis.outbound}
                    totalAffectedCount={impactAnalysis.totalAffectedCount}
                    expandedSide={expandedPeerSide}
                    onToggleExpand={(side) =>
                      setExpandedPeerSide((prev) => (prev === side ? null : side))
                    }
                    onSelectPeer={handleSelectModulePath}
                  />

                  {overflowPeers && overflowPeers.length > 2 ? (
                    <div className="cs-egw-overflow-drawer">
                      <span className="cs-egw-overflow-tag">
                        {expandedPeerSide === 'in' ? '全部直接引用方' : '全部直接依赖'}
                      </span>
                      {overflowPeers.map((peer) => (
                        <button
                          key={peer.fullPath}
                          type="button"
                          className="cs-egw-overflow-pill"
                          onClick={() => handleSelectModulePath(peer.fullPath)}
                          title={peer.fullPath}
                        >
                          <span
                            className={`cs-egw-tone-dot tone-${peer.layerTone}`}
                            aria-hidden="true"
                          />
                          <span>{peer.shortName}</span>
                        </button>
                      ))}
                      <button
                        type="button"
                        className="cs-egw-overflow-close"
                        aria-label="收起完整依赖列表"
                        onClick={() => setExpandedPeerSide(null)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </div>
                  ) : null}
                </div>
              </section>

              <div ref={inspectorSlotRef} className="cs-egw-inspector-slot">
                <CodeInspector
                  path={selectedPath}
                  language={activeFileMeta?.language}
                  content={
                    loadingFile ? '// 正在读取模块源码...' : fileContent || '// 空文件'
                  }
                  highlightRanges={mergedHighlightRanges}
                  findings={findings}
                  onCopy={() => onNotify?.(`已复制源码：${selectedPath}`)}
                />
              </div>
            </>
          ) : (
            <div className="cs-egw-empty-inspector">
              <FileCode2 size={22} aria-hidden="true" />
              <span>选择模块以查看依赖关系和源码</span>
              {files.length > 0 ? (
                <button
                  type="button"
                  className="cs-egw-preset-pill is-active"
                  onClick={() => handleSelectModulePath(files[0].path)}
                >
                  查看 {extractShortFileName(files[0].path)}
                </button>
              ) : null}
            </div>
          )}
        </div>
      </StudioCodeDrawer>
    </div>
  );
}
