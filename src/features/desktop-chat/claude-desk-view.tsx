'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import {
  ArrowUp,
  ArrowUpRight,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Clock3,
  Copy,
  FileCheck2,
  FileCode2,
  FlaskConical,
  FolderOpen,
  GitBranch,
  Layers,
  Lightbulb,
  LoaderCircle,
  MessageSquarePlus,
  PanelRightClose,
  PanelRightOpen,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { RagSearchHit } from '@/contracts/rag';
import type { Workbench } from '@/contracts/workbench';
import type {
  SecurityGuardReport,
  StudioAgentStep,
  StudioArtifact,
  StudioContextResponse,
  StudioStreamEvent,
  StudioTaskMode,
} from '@/contracts/studio';
import { api, changed, useWorkbench } from '@/features/workbench/client';
import { MermaidDiagram } from '@/features/studio/mermaid-diagram';
import { BrandMark } from '@/shared/components/brand-mark';
import { draftDiff } from '@/shared/lib/draft-diff';
import { safeExternalHttpUrl } from '@/shared/lib/safe-url';
import './claude-desk-view.css';

type DeskPosture = 'chat' | 'brainstorm' | 'code-review' | 'architecture' | 'unit-tests';

interface DeskTurnMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  attachedFile?: string;
  posture?: DeskPosture;
  thinking?: string;
  steps?: StudioAgentStep[];
  hits?: RagSearchHit[];
  artifact?: StudioArtifact;
  security?: SecurityGuardReport;
  modelLabel?: string;
  durationMs?: number;
  streaming?: boolean;
  stageLabel?: string;
}

interface DeskSession {
  id: string;
  title: string;
  updatedAt: string;
  repoName?: string;
  messages: DeskTurnMessage[];
}

type InspectorTab = 'artifact' | 'source' | 'evidence';

const SESSIONS_STORAGE_KEY = 'repocare.claudeDesk.sessions.v1';

const REPOSITORY_SOURCE_LABELS = {
  github: 'GitHub',
  gitee: 'Gitee',
  local: '关联快照',
  sample: '内置示例',
};

const STARTER_QUESTIONS = [
  {
    label: '模块如何划分？',
    posture: 'architecture',
    icon: Compass,
    projectPrompt: '梳理当前仓库的主要模块、各自职责和模块间的依赖关系。',
    generalPrompt: '设计一个开源项目时，如何划分模块职责和对外接口？',
  },
  {
    label: '哪些边界需要审查？',
    posture: 'code-review',
    icon: ShieldAlert,
    projectPrompt: '审查当前仓库的输入校验和权限边界，指出需要维护者复核的位置。',
    generalPrompt: '审阅外部贡献的代码时，应该先检查哪些输入校验和权限边界？',
  },
  {
    label: '先补哪些测试？',
    posture: 'unit-tests',
    icon: FlaskConical,
    projectPrompt: '结合当前仓库的实现，列出优先补充的回归测试和对应断言。',
    generalPrompt: '修复一个 Issue 时，如何选择回归测试并设计能复现问题的断言？',
  },
  {
    label: '如何安排维护优先级？',
    posture: 'brainstorm',
    icon: Lightbulb,
    projectPrompt: '准备安排这个仓库的下一轮维护。请帮我比较修复缺陷、补测试和开发新功能的优先级。',
    generalPrompt: '开源项目人手有限时，如何给缺陷修复、测试和新功能排优先级？',
  },
] as const;

const POSTURE_OPTIONS: Array<{
  id: DeskPosture;
  label: string;
  shortLabel: string;
  studioMode: StudioTaskMode;
  hint: string;
}> = [
  {
    id: 'chat',
    label: '源码问答与维护',
    shortLabel: '源码问答',
    studioMode: 'chat',
    hint: '基于仓库混合 RAG 索引精准解答实现细节与调用链路',
  },
  {
    id: 'brainstorm',
    label: '项目灵感与共创',
    shortLabel: '灵感共创',
    studioMode: 'chat',
    hint: '自由头脑风暴新特性、架构演进与社区治理点子',
  },
  {
    id: 'code-review',
    label: '安全审查与候选补丁',
    shortLabel: '安全审查',
    studioMode: 'code-review',
    hint: '排查边界隐患并生成待审阅修复草稿',
  },
  {
    id: 'architecture',
    label: '模块架构与依赖图',
    shortLabel: '架构推演',
    studioMode: 'architecture',
    hint: '梳理分层拓扑、耦合热点并输出架构文档产物',
  },
  {
    id: 'unit-tests',
    label: '边界单元测试生成',
    shortLabel: '单元测试',
    studioMode: 'unit-tests',
    hint: '提取核心符号并起草契约与异常边界测试用例',
  },
];

function timeGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了';
  if (hour < 12) return '早上好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function readStoredSessions(): DeskSession[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SESSIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, 16);
  } catch {
    return [];
  }
}

let isWritingDeskSessions = false;

function writeStoredSessions(sessions: DeskSession[]) {
  if (typeof window === 'undefined') return;
  const trimmed = sessions.slice(0, 16);
  isWritingDeskSessions = true;
  try {
    window.localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(trimmed));
    window.dispatchEvent(new CustomEvent('repocare-desk-sessions-change'));
  } catch {
    // 当配额不足时，自动裁剪最早的历史会话重试持久化，避免新对话静默丢失
    try {
      const compact = trimmed.slice(0, 6).map((sess) => ({
        ...sess,
        messages: sess.messages.slice(-12),
      }));
      window.localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(compact));
      window.dispatchEvent(new CustomEvent('repocare-desk-sessions-change'));
    } catch {
      /* 忽略无痕窗口极端受限场景 */
    }
  } finally {
    isWritingDeskSessions = false;
  }
}

function PendingDraftCount({ drafts }: { drafts: Workbench['drafts'] }) {
  const [total, setTotal] = useState<number | null>(null);
  // 工作台最多返回 100 条记录，满页时按草稿箱的筛选结果读取总数。
  const needsTotal = drafts.length >= 100;
  useEffect(() => {
    if (!needsTotal) return;
    let current = true;
    void api<{ total: number }>('/api/workbench/drafts?status=draft')
      .then((result) => {
        if (current) setTotal(result.total);
      })
      .catch(() => {
        if (current) setTotal(null);
      });
    return () => {
      current = false;
    };
  }, [needsTotal, drafts]);

  const count = needsTotal
    ? total
    : drafts.filter((draft) => draft.status === 'draft' && !draft.archived).length;
  return count === null ? '暂未获取' : `${count} 份`;
}

