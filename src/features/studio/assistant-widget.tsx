'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { usePathname, useRouter } from 'next/navigation';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowRight,
  Boxes,
  Compass,
  Cpu,
  ExternalLink,
  FileCode2,
  FileJson,
  FlaskConical,
  FolderGit2,
  Maximize2,
  MessageSquareCode,
  Mic,
  MicOff,
  Minimize2,
  Network,
  Play,
  PlugZap,
  RotateCcw,
  ScanLine,
  Send,
  ShieldAlert,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { RagQueryTrace, RagSearchHit } from '@/contracts/rag';
import type { StudioContextResponse, StudioStreamEvent } from '@/contracts/studio';
import { changed } from '@/features/workbench/client';
import { CareCoreMascot, MascotTrailCanvas, type MascotMood } from './assistant-mascot';
import { edgeRerankRagHitsWorker, startVoiceDictation } from './client-capabilities';
import {
  clampPetPosition,
  computeChatAnchorRect,
  computeRadialFanLayout,
  getDefaultPetPosition,
  type PetPosition,
} from './radial-menu';
import { VoiceWaveform } from './voice-waveform';
import './assistant-widget.css';

interface RecommendedAction {
  id: string;
  label: string;
  href: string;
  icon: 'explore' | 'arch' | 'api' | 'tests' | 'review' | 'audit' | 'mcp' | 'drafts';
}

interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  telemetry?: string;
  hits?: Array<RagSearchHit & { edgeSimilarity?: number }>;
  actions?: RecommendedAction[];
}

interface RadialQuickEntry {
  id: string;
  label: string;
  hint: string;
  kind: 'chat' | 'navigate';
  href?: string;
  accent?: boolean;
  icon: 'chat' | 'explore' | 'workbench' | 'mcp';
}

const PET_STORAGE_KEY = 'repocare.assistant.petPos.v1';
const PET_SIZE = 52;

const RADIAL_ENTRIES: RadialQuickEntry[] = [
  {
    id: 'qa-chat',
    label: '代码问答',
    hint: '基于仓库源码检索与解答',
    kind: 'chat',
    accent: true,
    icon: 'chat',
  },
  {
    id: 'explore-map',
    label: '依赖关系图',
    hint: '查看模块调用链与影响面',
    kind: 'navigate',
    href: '/studio?panel=explore',
    icon: 'explore',
  },
  {
    id: 'workbench-hub',
    label: '代码审查',
    hint: '排查漏洞与行内补丁修复',
    kind: 'navigate',
    href: '/studio',
    icon: 'workbench',
  },
  {
    id: 'mcp-console',
    label: 'MCP 工具',
    hint: '连接本地 IDE 与试跑工具',
    kind: 'navigate',
    href: '/settings?section=mcp',
    icon: 'mcp',
  },
];

const PRESET_QUESTIONS: Array<{ badge: string; text: string }> = [
  { badge: '接口', text: '当前项目有哪些对外暴露的 API 接口？' },
  { badge: '风险', text: '找出代码里的安全与边界隐患所在文件' },
  { badge: '调用链', text: '梳理核心路由与业务服务之间的调用顺序' },
  { badge: '测试', text: '如何为当前核心模块补充边界单元测试？' },
];

const STUDIO_SHORTCUTS: Array<{ label: string; href: string }> = [
  { label: '代码审查', href: '/studio' },
  { label: '依赖关系图', href: '/studio?panel=explore' },
  { label: '单元测试', href: '/studio?panel=testing' },
  { label: 'API 调试', href: '/studio?panel=api' },
];

/**
 * 构建支持 SVG 安全扇区弧线渲染的 SVG path 数据。
 */
function describeArcPath(
  cx: number,
  cy: number,
  radius: number,
  startDeg: number,
  endDeg: number,
): string {
  const span = Math.abs(endDeg - startDeg);
  if (span >= 359) {
    return `M ${cx - radius} ${cy} A ${radius} ${radius} 0 1 0 ${cx + radius} ${cy} A ${radius} ${radius} 0 1 0 ${cx - radius} ${cy}`;
  }
  const startRad = (startDeg * Math.PI) / 180;
  const endRad = (endDeg * Math.PI) / 180;
  const x1 = cx + radius * Math.cos(startRad);
  const y1 = cy + radius * Math.sin(startRad);
  const x2 = cx + radius * Math.cos(endRad);
  const y2 = cy + radius * Math.sin(endRad);
  const largeArc = span > 180 ? 1 : 0;
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${radius} ${radius} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

/**
 * 根据用户提问与检索回复内容，智能推断并推荐项目内可直接操作的功能入口。
 */
function buildRecommendedActions(
  question: string,
  answer: string,
  hasProject: boolean,
): RecommendedAction[] {
  if (!hasProject) return [{ id: 'connect-project', label: '连接项目', href: '/projects', icon: 'arch' }];
  const combined = `${question} ${answer}`.toLowerCase();
  const actions: RecommendedAction[] = [];
  const push = (item: RecommendedAction) => {
    if (!actions.some((a) => a.id === item.id)) actions.push(item);
  };

  if (/架构|拓扑|依赖|星图|模块|调用链|overview|mermaid/.test(combined)) {
    push({
      id: 'explore-map',
      label: '查看架构与依赖图',
      href: '/studio?panel=explore',
      icon: 'explore',
    });
    push({
      id: 'gen-arch',
      label: '生成 Mermaid 架构与时序图',
      href: '/studio?panel=explore&mode=architecture',
      icon: 'arch',
    });
  }

  if (/api|接口|路由|openapi|swagger|endpoint|http|rest|fastapi/.test(combined)) {
    push({
      id: 'gen-api',
      label: '前往 API 调试与文档',
      href: '/studio?panel=api',
      icon: 'api',
    });
  }

  if (/安全|漏洞|风险|鉴权|sql|xss|密钥|审查|review|audit|体检/.test(combined)) {
    push({
      id: 'code-review',
      label: '前往代码审查修复',
      href: '/studio',
      icon: 'review',
    });
    push({
      id: 'project-audit',
      label: '前往项目体检',
      href: '/audit',
      icon: 'audit',
    });
  }

  if (/测试|单测|单元测试|pytest|vitest|覆盖|test/.test(combined)) {
    push({
      id: 'gen-tests',
      label: '前往单元测试生成',
      href: '/studio?panel=testing',
      icon: 'tests',
    });
  }

  if (/mcp|协议|json-rpc|端侧|worker|webgpu|模型|设置|key/.test(combined)) {
    push({
      id: 'open-mcp',
      label: '查看 MCP 协议接入',
      href: '/settings?section=mcp',
      icon: 'mcp',
    });
  }

  if (/草稿|交付|diff|保存|issue|pr|协作/.test(combined)) {
    push({
      id: 'open-drafts',
      label: '前往草稿与交付',
      href: '/improvements',
      icon: 'drafts',
    });
  }

  if (actions.length === 0) {
    push({ id: 'explore-map', label: '架构与依赖图', href: '/studio?panel=explore', icon: 'explore' });
    push({ id: 'code-review', label: '代码审查', href: '/studio', icon: 'review' });
    push({ id: 'open-mcp', label: 'MCP 协议接入', href: '/settings?section=mcp', icon: 'mcp' });
  }

  return actions.slice(0, 3);
}

function renderActionIcon(kind: RecommendedAction['icon']) {
  switch (kind) {
    case 'explore':
    case 'arch':
      return <Boxes size={13} />;
    case 'api':
      return <FileJson size={13} />;
    case 'tests':
      return <FlaskConical size={13} />;
    case 'review':
      return <ShieldAlert size={13} />;
    case 'audit':
      return <ScanLine size={13} />;
    case 'mcp':
      return <Cpu size={13} />;
    case 'drafts':
      return <FileCode2 size={13} />;
  }
}

function renderRadialIcon(kind: RadialQuickEntry['icon']) {
  switch (kind) {
    case 'chat':
      return <MessageSquareCode size={19} strokeWidth={2} />;
    case 'explore':
      return <Network size={18} strokeWidth={1.9} />;
    case 'workbench':
      return <Boxes size={18} strokeWidth={1.9} />;
    case 'mcp':
      return <PlugZap size={18} strokeWidth={1.9} />;
  }
}

/**
 * 全站交互式品牌桌宠「CareCore · 瓷核小智」与环形扇面/对话舱小助手。
 * - 支持页面内自由鼠标/触控拖拽、惯性物理倾角、星尘粒子尾迹与停靠记忆；
 * - 单击桌宠以所在屏幕区域自动适配 360° 菱形星环或边缘舒展单弧展开（AI 问答 + 3 项核心工坊入口）；
 * - 支持一键弹出伴随式 Codebase RAG 对话舱，兼容语音、扩宽阅读、源代码切片与功能直达跳转。
 */
export function CodeAssistantWidget({ onNotify }: { onNotify?: (message: string) => void }) {
  const router = useRouter();
  const pathname = usePathname();
  const [mounted, setMounted] = useState(false);
  const [viewMode, setViewMode] = useState<'collapsed' | 'fan' | 'chat'>('collapsed');
  const [expanded, setExpanded] = useState(false);
  const [viewport, setViewport] = useState<{ w: number; h: number }>({ w: 1280, h: 800 });
  const [petPos, setPetPos] = useState<PetPosition>({ x: 1184, y: 704 });

  // 桌宠拖拽与动态神态状态
  const [isDragging, setIsDragging] = useState(false);
  const [isHoverPet, setIsHoverPet] = useState(false);
  const [dragTiltDeg, setDragTiltDeg] = useState(0);
  const [hoveredEntryIdx, setHoveredEntryIdx] = useState<number | null>(null);

  // 对话与 RAG 状态
  const [context, setContext] = useState<StudioContextResponse | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [executingAgentTask, setExecutingAgentTask] = useState<'audit-batch' | 'code-fix' | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [listening, setListening] = useState(false);

  const fabRef = useRef<HTMLButtonElement | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stopVoiceRef = useRef<(() => void) | null>(null);

  // 拖拽状态追踪 Ref（用于区分微抖动点击 vs 实际拖拽移动）
  const dragSessionRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startPetX: number;
    startPetY: number;
    lastClientX: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);

  // 客户端初始化视口与持久化桌宠位置（避免 SSR Hydration mismatch 及首帧 0 尺寸误落左上角遮挡品牌 Logo）
  useEffect(() => {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    setViewport({ w: vw, h: vh });

    let initial = getDefaultPetPosition(vw, vh, PET_SIZE);
    try {
      const saved = window.localStorage.getItem(PET_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<PetPosition>;
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
          const candidate = clampPetPosition(parsed.x, parsed.y, vw, vh, PET_SIZE);
          const overlapsBrandLogo = vw > 760 && candidate.x < 220 && candidate.y < 88;
          if (!overlapsBrandLogo) {
            initial = candidate;
          }
        }
      }
    } catch {
      // 忽略无效存储，使用默认停靠位
    }
    setPetPos(initial);
    setMounted(true);

    const onResize = () => {
      const nextW = window.innerWidth;
      const nextH = window.innerHeight;
      if (nextW < 200 || nextH < 200) return;
      setViewport({ w: nextW, h: nextH });
      setPetPos((prev) => {
        if (prev.x <= 20 && prev.y <= 20) {
          return getDefaultPetPosition(nextW, nextH, PET_SIZE);
        }
        return clampPetPosition(prev.x, prev.y, nextW, nextH, PET_SIZE);
      });
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const refreshContext = useCallback(async () => {
    try {
      const res = await fetch('/api/workbench/studio', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as StudioContextResponse;
      setContext(data);
    } catch {
      // 网络波动时静默保持上一态
    }
  }, []);

  useEffect(() => {
    if (viewMode === 'chat' || viewMode === 'fan') {
      void refreshContext();
    }
  }, [viewMode, refreshContext]);

  useEffect(() => {
    const onProjectChange = () => {
      setContext(null);
      if (viewMode === 'chat' || viewMode === 'fan') void refreshContext();
    };
    window.addEventListener('repocare-project-change', onProjectChange);
    return () => window.removeEventListener('repocare-project-change', onProjectChange);
  }, [refreshContext, viewMode]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      stopVoiceRef.current?.();
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (viewMode !== 'chat' || !scrollBodyRef.current) return;
    scrollBodyRef.current.scrollTop = scrollBodyRef.current.scrollHeight;
  }, [viewMode, messages]);

  const askQuestion = useCallback(
    async (rawQuestion: string) => {
      const question = rawQuestion.trim();
      if (!question || busy) return;

      const userMsgId = `u-${Date.now()}`;
      const botMsgId = `a-${Date.now() + 1}`;
      setInput('');
      setBusy(true);

      setMessages((prev) => [
        ...prev,
        { id: userMsgId, role: 'user', content: question },
        { id: botMsgId, role: 'assistant', content: '正在检索代码索引并分析中...' },
      ]);

      let latestCtx = context;
      if (!latestCtx) {
        try {
          const res = await fetch('/api/workbench/studio', { cache: 'no-store' });
          if (res.ok) latestCtx = (await res.json()) as StudioContextResponse;
          if (latestCtx) setContext(latestCtx);
        } catch {
          // 忽略上下文拉取失败
        }
      }

      if (!latestCtx?.project) {
        const guideActions = buildRecommendedActions(question, question, false);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? {
                  ...m,
                  content:
                    '请先连接项目。',
                  actions: guideActions,
                }
              : m,
          ),
        );
        setBusy(false);
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      // 步骤 1：混合 RAG 检索 + 端侧 Worker 128D 二次语义重排
      let rerankedHits: Array<RagSearchHit & { edgeSimilarity?: number }> = [];
      let telemetryLabel = '';

      try {
        const ragRes = await fetch('/api/workbench/studio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            action: 'rag-search',
            query: question.slice(0, 500),
            topK: 6,
          }),
        });
        if (ragRes.ok) {
          const ragData = (await ragRes.json()) as { trace?: RagQueryTrace };
          if (ragData.trace?.hits) {
            const workerReport = await edgeRerankRagHitsWorker(question, ragData.trace.hits);
            rerankedHits = workerReport.hits.slice(0, 4);
            const engineName = workerReport.engine === 'web-worker' ? 'Worker 128D' : '端侧内核';
            telemetryLabel = `${engineName} ${workerReport.elapsedMs.toFixed(2)}ms · 命中 ${rerankedHits.length}/${ragData.trace.totalChunks} 切片`;
          }
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          setBusy(false);
          return;
        }
      }

      // 步骤 2：SSE 流式回答
      let accContent = '';
      try {
        const streamRes = await fetch('/api/workbench/studio/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            mode: 'chat',
            prompt: question,
            preferLocalEngine: !latestCtx.modelConfigured,
          }),
        });

        if (!streamRes.ok || !streamRes.body) {
          throw new Error(`流式接口返回状态 ${streamRes.status}`);
        }

        const reader = streamRes.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        const consumeBlock = (block: string) => {
          const lines = block.split('\n').filter((line) => line.startsWith('data: '));
          for (const line of lines) {
            let event: StudioStreamEvent;
            try {
              event = JSON.parse(line.slice(6)) as StudioStreamEvent;
            } catch {
              continue;
            }
            if (event.type === 'delta') {
              accContent += event.text;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === botMsgId
                    ? {
                        ...m,
                        content: accContent,
                        telemetry: telemetryLabel || m.telemetry,
                        hits: rerankedHits.slice(0, 3),
                      }
                    : m,
                ),
              );
            } else if (event.type === 'error') {
              throw new Error(event.message);
            }
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.trim()) consumeBlock(buffer);
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            consumeBlock(block);
          }
        }

        const finalText = accContent.trim() || '已完成代码检索，可点击下方源码位置或推荐功能进一步处理。';
        const actions = buildRecommendedActions(question, finalText, true);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? {
                  ...m,
                  content: finalText,
                  telemetry: telemetryLabel,
                  hits: rerankedHits.slice(0, 3),
                  actions,
                }
              : m,
          ),
        );
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          const errorReason = err instanceof Error ? err.message : '未知异常';
          const preserved = accContent.trim();
          const fallbackContent = preserved
            ? `${preserved}\n\n---\n*流式传输中断（${errorReason}），已为您保留上方已生成内容。*`
            : rerankedHits.length > 0
              ? `已从当前工程检索到 ${rerankedHits.length} 处关联切片（${telemetryLabel}），点击下方文件切片可直达源码检视。`
              : `问答请求未能完成：${errorReason}`;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === botMsgId
                ? {
                    ...m,
                    content: fallbackContent,
                    telemetry: telemetryLabel || undefined,
                    hits: rerankedHits.slice(0, 3),
                    actions: buildRecommendedActions(question, preserved || question, true),
                  }
                : m,
            ),
          );
        }
      } finally {
        setBusy(false);
      }
    },
    [busy, context],
  );

  // 允许外部模块（如体检建议、Issue/PR 详情、项目概览）直达展开悬浮问答舱
  useEffect(() => {
    const onOpenAssistant = (event: Event) => {
      const detail = (event as CustomEvent<{ question?: string }>).detail;
      setViewMode('chat');
      if (detail?.question) {
        void askQuestion(detail.question);
      }
    };
    window.addEventListener('repocare-open-assistant', onOpenAssistant);
    return () => window.removeEventListener('repocare-open-assistant', onOpenAssistant);
  }, [askQuestion]);

  // Esc 快捷键收起扇形星盘或问答对话舱并交还焦点给桌宠主体
  useEffect(() => {
    if (viewMode === 'collapsed') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setViewMode('collapsed');
        setHoveredEntryIdx(null);
        requestAnimationFrame(() => fabRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [viewMode]);

  // 统一推进与结束拖拽坐标（支持元素捕获通道与 window 兜底监听协同）
  const advanceDragMove = useCallback((clientX: number, clientY: number, pointerId: number) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== pointerId) return;

    const totalDx = clientX - session.startClientX;
    const totalDy = clientY - session.startClientY;

    if (!session.moved && Math.hypot(totalDx, totalDy) < 6) {
      return;
    }

    if (!session.moved) {
      session.moved = true;
      setIsDragging(true);
      setViewMode((cur) => (cur === 'fan' ? 'collapsed' : cur));
    }

    const stepDx = clientX - session.lastClientX;
    session.lastClientX = clientX;
    setDragTiltDeg(Math.max(-14, Math.min(14, stepDx * 1.15)));

    const nextPos = clampPetPosition(
      session.startPetX + totalDx,
      session.startPetY + totalDy,
      window.innerWidth,
      window.innerHeight,
      PET_SIZE,
    );
    setPetPos(nextPos);
  }, []);

  const completeDragSession = useCallback((clientX: number, clientY: number, pointerId: number) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== pointerId) return;
    const wasMoved = session.moved;
    dragSessionRef.current = null;

    setIsDragging(false);
    setDragTiltDeg(0);

    if (wasMoved) {
      suppressNextClickRef.current = true;
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
      }
      suppressTimerRef.current = window.setTimeout(() => {
        suppressNextClickRef.current = false;
        suppressTimerRef.current = null;
      }, 0);

      const finalPos = clampPetPosition(
        session.startPetX + (clientX - session.startClientX),
        session.startPetY + (clientY - session.startClientY),
        window.innerWidth,
        window.innerHeight,
        PET_SIZE,
      );
      setPetPos(finalPos);
      try {
        window.localStorage.setItem(PET_STORAGE_KEY, JSON.stringify(finalPos));
      } catch {
        // 隐私模式静默跳过写入
      }
    }
  }, []);

  // Pointer 桌宠拖拽处理（重置点击抑制态、阻止原生选中并先建会话再安全捕获）
  const handlePetPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
    suppressNextClickRef.current = false;
    dragSessionRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPetX: petPos.x,
      startPetY: petPos.y,
      lastClientX: e.clientX,
      moved: false,
    };
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // 合成事件或无指针捕获环境下优雅退化至 window 监听
    }
  };

  const handlePetPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    advanceDragMove(e.clientX, e.clientY, e.pointerId);
  };

  const handlePetPointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      }
    } catch {
      // 忽略释放异常
    }
    completeDragSession(e.clientX, e.clientY, e.pointerId);
  };

  useEffect(() => {
    const onWindowPointerMove = (e: PointerEvent) => {
      advanceDragMove(e.clientX, e.clientY, e.pointerId);
    };
    const onWindowPointerUp = (e: PointerEvent) => {
      completeDragSession(e.clientX, e.clientY, e.pointerId);
    };

    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerUp);
    return () => {
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerUp);
    };
  }, [advanceDragMove, completeDragSession]);

  function handleResetPosition() {
    const def = getDefaultPetPosition(viewport.w, viewport.h, PET_SIZE);
    setPetPos(def);
    try {
      window.localStorage.setItem(PET_STORAGE_KEY, JSON.stringify(def));
    } catch {
      // 忽略写入异常
    }
    onNotify?.('CareCore 桌宠已复位至默认右下角停靠位。');
  }

  /**
   * 在全局助手内直接驱动后端 pi-Agent 批量起草体检缺失的治理文件并写入草稿中心。
   */
  async function handleExecuteAuditRemediationInChat() {
    const runId = context?.auditSummary?.runId;
    if (!runId || executingAgentTask || busy) return;
    setExecutingAgentTask('audit-batch');
    const botId = `act-audit-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: 'user', content: '为当前体检待完善项自动起草修复文件并存入草稿箱' },
      { id: botId, role: 'assistant', content: '正在读取仓库快照与脚本配置起草文件…' },
    ]);

    try {
      const res = await fetch(`/api/audit/runs/${encodeURIComponent(runId)}/remediate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'draft-batch' }),
      });
      const data = (await res.json()) as {
        error?: string;
        savedCount?: number;
        proposals?: Array<{ checkTitle: string; targetPath: string; rationale: string }>;
      };
      if (!res.ok) throw new Error(data.error || '起草未完成');

      changed();
      await refreshContext();
      const lines = (data.proposals || []).map(
        (p) => `- \`${p.targetPath}\`（${p.checkTitle}）：${p.rationale}`,
      );
      const summaryMd = [
        `已完成快照核对并向草稿箱写入 **${data.savedCount || 0} 份** 改进文件：`,
        '',
        ...lines,
      ].join('\n');

      setMessages((prev) =>
        prev.map((m) =>
          m.id === botId
            ? {
                ...m,
                content: summaryMd,
                telemetry: 'pi-Agent 快照探查 + 草稿质量校验通过',
                actions: [
                  {
                    id: 'open-drafts',
                    label: '打开草稿与交付审阅',
                    href: '/improvements',
                    icon: 'drafts',
                  },
                  {
                    id: 'project-audit',
                    label: '查看体检报告',
                    href: `/audit?run=${encodeURIComponent(runId)}&tab=report`,
                    icon: 'audit',
                  },
                ],
              }
            : m,
        ),
      );
    } catch (err) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === botId
            ? {
                ...m,
                content: `自动起草未能完成：${err instanceof Error ? err.message : '请求失败'}`,
              }
            : m,
        ),
      );
    } finally {
      setExecutingAgentTask(null);
    }
  }

  /**
   * 在全局助手内直接执行代码安全补丁修复并运行隔离沙箱回归断言。
   */
  async function handleExecuteCodeFixInChat() {
    if (!context?.project || executingAgentTask || busy) return;
    setExecutingAgentTask('code-fix');
    const riskyTarget =
      context.fileRisks?.find((r) => r.issueCount > 0)?.path || context.files[0]?.path || '';
    const botId = `act-fix-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: 'user', content: '修复当前源码安全隐患并复查静态规则' },
      { id: botId, role: 'assistant', content: '正在写入安全修复建议并复查源码静态规则…' },
    ]);

    try {
      const fixRes = await fetch('/api/workbench/studio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'apply-patch', fixAll: true }),
      });
      const fixData = await fixRes.json();
      if (!fixRes.ok) throw new Error(fixData.error || '补丁写入失败');

      const testRes = await fetch('/api/workbench/studio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'run-test-sandbox', targetPath: riskyTarget }),
      });
      const testData = (await testRes.json()) as {
        error?: string;
        report?: { passed: number; total: number; framework: string; totalDurationMs: number };
      };
      if (!testRes.ok) throw new Error(testData.error || '规则复查未完成');

      changed();
      await refreshContext();
      const sb = testData.report;
      const summaryMd = [
        `已完成工作区快照风险修复建议写入，静态安全护栏复查已更新。`,
        sb
          ? `- **源码契约与边界规则**：面向 \`${sb.framework}\` 通过 **${sb.passed}/${sb.total}** 项静态断言检查`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      setMessages((prev) =>
        prev.map((m) =>
          m.id === botId
            ? {
                ...m,
                content: summaryMd,
                telemetry: '工作区快照修复 + 源码契约规则复查',
                actions: [
                  { id: 'code-review', label: '查看代码审查结果', href: '/studio', icon: 'review' },
                  {
                    id: 'gen-tests',
                    label: '查看单元测试详情',
                    href: '/studio?panel=testing',
                    icon: 'tests',
                  },
                ],
              }
            : m,
        ),
      );
    } catch (err) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === botId
            ? { ...m, content: `修复执行失败：${err instanceof Error ? err.message : '未知错误'}` }
            : m,
        ),
      );
    } finally {
      setExecutingAgentTask(null);
    }
  }

  function handleToggleVoice() {
    if (listening) {
      stopVoiceRef.current?.();
      stopVoiceRef.current = null;
      setListening(false);
      return;
    }
    setListening(true);
    const stop = startVoiceDictation({
      onTranscript: (text) => {
        if (text) setInput(text);
      },
      onError: () => setListening(false),
      onEnd: () => {
        setListening(false);
        stopVoiceRef.current = null;
      },
    });
    if (!stop) setListening(false);
    else stopVoiceRef.current = stop;
  }

  function handleNavigate(href: string) {
    setViewMode('collapsed');
    setHoveredEntryIdx(null);
    router.push(href);
  }

  function handleRadialSelect(entry: RadialQuickEntry) {
    setHoveredEntryIdx(null);
    if (entry.kind === 'chat') {
      setViewMode('chat');
      requestAnimationFrame(() => {
        document.querySelector<HTMLTextAreaElement>('.cs-assistant-textarea')?.focus();
      });
      return;
    }
    if (entry.href) {
      handleNavigate(entry.href);
    }
  }

  const petCenter = useMemo(
    () => ({ x: petPos.x + PET_SIZE / 2, y: petPos.y + PET_SIZE / 2 }),
    [petPos.x, petPos.y],
  );

  const defaultPos = useMemo(
    () => getDefaultPetPosition(viewport.w, viewport.h, PET_SIZE),
    [viewport.w, viewport.h],
  );
  const isMovedFromDefault =
    Math.hypot(petPos.x - defaultPos.x, petPos.y - defaultPos.y) > 28;

  const fanLayout = useMemo(
    () =>
      computeRadialFanLayout(
        petCenter.x,
        petCenter.y,
        viewport.w,
        viewport.h,
        RADIAL_ENTRIES.length,
      ),
    [petCenter.x, petCenter.y, viewport.w, viewport.h],
  );

  const chatRect = useMemo(
    () => computeChatAnchorRect(petPos, viewport.w, viewport.h, expanded, PET_SIZE),
    [petPos, viewport.w, viewport.h, expanded],
  );

  const hoveredEntry = hoveredEntryIdx !== null ? RADIAL_ENTRIES[hoveredEntryIdx] : null;
  const hoveredRad =
    hoveredEntryIdx !== null && fanLayout.nodes[hoveredEntryIdx]
      ? fanLayout.nodes[hoveredEntryIdx].angleRad
      : null;

  const currentMood: MascotMood = isDragging
    ? 'dragging'
    : busy
      ? 'busy'
      : viewMode === 'fan'
        ? 'fan'
        : isHoverPet
          ? 'hover'
          : 'idle';

  if (!mounted) {
    return null;
  }

  const labelSideClass = petCenter.x > viewport.w / 2 ? 'is-left-tip' : 'is-right-tip';

  return (
    <>
      {/* 拖拽飞行期间动态点亮的透明星尘尾迹 Canvas */}
      {isDragging && (
        <MascotTrailCanvas active petCenterX={petCenter.x} petCenterY={petCenter.y} />
      )}

      {/* 点击桌宠围绕展开的自适应环形 / 扇形快捷星盘 */}
      {viewMode === 'fan' && (
        <div
          className="cs-radial-layer"
          aria-hidden="false"
        >
          {/* 轻雾遮罩，点击空白区域平滑收合星盘 */}
          <div
            className="cs-radial-backdrop"
            onClick={() => {
              setViewMode('collapsed');
              setHoveredEntryIdx(null);
            }}
          />

          {/* SVG 精密双层星环刻度轨与节点激光连接线 */}
          <svg
            className="cs-radial-svg"
            width={viewport.w}
            height={viewport.h}
            aria-hidden="true"
          >
            {fanLayout.mode === 'dual-arc' ? (
              <>
                <path
                  className="cs-radial-track-arc"
                  d={describeArcPath(
                    petCenter.x,
                    petCenter.y,
                    fanLayout.innerRadius,
                    fanLayout.startAngleDeg - 6,
                    fanLayout.endAngleDeg + 6,
                  )}
                />
                <path
                  className="cs-radial-track-arc is-outer"
                  d={describeArcPath(
                    petCenter.x,
                    petCenter.y,
                    fanLayout.outerRadius,
                    fanLayout.startAngleDeg - 6,
                    fanLayout.endAngleDeg + 6,
                  )}
                />
              </>
            ) : (
              <path
                className="cs-radial-track-arc"
                d={describeArcPath(
                  petCenter.x,
                  petCenter.y,
                  fanLayout.outerRadius,
                  fanLayout.mode === 'full-circle' ? 0 : fanLayout.startAngleDeg - 6,
                  fanLayout.mode === 'full-circle' ? 360 : fanLayout.endAngleDeg + 6,
                )}
              />
            )}

            {fanLayout.nodes.map((node, i) => (
              <line
                key={RADIAL_ENTRIES[i].id}
                x1={petCenter.x}
                y1={petCenter.y}
                x2={node.absX}
                y2={node.absY}
                className={`cs-radial-spoke ${hoveredEntryIdx === i ? 'is-hot' : ''}`}
              />
            ))}
          </svg>

          {/* 放射状扇形快捷按钮节点阵 */}
          <div
            className="cs-radial-menu"
            role="menu"
            aria-label="CareCore 快捷星盘导航"
          >
            {RADIAL_ENTRIES.map((entry, idx) => {
              const node = fanLayout.nodes[idx];
              if (!node) return null;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="menuitem"
                  className={`cs-radial-node ${entry.accent ? 'is-primary-orb' : ''} is-label-${node.labelPlacement}`}
                  style={
                    {
                      left: `${petCenter.x}px`,
                      top: `${petCenter.y}px`,
                      '--tx': `${node.offsetX}px`,
                      '--ty': `${node.offsetY}px`,
                      '--delay': `${idx * 28}ms`,
                    } as React.CSSProperties
                  }
                  aria-label={entry.label}
                  title={`${entry.label} · ${entry.hint}`}
                  onMouseEnter={() => setHoveredEntryIdx(idx)}
                  onMouseLeave={() => setHoveredEntryIdx((cur) => (cur === idx ? null : cur))}
                  onFocus={() => setHoveredEntryIdx(idx)}
                  onBlur={() => setHoveredEntryIdx((cur) => (cur === idx ? null : cur))}
                  onClick={() => handleRadialSelect(entry)}
                >
                  <span className="cs-radial-orb">{renderRadialIcon(entry.icon)}</span>
                  <span className="cs-radial-caption">{entry.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 常驻全站的可拖拽品牌桌宠本体（在对话舱关闭时始终可交互可拖动） */}
      {viewMode !== 'chat' && (
        <div
          className={`cs-mascot-anchor ${isDragging ? 'is-dragging' : ''} ${viewMode === 'fan' ? 'is-fan-open' : ''} ${labelSideClass}`}
          style={{ left: `${petPos.x}px`, top: `${petPos.y}px` }}
        >
          <button
            ref={fabRef}
            type="button"
            data-testid="carecore-mascot-trigger"
            className="cs-mascot-trigger"
            aria-label="打开 AI 代码问答小助手"
            aria-expanded={viewMode === 'fan'}
            onPointerDown={handlePetPointerDown}
            onPointerMove={handlePetPointerMove}
            onPointerUp={handlePetPointerUp}
            onPointerCancel={handlePetPointerUp}
            onDragStart={(e) => e.preventDefault()}
            onPointerEnter={(e) => setIsHoverPet(e.pointerType !== 'touch')}
            onPointerLeave={() => setIsHoverPet(false)}
            onClick={() => {
              if (suppressNextClickRef.current) {
                suppressNextClickRef.current = false;
                return;
              }
              setViewMode((cur) => (cur === 'fan' ? 'collapsed' : 'fan'));
              setHoveredEntryIdx(null);
            }}
          >
            <CareCoreMascot
              mood={currentMood}
              tiltDeg={dragTiltDeg}
              petCenter={currentMood === 'idle' ? undefined : petCenter}
              pointerRad={hoveredRad}
            />
          </button>

          {/* 被拖离右下角时，若扇盘打开则提供小巧一键归位徽章 */}
          {viewMode === 'fan' && isMovedFromDefault && (
            <button
              type="button"
              className="cs-mascot-reset-pill"
              title="归位至默认右下角"
              aria-label="重置桌宠到默认停靠位置"
              onClick={handleResetPosition}
            >
              <RotateCcw size={11} />
              <span>归位</span>
            </button>
          )}

          {/* 悬停 / 扇盘焦点提示轻胶囊 */}
          <div className="cs-mascot-badge" aria-hidden="true">
            {viewMode === 'fan' ? (
              <span>
                {hoveredEntry ? `${hoveredEntry.label} · ${hoveredEntry.hint}` : '点选功能或点击问答 · Esc 收起'}
              </span>
            ) : isDragging ? (
              <span>松手即可自由停靠</span>
            ) : (
              <span>CareCore · 点击展开星盘 · 可拖动</span>
            )}
          </div>
        </div>
      )}

      {/* 伴随式「AI 代码知识问答对话舱」 */}
      {viewMode === 'chat' && (
        <section
          className={`cs-assistant-panel ${expanded ? 'is-expanded' : ''}`}
          style={
            viewport.w > 540
              ? {
                  left: `${chatRect.left}px`,
                  top: `${chatRect.top}px`,
                  width: `${chatRect.width}px`,
                  height: `${chatRect.height}px`,
                }
              : undefined
          }
          role="dialog"
          aria-modal="false"
          aria-label="AI 代码知识问答与导航小助手"
        >
          <header className="cs-assistant-header">
            <div className="cs-assistant-header-top">
              <div className="cs-assistant-header-brand">
                <div className="cs-assistant-avatar-badge" aria-hidden="true">
                  <CareCoreMascot mood={busy ? 'busy' : 'idle'} compact />
                </div>
                <div className="cs-assistant-title-row">
                  <h2 className="cs-assistant-title">RepoCare 项目 Agent</h2>
                  <span className="cs-status-dot" title="跨模块上下文已就绪" aria-hidden="true" />
                </div>
              </div>

              <div className="cs-assistant-header-actions">
                <button
                  type="button"
                  className="cs-assistant-icon-btn"
                  title="切换回环形快捷星盘"
                  aria-label="切换回环形快捷星盘"
                  onClick={() => setViewMode('fan')}
                >
                  <Compass size={14} />
                </button>
                {isMovedFromDefault && (
                  <button
                    type="button"
                    className="cs-assistant-icon-btn"
                    title="重置桌宠停靠位置"
                    aria-label="重置桌宠停靠位置"
                    onClick={handleResetPosition}
                  >
                    <RotateCcw size={14} />
                  </button>
                )}
                {messages.length > 0 && (
                  <button
                    type="button"
                    className="cs-assistant-icon-btn"
                    title="清空对话记录"
                    aria-label="清空对话记录"
                    onClick={() => {
                      abortRef.current?.abort();
                      setBusy(false);
                      setMessages([]);
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="cs-assistant-icon-btn"
                  title={expanded ? '还原标准尺寸' : '扩大阅读视图'}
                  aria-label={expanded ? '还原标准尺寸' : '扩大阅读视图'}
                  aria-pressed={expanded}
                  onClick={() => setExpanded((prev) => !prev)}
                >
                  {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
                <button
                  type="button"
                  className="cs-assistant-icon-btn"
                  title="在完整对话工作台打开 (/chat)"
                  aria-label="在完整对话工作台打开 (/chat)"
                  onClick={() => handleNavigate('/chat')}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="cs-assistant-icon-btn"
                  title="收起小助手 (Esc)"
                  aria-label="收起小助手"
                  onClick={() => {
                    setViewMode('collapsed');
                    requestAnimationFrame(() => fabRef.current?.focus());
                  }}
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="cs-assistant-subbar">
              <span className="cs-assistant-status-pill">
                {pathname?.startsWith('/audit')
                  ? '体检上下文'
                  : pathname?.startsWith('/issues')
                    ? 'Issue 上下文'
                    : pathname?.startsWith('/pull-requests')
                      ? 'PR 上下文'
                      : '代码索引'}
              </span>
              <span className="cs-assistant-project-tag">
                <FolderGit2 size={11} aria-hidden="true" />
                <span>{context?.project ? context.project.fullName : '尚未连接工程'}</span>
              </span>
              {context?.auditSummary && context.auditSummary.pendingCount > 0 && (
                <span className="cs-assistant-status-pill">
                  体检待完善 {context.auditSummary.pendingCount}
                </span>
              )}
              {(context?.draftCount ?? 0) > 0 && (
                <span className="cs-assistant-status-pill">草稿 {context!.draftCount}</span>
              )}
            </div>
          </header>

          <div ref={scrollBodyRef} className="cs-assistant-body" role="log" aria-live="polite">
            {messages.length === 0 && (
              <div className="cs-assistant-hero">
                <div className="cs-assistant-hero-top">
                  <span className="cs-assistant-hero-icon" aria-hidden="true">
                    <MessageSquareCode size={15} />
                  </span>
                  <div className="cs-assistant-hero-copy">
                    <strong>{context?.project ? '项目问答' : '请先连接项目'}</strong>
                  </div>
                </div>

                {/* 当检测到可立即处理的体检缺口或源码风险时，直接在助手内提供一键执行按钮 */}
                {context?.project &&
                  ((context.auditSummary?.pendingCount ?? 0) > 0 ||
                    (context.fileRisks?.some((r) => r.issueCount > 0) ?? false)) && (
                    <div className="cs-assistant-sample-row">
                      {(context.auditSummary?.pendingCount ?? 0) > 0 && (
                        <button
                          type="button"
                          className="cs-assistant-sample-btn"
                          disabled={Boolean(executingAgentTask)}
                          onClick={() => void handleExecuteAuditRemediationInChat()}
                        >
                          <Play size={11} />
                          <span>
                            {executingAgentTask === 'audit-batch'
                              ? '正在起草文件…'
                              : `一键起草体检缺失文件 (${context.auditSummary!.pendingCount})`}
                          </span>
                        </button>
                      )}
                      {context.fileRisks?.some((r) => r.issueCount > 0) && (
                        <button
                          type="button"
                          className="cs-assistant-sample-btn"
                          disabled={Boolean(executingAgentTask)}
                          onClick={() => void handleExecuteCodeFixInChat()}
                        >
                          <Play size={11} />
                          <span>
                            {executingAgentTask === 'code-fix'
                              ? '正在修复并测试…'
                              : '修复源码风险并跑单测'}
                          </span>
                        </button>
                      )}
                    </div>
                  )}

                {!context?.project && (
                  <button type="button" className="cs-assistant-sample-btn" onClick={() => handleNavigate('/projects')}>连接项目<ArrowRight size={12} /></button>
                )}

                {context?.project && <div className="cs-assistant-prompt-grid">
                  {PRESET_QUESTIONS.map((item) => (
                    <button
                      key={item.text}
                      type="button"
                      className="cs-assistant-prompt-card"
                      disabled={busy}
                      onClick={() => void askQuestion(item.text)}
                    >
                      <span className="cs-assistant-prompt-badge">{item.badge}</span>
                      <span className="cs-assistant-prompt-text">{item.text}</span>
                    </button>
                  ))}
                </div>}

                {context?.project && <div className="cs-assistant-shortcut-strip" aria-label="项目工具">
                  <span className="cs-assistant-shortcut-label">项目工具</span>
                  <div className="cs-assistant-shortcut-pills">
                    {STUDIO_SHORTCUTS.map((sc) => (
                      <button
                        key={sc.href}
                        type="button"
                        className="cs-assistant-shortcut-pill"
                        onClick={() => handleNavigate(sc.href)}
                      >
                        <span>{sc.label}</span>
                        <ArrowRight size={10} />
                      </button>
                    ))}
                  </div>
                </div>}
              </div>
            )}

            {messages.map((msg, idx) => {
              const isThinkingPlaceholder =
                busy &&
                idx === messages.length - 1 &&
                msg.role === 'assistant' &&
                msg.content === '正在检索代码索引并分析中...';

              return (
                <div
                  key={msg.id}
                  className={`cs-assistant-msg ${msg.role === 'user' ? 'is-user' : 'is-bot'}`}
                >
                  {msg.role === 'assistant' && (
                    <div className="cs-assistant-bot-meta">
                      <span className="cs-assistant-bot-dot" aria-hidden="true" />
                      <span>RepoCare Agent</span>
                    </div>
                  )}

                  <div className="cs-assistant-bubble">
                    {msg.role === 'user' ? (
                      <span>{msg.content}</span>
                    ) : isThinkingPlaceholder ? (
                      <div className="cs-assistant-thinking">
                        <span className="cs-thinking-dots" aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span>正在检索源码索引并执行 128D 语义重排…</span>
                      </div>
                    ) : (
                      <ReactMarkdown
                        skipHtml
                        remarkPlugins={[remarkGfm]}
                        components={{
                          a: ({ href, children }) => {
                            const valid = href && /^https?:\/\//i.test(href.trim()) ? href.trim() : null;
                            if (!valid) return <span>{children}</span>;
                            return (
                              <a
                                href={valid}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(event) => {
                                  if (window.repocareDesktop?.openExternal) {
                                    event.preventDefault();
                                    void window.repocareDesktop.openExternal(valid);
                                  }
                                }}
                              >
                                {children}
                              </a>
                            );
                          },
                        }}
                      >
                        {msg.content}
                      </ReactMarkdown>
                    )}
                  </div>

                  {msg.telemetry && (
                    <div className="cs-assistant-telemetry">
                      <Cpu size={11} aria-hidden="true" />
                      <span>{msg.telemetry}</span>
                    </div>
                  )}

                  {msg.hits && msg.hits.length > 0 && (
                    <div className="cs-assistant-refs" aria-label="相关源码切片跳转">
                      {msg.hits.map((hit) => (
                        <button
                          key={hit.chunkId}
                          type="button"
                          className="cs-assistant-ref-chip"
                          onClick={() =>
                            handleNavigate(
                              `/studio?panel=explore&file=${encodeURIComponent(hit.filePath)}`,
                            )
                          }
                        >
                          <FileCode2 size={11} />
                          <span>
                            {hit.filePath}:{hit.startLine}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  {msg.actions && msg.actions.length > 0 && (
                    <div className="cs-assistant-actions-box">
                      <span className="cs-assistant-actions-label">可直达的项目功能</span>
                      <div className="cs-assistant-actions-list">
                        {msg.actions.map((action) => (
                          <button
                            key={action.id}
                            type="button"
                            className="cs-assistant-action-btn"
                            onClick={() => handleNavigate(action.href)}
                          >
                            {renderActionIcon(action.icon)}
                            <span>{action.label}</span>
                            <ArrowRight size={12} />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <footer className="cs-assistant-footer">
            <div className="cs-assistant-composer">
              <textarea
                className="cs-assistant-textarea"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void askQuestion(input);
                  }
                }}
                placeholder="输入源码逻辑、架构设计、接口或安全排查问题..."
                aria-label="输入代码知识问答问题"
              />
              <div className="cs-assistant-composer-bar">
                <div className="cs-assistant-voice-group">
                  <button
                    type="button"
                    className={`cs-assistant-voice-btn ${listening ? 'is-active' : ''}`}
                    aria-pressed={listening}
                    onClick={handleToggleVoice}
                  >
                    {listening ? <MicOff size={12} /> : <Mic size={12} />}
                    <span>{listening ? '停止' : '语音'}</span>
                  </button>
                  <VoiceWaveform active={listening} className="cs-assistant-wave" />
                </div>

                <div className="cs-assistant-send-cluster">
                  <span className="cs-assistant-kbd-hint" aria-hidden="true">
                    Enter 发送
                  </span>
                  {busy ? (
                    <button
                      type="button"
                      className="cs-assistant-send-btn is-stop"
                      onClick={() => {
                        abortRef.current?.abort();
                        setBusy(false);
                      }}
                    >
                      <Square size={11} /> 停止
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cs-assistant-send-btn"
                      disabled={!input.trim()}
                      onClick={() => void askQuestion(input)}
                    >
                      <Send size={12} /> 发送提问
                    </button>
                  )}
                </div>
              </div>
            </div>
          </footer>
        </section>
      )}
    </>
  );
}