export function ClaudeDeskView({
  onNotify,
  onOpenProjectModal,
}: {
  onNotify?: (message: string) => void;
  onOpenProjectModal?: () => void;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: workbench, error: workbenchError, refresh: refreshWorkbench } = useWorkbench();

  const [greeting, setGreeting] = useState('你好');
  const [studioCtx, setStudioCtx] = useState<StudioContextResponse | null>(null);
  const [isDesktopApp, setIsDesktopApp] = useState(false);

  const [sessions, setSessions] = useState<DeskSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [posture, setPosture] = useState<DeskPosture>('chat');
  const [postureMenuOpen, setPostureMenuOpen] = useState(false);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [fileFilter, setFileFilter] = useState('');
  const [attachedFile, setAttachedFile] = useState<string>('');

  const [busy, setBusy] = useState(false);
  const [importingRepo, setImportingRepo] = useState(false);
  const [loadingSample, setLoadingSample] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [copiedId, setCopiedId] = useState('');

  // 右侧 Artifact / 源码画板状态
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('artifact');
  const [artifactViewMode, setArtifactViewMode] = useState<'preview' | 'diff' | 'raw'>('preview');
  const [chatZone, setChatZone] = useState<'local' | 'remote'>(() =>
    searchParams.get('zone') === 'remote' ? 'remote' : 'local',
  );
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [previewFilePath, setPreviewFilePath] = useState<string>('');
  const [previewFileContent, setPreviewFileContent] = useState<string>('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const postureWrapRef = useRef<HTMLDivElement | null>(null);
  const fileWrapRef = useRef<HTMLDivElement | null>(null);

  const activeSession = useMemo(
    () => sessions.find((item) => item.id === activeSessionId) || null,
    [sessions, activeSessionId],
  );
  const messages = useMemo(() => activeSession?.messages ?? [], [activeSession]);
  const hasMessages = messages.length > 0;

  const connectedProject = studioCtx?.project || workbench?.project || null;
  const repoDisplayName = connectedProject?.fullName || '';
  const localProject = workbench?.localProject;
  const remoteProject = workbench?.remoteProject;
  const remoteSource = remoteProject?.sourceKind ?? remoteProject?.provider;
  const draftProject = remoteProject ?? workbench?.project;
  const bridge = workbench?.activeBridge;
  const bridgeIssue = bridge?.externalIssueIdent ?? bridge?.issueNumber;

  const loadStudioContext = useCallback(async (zoneOverride?: 'local' | 'remote') => {
    try {
      const targetZone = zoneOverride ?? chatZone;
      const response = await fetch(`/api/workbench/studio?zone=${encodeURIComponent(targetZone)}`, {
        cache: 'no-store',
      });
      if (!response.ok) return;
      const payload = (await response.json()) as StudioContextResponse;
      setStudioCtx(payload);
    } catch {
      /* 离线或静默重试时保留上一快照 */
    }
  }, [chatZone]);

  useEffect(() => {
    const urlZone = searchParams.get('zone');
    if (urlZone === 'local' || urlZone === 'remote') {
      setChatZone(urlZone);
    }
  }, [searchParams]);

  useEffect(() => {
    setGreeting(timeGreeting());
    const saved = readStoredSessions();
    setSessions(saved);

    if (typeof window !== 'undefined' && window.repocareDesktop?.isDesktop) {
      setIsDesktopApp(true);
    }
    void loadStudioContext();
  }, [loadStudioContext]);

  useEffect(() => {
    const onProjectChange = () => {
      void loadStudioContext();
      void refreshWorkbench();
    };
    const onSessionSync = () => {
      if (isWritingDeskSessions) return;
      setSessions(readStoredSessions());
    };
    window.addEventListener('repocare-project-change', onProjectChange);
    window.addEventListener('repocare-desk-sessions-change', onSessionSync);
    return () => {
      window.removeEventListener('repocare-project-change', onProjectChange);
      window.removeEventListener('repocare-desk-sessions-change', onSessionSync);
    };
  }, [loadStudioContext, refreshWorkbench]);

  // 响应侧边栏、托盘或本地开发主控台发来的 /chat?new=1、?bridge=1、?handoff=1 或 ?session=<id>
  useEffect(() => {
    const newFlag = searchParams.get('new');
    const bridgeFlag = searchParams.get('bridge');
    const handoffFlag = searchParams.get('handoff');
    const targetSession = searchParams.get('session');
    if (handoffFlag) {
      try {
        const raw = window.sessionStorage.getItem('repocare.chat.handoff.v1');
        if (raw) {
          window.sessionStorage.removeItem('repocare.chat.handoff.v1');
          const payload = JSON.parse(raw) as {
            prompt?: string;
            posture?: DeskPosture;
            attachedFile?: string;
          };
          if (payload.prompt?.trim()) {
            abortRef.current?.abort();
            setBusy(false);
            setActiveSessionId(null);
            setChatZone('local');
            if (payload.posture) setPosture(payload.posture);
            if (payload.attachedFile) setAttachedFile(payload.attachedFile);
            setInput(payload.prompt.trim());
            router.replace('/chat?zone=local');
            requestAnimationFrame(() => textareaRef.current?.focus());
            return;
          }
        }
      } catch {
        // 忽略受限存储或畸形交接数据
      }
    }
    if (bridgeFlag && workbench?.activeBridge?.status === 'active') {
      const b = workbench.activeBridge;
      const platform = b.provider === 'gitee' ? 'Gitee' : 'GitHub';
      abortRef.current?.abort();
      setBusy(false);
      setActiveSessionId(null);
      setPosture('code-review');
      setInput(
        `请结合当前本地工作区源码，分析来自 ${platform} (${b.remoteFullName}) 的 Issue #${b.issueNumber}「${b.issueTitle || ''}」：\n` +
          (b.summaryZh ? `故障与背景摘要：${b.summaryZh}\n` : '') +
          `请定位受影响的源码模块与根因，并给出安全、无回归的候选修改方案（建议特性分支：${b.suggestedBranch}）。`,
      );
      router.replace('/chat');
      requestAnimationFrame(() => textareaRef.current?.focus());
    } else if (newFlag) {
      abortRef.current?.abort();
      setBusy(false);
      setActiveSessionId(null);
      setInspectorOpen(false);
      router.replace('/chat');
      requestAnimationFrame(() => textareaRef.current?.focus());
    } else if (targetSession) {
      const exists = readStoredSessions().some((s) => s.id === targetSession);
      if (exists) {
        setActiveSessionId(targetSession);
      }
    }
  }, [searchParams, router, workbench?.activeBridge]);

  // 点击外部或按 Escape 自动收起下拉浮层并归位焦点
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (postureWrapRef.current && !postureWrapRef.current.contains(target)) {
        setPostureMenuOpen(false);
      }
      if (fileWrapRef.current && !fileWrapRef.current.contains(target)) {
        setFilePickerOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (postureMenuOpen) {
        event.stopPropagation();
        setPostureMenuOpen(false);
        postureWrapRef.current?.querySelector<HTMLElement>('button')?.focus();
      } else if (filePickerOpen) {
        event.stopPropagation();
        setFilePickerOpen(false);
        fileWrapRef.current?.querySelector<HTMLElement>('button')?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [filePickerOpen, postureMenuOpen]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // 自适应调整输入框高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(220, Math.max(58, el.scrollHeight))}px`;
  }, [input]);

  useEffect(() => {
    if (!hasMessages) return;
    streamEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [hasMessages, messages.length, busy]);

  const sessionsRef = useRef<DeskSession[]>([]);
  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  const mutateSessions = useCallback(
    (updater: (prev: DeskSession[]) => DeskSession[], persistImmediately = true) => {
      setSessions((prev) => {
        const next = updater(prev);
        sessionsRef.current = next;
        if (persistImmediately) {
          queueMicrotask(() => writeStoredSessions(next));
        }
        return next;
      });
    },
    [],
  );

  const handleStartNewChat = useCallback(() => {
    abortRef.current?.abort();
    setBusy(false);
    setActiveSessionId(null);
    setInspectorOpen(false);
    setAttachedFile('');
    setInput('');
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  const handleDeleteSession = useCallback(
    (sessionId: string) => {
      mutateSessions((prev) => prev.filter((item) => item.id !== sessionId));
      if (activeSessionId === sessionId) {
        setActiveSessionId(null);
        setInspectorOpen(false);
      }
    },
    [activeSessionId, mutateSessions],
  );

  const openSourceInInspector = useCallback(async (filePath: string, turnId?: string) => {
    if (!filePath) return;
    if (turnId) setActiveTurnId(turnId);
    setPreviewFilePath(filePath);
    setInspectorTab('source');
    setInspectorOpen(true);
    setLoadingFile(true);
    try {
      const response = await fetch('/api/workbench/studio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'read-file', path: filePath, zone: chatZone }),
      });
      if (response.ok) {
        const payload = (await response.json()) as { file?: { content: string } };
        setPreviewFileContent(payload.file?.content || '// 文件内容为空');
      } else {
        setPreviewFileContent('// 当前快照暂未读取到该文件源码。');
      }
    } catch {
      setPreviewFileContent('// 读取源码失败，请检查工作区连接状态。');
    } finally {
      setLoadingFile(false);
    }
  }, [chatZone]);

  const handlePickNativeLocalRepo = useCallback(async () => {
    if (isDesktopApp && window.repocareDesktop?.pickAndImportLocalRepo) {
      if (importingRepo) return;
      setImportingRepo(true);
      try {
        const result = await window.repocareDesktop.pickAndImportLocalRepo();
        if (result.canceled) return;
        if (result.error) {
          onNotify?.(result.error);
          return;
        }
        changed();
        await Promise.all([loadStudioContext(), refreshWorkbench()]);
        onNotify?.(
          `已导入本地仓库 ${result.repoName || ''}（${result.importedFiles || 0} 个源码文件）并完成基线体检`,
        );
      } finally {
        setImportingRepo(false);
      }
      return;
    }
    onOpenProjectModal?.();
  }, [importingRepo, isDesktopApp, loadStudioContext, onNotify, onOpenProjectModal, refreshWorkbench]);

  const handleConnectSampleRepo = useCallback(async () => {
    if (loadingSample) return;
    setLoadingSample(true);
    try {
      const response = await fetch('/api/workbench/desktop-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'connect-sample', sampleId: 'nextjs-taskhub' }),
      });
      if (!response.ok) {
        const err = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || '载入内置演练仓库失败');
      }
      setChatZone('remote');
      changed();
      await Promise.all([loadStudioContext('remote'), refreshWorkbench()]);
      onNotify?.('已挂载内置演练工程 TaskHub（已保留您的本机工作树挂载），现可直接体验源码检索与 Artifact 画板');
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '载入演练工程失败');
    } finally {
      setLoadingSample(false);
    }
  }, [loadStudioContext, loadingSample, onNotify, refreshWorkbench]);

  const sendPrompt = useCallback(
    async (overridePrompt?: string, overridePosture?: DeskPosture) => {
      const cleanPrompt = (overridePrompt ?? input).trim();
      if (!cleanPrompt || busy) return;

      const usedPosture = overridePosture ?? posture;
      const postureSpec = POSTURE_OPTIONS.find((p) => p.id === usedPosture) || POSTURE_OPTIONS[0];
      const nowIso = new Date().toISOString();
      const userTurnId = `u-${Date.now()}`;
      const assistantTurnId = `a-${Date.now() + 1}`;
      const selectedFile = attachedFile;

      const sessionId = activeSessionId ?? `sess-${Date.now()}`;
      const historyForApi = (
        sessions.find((s) => s.id === sessionId)?.messages ?? []
      )
        .filter((m) => m.content.trim().length > 0)
        .slice(-8)
        .map((m) => ({ role: m.role, content: m.content }));

      const userTurn: DeskTurnMessage = {
        id: userTurnId,
        role: 'user',
        content: cleanPrompt,
        createdAt: nowIso,
        attachedFile: selectedFile || undefined,
        posture: usedPosture,
      };
      const assistantPlaceholder: DeskTurnMessage = {
        id: assistantTurnId,
        role: 'assistant',
        content: '',
        createdAt: nowIso,
        posture: usedPosture,
        steps: [],
        hits: [],
        streaming: true,
        stageLabel: studioCtx?.project ? '正在检索仓库上下文并规划步骤…' : '正在梳理架构与灵感思路…',
      };

      setInput('');
      setBusy(true);
      setActiveSessionId(sessionId);
      setActiveTurnId(assistantTurnId);

      mutateSessions((prev) => {
        const existing = prev.find((item) => item.id === sessionId);
        if (existing) {
          return [
            {
              ...existing,
              updatedAt: nowIso,
              repoName: repoDisplayName || existing.repoName,
              messages: [...existing.messages, userTurn, assistantPlaceholder],
            },
            ...prev.filter((item) => item.id !== sessionId),
          ];
        }
        const title = cleanPrompt.replace(/\s+/g, ' ').slice(0, 34);
        return [
          {
            id: sessionId,
            title,
            updatedAt: nowIso,
            repoName: repoDisplayName || undefined,
            messages: [userTurn, assistantPlaceholder],
          },
          ...prev,
        ];
      });

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const updateAssistantTurn = (
        patcher: (msg: DeskTurnMessage) => DeskTurnMessage,
        persistImmediately = false,
      ) => {
        mutateSessions(
          (prev) =>
            prev.map((sess) =>
              sess.id !== sessionId
                ? sess
                : {
                    ...sess,
                    updatedAt: new Date().toISOString(),
                    messages: sess.messages.map((m) =>
                      m.id === assistantTurnId ? patcher(m) : m,
                    ),
                  },
            ),
          persistImmediately,
        );
      };

      try {
        const asksLocalRepo = /(?:未提交|改动|修改|工作树|git\s*(?:diff|status)|commit|刚改|体检|门禁)/i.test(
          cleanPrompt,
        );
        const useStudioEngine =
          Boolean(studioCtx?.project) && (usedPosture !== 'brainstorm' || asksLocalRepo);
        const endpoint = useStudioEngine
          ? '/api/workbench/studio/stream'
          : '/api/workbench/desktop-chat';
        const requestBody = useStudioEngine
          ? {
              mode: usedPosture === 'brainstorm' ? 'chat' : postureSpec.studioMode,
              zone: chatZone,
              prompt: cleanPrompt,
              selectedPath: selectedFile || undefined,
              preferLocalEngine: !studioCtx?.modelConfigured,
              history: historyForApi,
            }
          : {
              action: 'free-chat',
              zone: chatZone,
              prompt: cleanPrompt,
              posture:
                usedPosture === 'code-review'
                  ? 'review'
                  : usedPosture === 'brainstorm'
                    ? 'brainstorm'
                    : usedPosture === 'architecture'
                      ? 'architecture'
                      : usedPosture === 'unit-tests'
                        ? 'unit-tests'
                        : 'chat',
              history: historyForApi,
            };

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify(requestBody),
        });

        if (!response.ok || !response.body) {
          const errPayload = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(errPayload.error || `请求未完成（HTTP ${response.status}）`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        const consumeStreamBlock = (block: string) => {
          const dataLines = block.split('\n').filter((line) => line.startsWith('data: '));
          for (const line of dataLines) {
            let event: StudioStreamEvent;
            try {
              event = JSON.parse(line.slice(6)) as StudioStreamEvent;
            } catch {
              continue;
            }

            if (event.type === 'stage') {
              updateAssistantTurn((m) => ({ ...m, stageLabel: event.label }));
            } else if (event.type === 'agent_step') {
              updateAssistantTurn((m) => {
                const prevSteps = m.steps || [];
                const idx = prevSteps.findIndex((s) => s.id === event.step.id);
                const nextSteps =
                  idx >= 0
                    ? prevSteps.map((s, i) => (i === idx ? event.step : s))
                    : [...prevSteps, event.step];
                return { ...m, steps: nextSteps };
              });
            } else if (event.type === 'rag') {
              updateAssistantTurn((m) => ({
                ...m,
                hits: event.trace.hits.slice(0, 5),
              }));
            } else if (event.type === 'thinking') {
              updateAssistantTurn((m) => ({
                ...m,
                thinking: (m.thinking || '') + event.text,
              }));
            } else if (event.type === 'delta') {
              updateAssistantTurn((m) => ({
                ...m,
                content: m.content + event.text,
              }));
            } else if (event.type === 'artifact') {
              updateAssistantTurn((m) => ({
                ...m,
                artifact: event.artifact,
              }));
              setActiveTurnId(assistantTurnId);
              setInspectorTab('artifact');
              setArtifactViewMode(
                event.artifact.patchedCode && event.artifact.originalCode ? 'diff' : 'preview',
              );
              setInspectorOpen(true);
            } else if (event.type === 'security') {
              updateAssistantTurn((m) => ({
                ...m,
                security: event.report,
              }));
            } else if (event.type === 'done') {
              updateAssistantTurn(
                (m) => ({
                  ...m,
                  streaming: false,
                  stageLabel: undefined,
                  modelLabel: event.modelLabel,
                  durationMs: event.durationMs,
                }),
                true,
              );
            } else if (event.type === 'error') {
              updateAssistantTurn(
                (m) => ({
                  ...m,
                  streaming: false,
                  stageLabel: undefined,
                  content: m.content
                    ? `${m.content}\n\n> 提示：${event.message}`
                    : `请求未能完成：${event.message}`,
                }),
                true,
              );
            }
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.trim()) consumeStreamBlock(buffer);
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            consumeStreamBlock(block);
          }
        }

        updateAssistantTurn((m) => ({ ...m, streaming: false, stageLabel: undefined }), true);
      } catch (error) {
        if ((error as Error).name === 'AbortError') {
          updateAssistantTurn(
            (m) => ({
              ...m,
              streaming: false,
              stageLabel: undefined,
              content: m.content || '*已手动停止本次生成。*',
            }),
            true,
          );
        } else {
          const msg = error instanceof Error ? error.message : '网络或服务异常，请重试。';
          updateAssistantTurn(
            (m) => ({
              ...m,
              streaming: false,
              stageLabel: undefined,
              content: m.content ? `${m.content}\n\n> ${msg}` : msg,
            }),
            true,
          );
        }
      } finally {
        setBusy(false);
        writeStoredSessions(sessionsRef.current);
      }
    },
    [
      activeSessionId,
      attachedFile,
      busy,
      chatZone,
      input,
      mutateSessions,
      posture,
      repoDisplayName,
      sessions,
      studioCtx,
    ],
  );

  const handleStopStream = useCallback(() => {
    abortRef.current?.abort();
    setBusy(false);
  }, []);

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void sendPrompt();
    }
  };

  const handleCopyText = async (id: string, value: string, label = '已复制到剪贴板') => {
    try {
      if (window.repocareDesktop?.copyText) {
        await window.repocareDesktop.copyText(value);
      } else {
        await navigator.clipboard.writeText(value);
      }
      setCopiedId(id);
      onNotify?.(label);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === id ? '' : curr));
      }, 1800);
    } catch {
      onNotify?.('复制失败，请手动选中复制');
    }
  };

  const inspectedTurn = useMemo(() => {
    if (activeTurnId) {
      const found = messages.find((m) => m.id === activeTurnId && m.role === 'assistant');
      if (found) return found;
    }
    return [...messages]
      .reverse()
      .find((m) => m.role === 'assistant' && (m.artifact || (m.hits && m.hits.length > 0)));
  }, [activeTurnId, messages]);

  const handleWriteArtifactToLocal = async (artifact: StudioArtifact) => {
    if (savingDraft || !studioCtx?.localWorkingTree) return;
    const targetPath = artifact.patchedFilePath || artifact.targetPath;
    const contentToSave = artifact.patchedCode || artifact.openapiYaml || artifact.content;
    setSavingDraft(true);
    try {
      const submitWrite = async (allowOverwrite: boolean) => {
        const res = await fetch('/api/workbench/local', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'write-file',
            path: targetPath,
            content: contentToSave,
            source: artifact.kind === 'unit-test' ? 'studio-test' : 'studio-patch',
            allowOverwrite,
          }),
        });
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) throw new Error(payload.error || '写入本机工作树未完成');
      };
      try {
        await submitWrite(false);
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : '';
        if (/已存在|确认覆盖/.test(msg) && typeof window !== 'undefined') {
          if (!window.confirm(`${msg}\n是否确认覆盖写入本机工作树（不会自动 git commit）？`)) {
            return;
          }
          await submitWrite(true);
        } else {
          throw firstErr;
        }
      }
      changed();
      await loadStudioContext();
      onNotify?.(`已受控写入本机工作树：${targetPath}（可前往工作树与安检审阅差异）`);
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '写入本机工作树失败');
    } finally {
      setSavingDraft(false);
    }
  };

  const handleSaveArtifactToDrafts = async (artifact: StudioArtifact) => {
    if (savingDraft) return;
    setSavingDraft(true);
    try {
      const contentToSave = artifact.patchedCode || artifact.openapiYaml || artifact.content;
      const response = await fetch('/api/workbench/studio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'save-draft',
          zone: chatZone,
          title: artifact.title,
          targetPath: artifact.patchedFilePath || artifact.targetPath,
          content: contentToSave.slice(0, 29_500),
          mode: artifact.kind,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || '保存草稿未完成');
      }
      changed();
      onNotify?.(`已将「${artifact.title}」存入待审阅草稿中心`);
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '保存草稿失败');
    } finally {
      setSavingDraft(false);
    }
  };

  const filteredProjectFiles = useMemo(() => {
    const all = studioCtx?.files || [];
    const q = fileFilter.trim().toLowerCase();
    if (!q) return all.slice(0, 24);
    return all.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 24);
  }, [studioCtx?.files, fileFilter]);

  const currentPostureSpec =
    POSTURE_OPTIONS.find((item) => item.id === posture) || POSTURE_OPTIONS[0];

  const renderComposer = (variant: 'hero' | 'docked') => (
    <div className={`cd-composer-shell is-${variant}`}>
      {(connectedProject || attachedFile) && (
        <div className="cd-composer-context-strip">
          {connectedProject ? (
            <span className="cd-repo-pill" title={`当前连接仓库：${connectedProject.fullName}`}>
              <GitBranch size={12} />
              <strong>{connectedProject.fullName}</strong>
              <small>{connectedProject.branch || 'main'}</small>
            </span>
          ) : null}

          {attachedFile ? (
            <span className="cd-file-pill">
              <FileCode2 size={12} />
              <code>{attachedFile}</code>
              <button
                type="button"
                aria-label={`移除挂载文件 ${attachedFile}`}
                onClick={() => setAttachedFile('')}
              >
                <X size={12} />
              </button>
            </span>
          ) : null}

          {studioCtx?.ragIndex ? (
            <span className="cd-rag-pill" title="本地混合 Codebase RAG 索引就绪">
              {studioCtx.ragIndex.fileCount} 文件 · {studioCtx.ragIndex.chunkCount} 语义切片
            </span>
          ) : null}

          {studioCtx?.localWorkingTree && studioCtx.localWorkingTree.changedCount > 0 ? (
            <button
              type="button"
              className="cd-local-live-chip is-diff"
              disabled={busy}
              title="点击让智能体实时调用 inspect_local_git_diff 审阅本机未提交改动"
              onClick={() =>
                void sendPrompt(
                  '请调用 inspect_local_git_diff 审阅我当前本机工作树的未提交改动，检查增量安全风险并给出规范化 Commit 摘要建议。',
                  'code-review',
                )
              }
            >
              工作树 {studioCtx.localWorkingTree.changedCount} 处未提交改动 · 一键审阅 →
            </button>
          ) : null}

          {studioCtx?.activeBridge && studioCtx.activeBridge.status === 'active' ? (() => {
            const bridge = studioCtx.activeBridge;
            return (
              <button
                type="button"
                className="cd-local-live-chip is-bridge"
                disabled={busy}
                title={`挂起跨区任务：${bridge.issueTitle || ''}`}
                onClick={() =>
                  void sendPrompt(
                    `围绕当前挂起的远端 Issue #${bridge.externalIssueIdent || bridge.issueNumber}（${bridge.issueTitle}），结合当前本地源码定位需要修改的模块与测试验证策略。`,
                    'chat',
                  )
                }
              >
                挂起 Issue #{bridge.externalIssueIdent || bridge.issueNumber} · 定位修复 →
              </button>
            );
          })() : null}

          {studioCtx?.auditSummary && studioCtx.auditSummary.pendingCount > 0 ? (
            <Link
              href="/audit?zone=local&tab=report"
              className="cd-local-live-chip"
              title="查看当前项目合规体检待完善项"
            >
              体检通过率 {studioCtx.auditSummary.passRate}%（{studioCtx.auditSummary.pendingCount} 项待完善）
            </Link>
          ) : null}
        </div>
      )}

      <textarea
        ref={textareaRef}
        value={input}
        onChange={(event) => setInput(event.target.value)}
        onKeyDown={handleComposerKeyDown}
        rows={variant === 'hero' ? 3 : 2}
        aria-label="向 RepoCare 智能体发送消息"
        placeholder={
          connectedProject
            ? '描述代码问题，或输入需要分析的模块名…'
            : '描述维护问题，或粘贴相关代码…'
        }
      />

      <div className="cd-composer-toolbar">
        <div className="cd-composer-tools-left">
          {/* 姿态切换下拉选择器 */}
          <div className="cd-dropdown-anchor" ref={postureWrapRef}>
            <button
              type="button"
              className="cd-tool-chip is-posture"
              aria-haspopup="listbox"
              aria-expanded={postureMenuOpen}
              onClick={() => setPostureMenuOpen((v) => !v)}
            >
              <Compass size={13} aria-hidden="true" />
              <span>{currentPostureSpec.shortLabel}</span>
              <ChevronDown size={13} />
            </button>

            {postureMenuOpen && (
              <div className="cd-popover cd-posture-popover" role="listbox" aria-label="选择对话与任务模式">
                {POSTURE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="option"
                    aria-selected={posture === opt.id}
                    className={`cd-popover-item ${posture === opt.id ? 'is-selected' : ''}`}
                    onClick={() => {
                      setPosture(opt.id);
                      setPostureMenuOpen(false);
                    }}
                  >
                    <div>
                      <strong>{opt.label}</strong>
                      <small>{opt.hint}</small>
                    </div>
                    {posture === opt.id && <Check size={14} />}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 挂载仓库文件选择器 */}
          {studioCtx?.project && studioCtx.files.length > 0 && (
            <div className="cd-dropdown-anchor" ref={fileWrapRef}>
              <button
                type="button"
                className="cd-tool-chip"
                aria-expanded={filePickerOpen}
                title="挂载仓库内的指定源码文件"
                onClick={() => {
                  setFileFilter('');
                  setFilePickerOpen((v) => !v);
                }}
              >
                <AtSign size={13} />
                <span>挂载源码</span>
              </button>

              {filePickerOpen && (
                <div className="cd-popover cd-file-popover" role="dialog" aria-label="选择要挂载的源码文件">
                  <input
                    type="search"
                    value={fileFilter}
                    onChange={(event) => setFileFilter(event.target.value)}
                    placeholder="筛选文件路径…"
                    aria-label="筛选文件路径"
                    autoFocus
                  />
                  <div className="cd-file-list">
                    {filteredProjectFiles.length === 0 ? (
                      <p className="cd-file-empty">未匹配到源码文件</p>
                    ) : (
                      filteredProjectFiles.map((file) => (
                        <button
                          key={file.path}
                          type="button"
                          className={`cd-file-option ${attachedFile === file.path ? 'is-selected' : ''}`}
                          onClick={() => {
                            setAttachedFile(file.path);
                            setFilePickerOpen(false);
                            textareaRef.current?.focus();
                          }}
                        >
                          <FileCode2 size={13} />
                          <span>{file.path}</span>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 当同时连接了本机工作树与远端仓库时，支持在对话栏一键切换当前上下文分区 */}
          {Boolean(localProject && remoteProject) && (
            <button
              type="button"
              className="cd-tool-chip"
              title="在本地工作树与远端协同仓库之间切换对话上下文"
              onClick={() => {
                const nextZone = chatZone === 'local' ? 'remote' : 'local';
                setChatZone(nextZone);
                setAttachedFile('');
                void loadStudioContext(nextZone);
              }}
            >
              <GitBranch size={13} />
              <span>{chatZone === 'local' ? '上下文：本地工坊' : '上下文：远端仓库'}</span>
            </button>
          )}

          {/* 原生导入本地仓库 / 切换项目 */}
          <button
            type="button"
            className="cd-tool-chip"
            disabled={importingRepo}
            onClick={() => void handlePickNativeLocalRepo()}
            title={
              isDesktopApp
                ? '打开系统原生文件夹选择器导入本地 Git 仓库'
                : '连接或切换代码仓库'
            }
          >
            <FolderOpen size={13} />
            <span>{importingRepo ? '正在导入…' : isDesktopApp ? '导入本地仓库' : '连接仓库'}</span>
          </button>
        </div>

        <div className="cd-composer-tools-right">
          <Link
            href="/settings"
            className="cd-model-indicator"
            title="点击管理推理模型配置"
          >
            <span className={`cd-model-dot ${studioCtx?.modelConfigured ? 'is-cloud' : ''}`} />
            <span>
              {studioCtx?.modelConfigured
                ? studioCtx.modelName || '云端模型已就绪'
                : 'Pi-Agent 本地引擎'}
            </span>
          </Link>

          {busy ? (
            <button
              type="button"
              className="cd-send-button is-stop"
              aria-label="停止生成"
              title="停止生成"
              onClick={handleStopStream}
            >
              <Square size={13} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              className="cd-send-button"
              disabled={!input.trim()}
              aria-label="发送消息"
              title="发送消息 (Enter)"
              onClick={() => void sendPrompt()}
            >
              <ArrowUp size={17} strokeWidth={2.3} />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className={`cd-desk-root ${inspectorOpen ? 'has-inspector' : ''}`}>
      {/* 左侧主对话画布区 */}
      <div className="cd-conversation-column">
        {hasMessages ? (
          <>
            {/* 会话顶栏（仅进入对话流后显示） */}
            <header className="cd-session-bar">
              <div className="cd-session-title-wrap">
                <h1>{activeSession?.title || '智能体对话'}</h1>
                {activeSession?.repoName && (
                  <span className="cd-session-repo-tag">{activeSession.repoName}</span>
                )}
              </div>
              <div className="cd-session-actions">
                <button
                  type="button"
                  className="cd-ghost-btn"
                  onClick={handleStartNewChat}
                >
                  <MessageSquarePlus size={15} />
                  <span>新对话</span>
                </button>
                <button
                  type="button"
                  className="cd-ghost-btn"
                  aria-expanded={inspectorOpen}
                  onClick={() => setInspectorOpen((v) => !v)}
                >
                  {inspectorOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
                  <span>{inspectorOpen ? '收起画板' : '证据画板'}</span>
                </button>
              </div>
            </header>

            {/* 流式消息阅读流 */}
            <div className="cd-message-stream" role="log" aria-live="polite">
              {messages.map((turn) =>
                turn.role === 'user' ? (
                  <article key={turn.id} className="cd-turn cd-turn-user">
                    <div className="cd-user-bubble">
                      {turn.attachedFile && (
                        <div className="cd-user-attachment">
                          <FileCode2 size={12} />
                          <code>{turn.attachedFile}</code>
                        </div>
                      )}
                      <p>{turn.content}</p>
                    </div>
                  </article>
                ) : (
                  <article key={turn.id} className="cd-turn cd-turn-assistant">
                    <div className="cd-assistant-header">
                      <span className={`cd-assistant-emblem ${turn.streaming ? 'is-pulsing' : ''}`}>
                        <BrandMark size={18} />
                      </span>
                      <span className="cd-assistant-name">RepoCare</span>
                      {turn.modelLabel && (
                        <span className="cd-assistant-meta">{turn.modelLabel}</span>
                      )}
                      {typeof turn.durationMs === 'number' && (
                        <span className="cd-assistant-meta">
                          {(turn.durationMs / 1000).toFixed(1)}s
                        </span>
                      )}
                    </div>

                    {/* Claude Desktop 风格可折叠工具与思考轨迹胶囊 */}
                    {(turn.stageLabel ||
                      (turn.steps && turn.steps.length > 0) ||
                      turn.thinking ||
                      (turn.hits && turn.hits.length > 0)) && (
                      <div className="cd-trace-box">
                        <button
                          type="button"
                          className="cd-trace-toggle"
                          aria-expanded={Boolean(expandedTraces[turn.id])}
                          onClick={() =>
                            setExpandedTraces((prev) => ({
                              ...prev,
                              [turn.id]: !prev[turn.id],
                            }))
                          }
                        >
                          {turn.streaming ? (
                            <LoaderCircle size={13} className="aw-spin" />
                          ) : (
                            <ChevronRight
                              size={13}
                              className={expandedTraces[turn.id] ? 'is-rotated' : ''}
                            />
                          )}
                          <span>
                            {turn.streaming && turn.stageLabel
                              ? turn.stageLabel
                              : [
                                  turn.steps?.length ? `已完成 ${turn.steps.length} 步推理探查` : '',
                                  turn.hits?.length ? `检索 ${turn.hits.length} 处源码切片` : '',
                                  turn.security ? `安全核验 ${turn.security.score} 分` : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ') || '查看推理轨迹'}
                          </span>
                        </button>

                        {expandedTraces[turn.id] && (
                          <div className="cd-trace-details">
                            {turn.steps && turn.steps.length > 0 && (
                              <ul className="cd-step-list">
                                {turn.steps.map((step) => (
                                  <li key={step.id}>
                                    <span className={`cd-step-dot is-${step.status}`} />
                                    <strong>{step.title}</strong>
                                    {step.resultSummary && <small>{step.resultSummary}</small>}
                                  </li>
                                ))}
                              </ul>
                            )}
                            {turn.thinking && (
                              <pre className="cd-thinking-block">{turn.thinking}</pre>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* AI 流式 Markdown 正文（纸面无边框舒展排版） */}
                    <div className="cd-markdown-prose">
                      {turn.content ? (
                        <ReactMarkdown
                          skipHtml
                          remarkPlugins={[remarkGfm]}
                          components={{
                            a({ href, children }) {
                              const safe = safeExternalHttpUrl(href);
                              if (!safe) return <span>{children}</span>;
                              return (
                                <a
                                  href={safe}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(event) => {
                                    if (window.repocareDesktop?.openExternal) {
                                      event.preventDefault();
                                      void window.repocareDesktop.openExternal(safe);
                                    }
                                  }}
                                >
                                  {children}
                                </a>
                              );
                            },
                            code({ className, children, ...props }) {
                              const text = String(children).replace(/\n$/, '');
                              const isBlock = Boolean(className || text.includes('\n'));
                              if (!isBlock) {
                                return (
                                  <code className="cd-inline-code" {...props}>
                                    {children}
                                  </code>
                                );
                              }
                              const lang = className?.replace('language-', '') || 'code';
                              const blockKey = `${turn.id}-${lang}-${text.length}`;
                              return (
                                <div className="cd-code-card">
                                  <div className="cd-code-card-bar">
                                    <span>{lang}</span>
                                    <button
                                      type="button"
                                      onClick={() => void handleCopyText(blockKey, text, '代码片段已复制')}
                                    >
                                      {copiedId === blockKey ? <Check size={12} /> : <Copy size={12} />}
                                      <span>{copiedId === blockKey ? '已复制' : '复制'}</span>
                                    </button>
                                  </div>
                                  <pre>
                                    <code className={className} {...props}>
                                      {children}
                                    </code>
                                  </pre>
                                </div>
                              );
                            },
                          }}
                        >
                          {turn.content}
                        </ReactMarkdown>
                      ) : turn.streaming ? (
                        <p className="cd-streaming-placeholder">正在组织证据与回复…</p>
                      ) : null}
                    </div>

                    {/* Claude Desktop 标志性内嵌 Artifact 产物卡片 */}
                    {turn.artifact && (
                      <button
                        type="button"
                        className="cd-artifact-card"
                        onClick={() => {
                          setActiveTurnId(turn.id);
                          setInspectorTab('artifact');
                          setInspectorOpen(true);
                        }}
                      >
                        <span className="cd-artifact-icon">
                          <Layers size={18} />
                        </span>
                        <span className="cd-artifact-meta">
                          <strong>{turn.artifact.title}</strong>
                          <small>
                            待审阅候选产物 · <code>{turn.artifact.targetPath}</code>
                          </small>
                        </span>
                        <span className="cd-artifact-open-label">
                          在画板打开
                          <ArrowUpRight size={14} />
                        </span>
                      </button>
                    )}

                    {/* 真实源码证据切片药丸条 */}
                    {turn.hits && turn.hits.length > 0 && (
                      <div className="cd-citation-row" aria-label="命中的源码依据">
                        {turn.hits.map((hit) => (
                          <button
                            key={hit.chunkId}
                            type="button"
                            className="cd-citation-pill"
                            onClick={() => void openSourceInInspector(hit.filePath, turn.id)}
                          >
                            <FileCode2 size={12} />
                            <span>{hit.filePath}</span>
                            <small>L{hit.startLine}</small>
                          </button>
                        ))}
                      </div>
                    )}
                  </article>
                ),
              )}
              <div ref={streamEndRef} />
            </div>

            {/* 底部悬浮输入舱 */}
            <div className="cd-docked-composer-wrap">
              {renderComposer('docked')}
              <p className="cd-honesty-footnote">
                所有生成补丁与文档均为待审阅草稿；未经隔离运行器双版对照通过前，不会标记为已验证。
              </p>
            </div>
          </>
        ) : (
          <section className="cd-zero-stage" aria-labelledby="cd-greeting">
            <div className="cd-zero-hero">
              <div className="cd-greeting-emblem" aria-hidden="true">
                <BrandMark size={36} />
              </div>
              <h1 id="cd-greeting" className="cd-greeting-heading">
                {connectedProject
                  ? `${greeting}，当前工作区：${connectedProject.fullName.split('/').pop()}`
                  : `${greeting}，准备开始代码分析或维护讨论`}
              </h1>
              <p className="cd-greeting-sub">
                {connectedProject ? (
                  studioCtx?.files.length
                    ? `可从 ${studioCtx.files.length} 个源码文件中选择本次对话的参考文件。`
                    : '可以在消息中附上代码片段或错误日志。'
                ) : (
                  <>
                    可以直接提问，也可以
                    <button
                      type="button"
                      className="cd-sample-link"
                      disabled={loadingSample}
                      onClick={() => void handleConnectSampleRepo()}
                    >
                      {loadingSample ? '正在载入示例仓库…' : '载入示例仓库'}
                    </button>
                    。
                  </>
                )}
              </p>
            </div>

            {renderComposer('hero')}

            <div className="cd-starter-pills" role="group" aria-label="常用提问">
              {STARTER_QUESTIONS.map(({ label, posture, icon: Icon, projectPrompt, generalPrompt }) => (
                <button
                  key={posture}
                  type="button"
                  className="cd-starter-pill"
                  onClick={() => void sendPrompt(connectedProject ? projectPrompt : generalPrompt, posture)}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <div className="cd-zero-cards">
              <section className="cd-bento-card" aria-labelledby="cd-recent-heading">
                <header>
                  <h2 id="cd-recent-heading">
                    <Clock3 size={14} aria-hidden="true" />
                    <span>最近本地会话</span>
                  </h2>
                  {sessions.length > 0 && (
                    <span className="cd-card-count">{sessions.length}</span>
                  )}
                </header>
                {sessions.length === 0 ? (
                  <p className="cd-bento-empty">
                    本机还没有保存的会话。
                  </p>
                ) : (
                  <ul className="cd-recent-list">
                    {sessions.slice(0, 4).map((sess) => (
                      <li key={sess.id}>
                        <button
                          type="button"
                          className="cd-recent-open"
                          onClick={() => setActiveSessionId(sess.id)}
                        >
                          <strong>{sess.title}</strong>
                          <small>
                            {sess.repoName ? `${sess.repoName} · ` : ''}
                            {new Date(sess.updatedAt).toLocaleTimeString('zh-CN', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </small>
                        </button>
                        <button
                          type="button"
                          className="cd-recent-delete"
                          aria-label={`删除会话 ${sess.title}`}
                          onClick={() => handleDeleteSession(sess.id)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="cd-bento-card" aria-labelledby="cd-workspace-heading">
                <header>
                  <h2 id="cd-workspace-heading">工作区状态与跨端联动</h2>
                </header>
                {workbench ? (
                  <dl className="cd-workspace-status">
                    <div>
                      <dt>
                        {isCliSnapshotWorkspace(localProject) ? 'CLI 同步快照' : '本地工作树'}
                      </dt>
                      <dd>{localProject ? `${localProject.repoName} · ${localProject.branch}` : '未挂载'}</dd>
                    </div>
                    <div>
                      <dt>远端仓库</dt>
                      <dd>
                        {remoteProject?.fullName ?? '未连接'}
                        {remoteSource && ` · ${REPOSITORY_SOURCE_LABELS[remoteSource]}`}
                      </dd>
                    </div>
                    <div>
                      <dt>待审草稿</dt>
                      <dd>
                        {draftProject ? (
                          <PendingDraftCount key={draftProject.repoUrl} drafts={workbench.drafts} />
                        ) : '0 份'}
                      </dd>
                    </div>
                    {bridge?.status === 'active' && (
                      <div>
                        <dt>挂起任务</dt>
                        <dd>
                          {bridge.remoteFullName}
                          {bridgeIssue != null && ` #${bridgeIssue}`}
                        </dd>
                      </div>
                    )}
                  </dl>
                ) : (
                  <p className="cd-bento-empty">{workbenchError ? '暂时无法读取工作区状态。' : '正在读取工作区状态…'}</p>
                )}
                <div className="cd-workspace-links">
                  <Link href="/local">查看本地工作树</Link>
                  <Link href="/improvements">打开草稿箱</Link>
                </div>
              </section>
            </div>
          </section>
        )}
      </div>

      {/* 右侧独立内嵌圆角 Artifact & 源码证据画板（关闭时严格附加 inert 防止焦点残留） */}
      <aside
        className={`cd-inspector-pane ${inspectorOpen ? 'is-open' : ''}`}
        aria-label="产物与源码证据画板"
        inert={!inspectorOpen}
      >
        <header className="cd-inspector-header">
          <div className="cd-inspector-tabs" role="tablist" aria-label="画板视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={inspectorTab === 'artifact'}
              className={inspectorTab === 'artifact' ? 'is-active' : ''}
              onClick={() => setInspectorTab('artifact')}
            >
              候选产物
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspectorTab === 'source'}
              className={inspectorTab === 'source' ? 'is-active' : ''}
              onClick={() => setInspectorTab('source')}
            >
              源码依据
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspectorTab === 'evidence'}
              className={inspectorTab === 'evidence' ? 'is-active' : ''}
              onClick={() => setInspectorTab('evidence')}
            >
              安全护栏
            </button>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭证据画板"
            onClick={() => setInspectorOpen(false)}
          >
            <X size={16} />
          </button>
        </header>

        <div className="cd-inspector-body">
          {inspectorTab === 'artifact' && (
            inspectedTurn?.artifact ? (
              <div className="cd-artifact-viewer">
                <div className="cd-artifact-banner">
                  <div>
                    <span className="cd-draft-badge">待审阅草稿 · 未执行容器验证</span>
                    <h3>{inspectedTurn.artifact.title}</h3>
                    <code>{inspectedTurn.artifact.patchedFilePath || inspectedTurn.artifact.targetPath}</code>
                  </div>
                  <div className="cd-artifact-banner-actions">
                    <button
                      type="button"
                      className="button button-secondary"
                      onClick={() =>
                        void handleCopyText(
                          'artifact-copy',
                          inspectedTurn.artifact!.patchedCode ||
                            inspectedTurn.artifact!.openapiYaml ||
                            inspectedTurn.artifact!.content,
                          '产物内容已复制',
                        )
                      }
                    >
                      <Copy size={13} />
                      <span>复制</span>
                    </button>
                    {studioCtx?.localWorkingTree && (
                      <button
                        type="button"
                        className="button button-primary"
                        disabled={savingDraft}
                        onClick={() => void handleWriteArtifactToLocal(inspectedTurn.artifact!)}
                      >
                        <FileCheck2 size={14} />
                        <span>{savingDraft ? '正在写入…' : '写入本机工作树'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={studioCtx?.localWorkingTree ? 'button button-secondary' : 'button button-primary'}
                      disabled={savingDraft || !studioCtx?.project}
                      onClick={() => void handleSaveArtifactToDrafts(inspectedTurn.artifact!)}
                    >
                      <FileCheck2 size={14} />
                      <span>{savingDraft ? '正在保存…' : '存入草稿中心'}</span>
                    </button>
                  </div>
                </div>

                <div className="cd-artifact-mode-bar" role="group" aria-label="产物视图切换">
                  <button
                    type="button"
                    aria-pressed={artifactViewMode === 'preview'}
                    className={artifactViewMode === 'preview' ? 'is-active' : ''}
                    onClick={() => setArtifactViewMode('preview')}
                  >
                    渲染预览
                  </button>
                  {Boolean(inspectedTurn.artifact.patchedCode && inspectedTurn.artifact.originalCode) && (
                    <button
                      type="button"
                      aria-pressed={artifactViewMode === 'diff'}
                      className={artifactViewMode === 'diff' ? 'is-active' : ''}
                      onClick={() => setArtifactViewMode('diff')}
                    >
                      修改对比 (Diff)
                    </button>
                  )}
                  <button
                    type="button"
                    aria-pressed={artifactViewMode === 'raw'}
                    className={artifactViewMode === 'raw' ? 'is-active' : ''}
                    onClick={() => setArtifactViewMode('raw')}
                  >
                    原始源码
                  </button>
                </div>

                {artifactViewMode === 'diff' &&
                inspectedTurn.artifact.patchedCode &&
                inspectedTurn.artifact.originalCode ? (
                  <div className="cd-artifact-diff" role="region" aria-label="代码修改前后差异">
                    {draftDiff(
                      inspectedTurn.artifact.originalCode,
                      inspectedTurn.artifact.patchedCode,
                    ).rows.map((row, idx) => (
                      <div key={idx} className={`cd-diff-row is-${row.type}`}>
                        <span className="cd-diff-ln">{row.oldLine ?? ''}</span>
                        <span className="cd-diff-ln">{row.newLine ?? ''}</span>
                        <code>{row.text || ' '}</code>
                      </div>
                    ))}
                  </div>
                ) : artifactViewMode === 'preview' ? (
                  <div className="cd-artifact-preview">
                    {inspectedTurn.artifact.mermaidCode && (
                      <MermaidDiagram
                        title={`${inspectedTurn.artifact.title} · 拓扑视图`}
                        code={inspectedTurn.artifact.mermaidCode}
                      />
                    )}
                    {inspectedTurn.artifact.language === 'markdown' ? (
                      <div className="cd-markdown-prose">
                        <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]}>
                          {inspectedTurn.artifact.content}
                        </ReactMarkdown>
                      </div>
                    ) : (
                      <pre className="cd-artifact-code">
                        <code>
                          {inspectedTurn.artifact.patchedCode ||
                            inspectedTurn.artifact.openapiYaml ||
                            inspectedTurn.artifact.content}
                        </code>
                      </pre>
                    )}
                  </div>
                ) : (
                  <pre className="cd-artifact-code">
                    <code>
                      {inspectedTurn.artifact.patchedCode ||
                        inspectedTurn.artifact.openapiYaml ||
                        inspectedTurn.artifact.content}
                    </code>
                  </pre>
                )}
              </div>
            ) : (
              <div className="cd-inspector-empty">
                <Layers size={26} strokeWidth={1.5} />
                <h3>暂无生成的候选产物</h3>
                <p>
                  连接代码仓库后，切换至「架构推演」「安全审查」或「单元测试」模式提问，生成的结构化文档与候选补丁将在此处独立展示。
                </p>
              </div>
            )
          )}

          {inspectorTab === 'source' && (
            previewFilePath ? (
              <div className="cd-artifact-viewer">
                <div className="cd-artifact-banner">
                  <div>
                    <span className="cd-draft-badge">只读仓库快照</span>
                    <h3>{previewFilePath.split('/').pop()}</h3>
                    <code>{previewFilePath}</code>
                  </div>
                  <Link
                    href={`/studio?file=${encodeURIComponent(previewFilePath)}`}
                    className="button button-secondary"
                  >
                    <span>在代码台打开</span>
                    <ArrowUpRight size={13} />
                  </Link>
                </div>
                <pre className="cd-artifact-code">
                  <code>{loadingFile ? '正在读取文件快照…' : previewFileContent}</code>
                </pre>
              </div>
            ) : inspectedTurn?.hits && inspectedTurn.hits.length > 0 ? (
              <div className="cd-hit-cards">
                {inspectedTurn.hits.map((hit) => (
                  <article key={hit.chunkId} className="cd-hit-card">
                    <header>
                      <code>
                        {hit.filePath}:L{hit.startLine}-{hit.endLine}
                      </code>
                      <button
                        type="button"
                        onClick={() => void openSourceInInspector(hit.filePath, inspectedTurn.id)}
                      >
                        查看全文
                      </button>
                    </header>
                    <pre>
                      <code>{hit.snippet}</code>
                    </pre>
                  </article>
                ))}
              </div>
            ) : (
              <div className="cd-inspector-empty">
                <FileCode2 size={26} strokeWidth={1.5} />
                <h3>尚未选择源码切片</h3>
                <p>点击对话下方的源码引用胶囊，即可在此并排查阅真实仓库文件上下文。</p>
              </div>
            )
          )}

          {inspectorTab === 'evidence' && (
            inspectedTurn?.security ? (
              <div className="cd-security-panel">
                <div className="cd-security-score-card">
                  <div>
                    <span>静态安全与路径核验评分</span>
                    <strong>{inspectedTurn.security.score} / 100</strong>
                  </div>
                  <span
                    className={`cd-sec-verdict ${
                      inspectedTurn.security.passed ? 'is-pass' : 'is-warn'
                    }`}
                  >
                    {inspectedTurn.security.passed ? '静态规则通过' : '含待人工核对项'}
                  </span>
                </div>
                <p className="cd-security-note">
                  真实文件引用核验率：{Math.round(inspectedTurn.security.verifiedReferenceRate * 100)}%。静态扫描不能替代真实测试执行，正式交付前请前往 Issue 分诊或草稿中心核对。
                </p>
                {inspectedTurn.security.findings.length > 0 && (
                  <ul className="cd-finding-list">
                    {inspectedTurn.security.findings.map((f) => (
                      <li key={f.id}>
                        <strong>
                          [{f.severity.toUpperCase()}] {f.rule}
                        </strong>
                        <p>{f.message}</p>
                        <small>建议：{f.suggestion}</small>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <div className="cd-inspector-empty">
                <ShieldCheck size={26} strokeWidth={1.5} />
                <h3>AST 安全与幻觉核验护栏</h3>
                <p>对已连接仓库执行源码问答或审查时，系统将自动核验模型引用的文件路径是否真实存在并扫描常见安全隐患。</p>
              </div>
            )
          )}
        </div>
      </aside>
    </div>
  );
}
