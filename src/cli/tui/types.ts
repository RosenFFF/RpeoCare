import type { CliAgentChatResponse } from '../../contracts/cli-bridge';
import type { StudioProjectFile, StudioTaskMode } from '../../contracts/studio';
import type { WorkspaceZone } from '../../contracts/zones';

/**
 * RepoCare TUI Studio 核心状态与交互契约（对标并超越 Claude CLI 2.x）。
 */

/** TUI 终端渲染器模式：默认全屏独占画布（Alternate Screen），支持 /tui 切换经典内联模式 */
export type TuiRendererMode = 'fullscreen' | 'classic';

/** Shift+Tab 循环切换的四大工程与创意协作姿态 */
export type TuiPostureMode = 'explain' | 'brainstorm' | 'review-guard' | 'draft-verify';

/** /effort 推理与上下文检索深度档位 */
export type TuiEffortLevel = 'low' | 'medium' | 'high';

/** 模型通道偏好：自动跟随工作台/环境变量 或 强制使用本地确定性静态+RAG引擎 */
export type TuiModelPreference = 'auto' | 'local';

/** 对话流中的单条工具执行步骤记录 */
export type TuiToolStep = CliAgentChatResponse['steps'][number];

/** 对话流消息节点类型 */
export interface TuiTranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'shell';
  content: string;
  timestamp: string;
  /** 助手消息关联的模型与引擎标识 */
  modelBadge?: string;
  /** 助手消息执行的工具调用链 */
  steps?: TuiToolStep[];
  /** 本轮实际核验过的真实源码路径 */
  verifiedFiles?: string[];
  /** 本轮挂载的 @file 引用列表 */
  mentionedFiles?: string[];
  /** Shell 直通命令退出码与耗时 */
  shellMeta?: {
    command: string;
    exitCode: number;
    durationMs: number;
  };
  /** 消息语义状态色 */
  tone?: 'neutral' | 'success' | 'warning' | 'danger';
}

/** 斜杠命令注册表元数据 */
export interface TuiSlashCommandSpec {
  command: string;
  argHint?: string;
  summary: string;
  description?: string;
  category: 'agent' | 'governance' | 'bridge' | 'view';
}

/** 输入框上方悬浮自动补全候选条目（支持 / 命令面板与 @ 文件选择器） */
export interface TuiPaletteCandidate {
  kind: 'slash' | 'file';
  /** 插入或匹配的标识值（如 "/audit" 或 "src/cli/index.ts"） */
  value: string;
  /** 主显示标题 */
  label: string;
  /** 右侧辅助说明（如参数签名或文件语言/大小） */
  hint: string;
  /** 详细描述 */
  description?: string;
}

/** 本地 Git 工作区实时状态脉冲 */
export interface TuiGitPulse {
  isGitRepo?: boolean;
  repoName: string;
  rootDir: string;
  repoUrl?: string;
  branch: string;
  shortSha: string;
  commitSha?: string;
  stagedCount: number;
  modifiedCount: number;
  untrackedCount: number;
}

/** 自动扫描加载的项目记忆快照（AGENTS.md / REPOCARE.md / .repocare/memory.md） */
export interface TuiProjectMemory {
  sources: { path: string; lineCount: number }[];
  combinedExcerpt: string;
}

/** 单行编辑缓冲区状态 */
export interface TuiLineBuffer {
  text: string;
  /** 基于 Intl.Segmenter 字素簇（grapheme）的光标索引，避免切碎中文、变体选择符或复合 Emoji */
  cursor: number;
}

/** 输入框内检测到的实时补全触发器（/ 命令 或 @ 文件） */
export interface TuiActiveTrigger {
  kind: 'slash' | 'file';
  query: string;
  /** 触发符（/ 或 @）在字素簇数组中的起始下标 */
  startIndex: number;
  /** 当前光标在字素簇数组中的结束下标 */
  endIndex: number;
}

/** Raw-Mode 键盘解析出的语义事件 */
export type TuiKeyAction =
  | { kind: 'insert'; text: string }
  | { kind: 'submit' }
  | { kind: 'tab' }
  | { kind: 'cycle-posture' }
  | { kind: 'escape' }
  | { kind: 'backspace' }
  | { kind: 'delete' }
  | { kind: 'left' }
  | { kind: 'right' }
  | { kind: 'home' }
  | { kind: 'end' }
  | { kind: 'up' }
  | { kind: 'down' }
  | { kind: 'page-up' }
  | { kind: 'page-down' }
  | { kind: 'scroll-up' }
  | { kind: 'scroll-down' }
  | { kind: 'zone-local' }
  | { kind: 'zone-remote' }
  | { kind: 'zone-flip' }
  | { kind: 'clear-line' }
  | { kind: 'delete-word' }
  | { kind: 'clear-screen' }
  | { kind: 'toggle-details' }
  | { kind: 'toggle-sidebar' }
  | { kind: 'open-palette' }
  | { kind: 'interrupt' }
  | { kind: 'eof' }
  | { kind: 'noop' };

/** 供渲染引擎纯函数绘制的完整视图模型快照 */
export interface TuiRenderViewState {
  width: number;
  height: number;
  version: string;
  rendererMode: TuiRendererMode;
  activeZone?: WorkspaceZone;
  posture: TuiPostureMode;
  taskMode: StudioTaskMode;
  effort: TuiEffortLevel;
  modelPreference: TuiModelPreference;
  activeModelLabel: string;
  pairedSource: 'desktop' | 'remote' | 'offline';
  desktopPid?: number;
  webUrl?: string;
  git: TuiGitPulse;
  memory: TuiProjectMemory;
  pinnedFiles: string[];
  entries: TuiTranscriptEntry[];
  buffer: TuiLineBuffer;
  placeholder: string;
  palette: {
    open: boolean;
    title: string;
    items: TuiPaletteCandidate[];
    selectedIndex: number;
  };
  busy: {
    active: boolean;
    label: string;
    spinnerFrame: number;
    startedAtMs: number;
    nowMs: number;
    liveSteps: TuiToolStep[];
    /** 流式生成期间实时递增的助手文本草稿预览 */
    streamingPreview?: string;
  };
  showDetails: boolean;
  showSidebar: boolean;
  /** 距离对话流底部的向上滚动行数（0 表示紧贴最新消息） */
  scrollOffset: number;
  statusBanner?: { text: string; tone: 'info' | 'success' | 'warning' | 'danger' };
  totalTurns: number;
  totalToolCalls: number;
}

const zoneDescription = '翻转切换本地工坊与远端开源社区分区，或唤醒对应工作台卡片';

/** 全套内置斜杠命令清单（同时驱动 /help 文档与 / 悬浮面板） */
export const TUI_SLASH_COMMANDS: readonly TuiSlashCommandSpec[] = [
  { command: '/help', summary: '显示快捷键、斜杠命令与模块调度指南', category: 'view' },
  { command: '/brainstorm', argHint: '[主题]', summary: '切换至灵感共创姿态，或围绕主题开展项目头脑风暴', category: 'agent' },
  { command: '/launch', argHint: '<desktop|web|studio|map|evidence|audit|drafts|local|remote|flip|chat|gitee>', summary: '一键启动或唤醒 RepoCare 各大功能模块', category: 'bridge' },
  { command: '/desktop', summary: '在后台拉起 RepoCare Desktop 原生桌面客户端并自动配对', category: 'bridge' },
  { command: '/web', summary: '启动或打开本地 RepoCare Web 工作台服务', category: 'bridge' },
  { command: '/local', summary: '在桌面端或浏览器唤醒本地工作树与变更安检舱 (/local)', category: 'bridge' },
  { command: '/zone', argHint: '[local|remote|flip]', description: zoneDescription, summary: zoneDescription, category: 'bridge' },
  { command: '/bridge', argHint: '[status|checkout|push]', summary: '查看双域配对与远端挂起 Issue，或将本地修改一键桥接至远端草稿箱', category: 'bridge' },
  { command: '/studio', summary: '唤醒 3D 代码阅读与 AST 架构辅助工作台 (CodeStudio)', category: 'bridge' },
  { command: '/map', summary: '唤醒项目 3D 开源维护地图与态势总览 (Overview)', category: 'bridge' },
  { command: '/evidence', summary: '打开 12 仓双版对照验证基准与三态反例中心', category: 'governance' },
  { command: '/verify', argHint: '[receipt.json]', summary: '在终端内运行双版同测试证据复核引擎（默认 12 仓基准）', category: 'governance' },
  { command: '/audit', summary: '运行八项开源治理体检并生成分级修复建议', category: 'governance' },
  { command: '/scan', argHint: '[path]', summary: '运行 AST 安全护栏扫描与隐患定位', category: 'governance' },
  { command: '/diff', argHint: '[staged]', summary: '彩色预览当前 Git 工作区或暂存区代码差异', category: 'governance' },
  { command: '/model', argHint: '[auto|local|test|clear|set <provider> <model> <key> [url]]', summary: '查看、测速或直接配置 pi-agent 云端大模型连接', category: 'agent' },
  { command: '/mode', argHint: '<explain|review|architecture|test|api>', summary: '切换智能体专项分析任务模式', category: 'agent' },
  { command: '/effort', argHint: '<low|medium|high>', summary: '调整上下文采集广度与推理深度档位', category: 'agent' },
  { command: '/memory', argHint: '[show|add <规则>]', summary: '查看 AGENTS.md 项目记忆或追加本地记忆规则', category: 'agent' },
  { command: '/compact', summary: '将多轮长对话提炼压缩为结构化维护摘要', category: 'agent' },
  { command: '/status', summary: '查看 Desktop 同机桥接与工作台同步状态', category: 'bridge' },
  { command: '/doctor', summary: '执行本机运行时、Git、测试器与桥接健康诊断', category: 'governance' },
  { command: '/drafts', summary: '列出工作台草稿箱中的待审阅变更草稿', category: 'bridge' },
  { command: '/push', argHint: '<file>', summary: '将本地文件作为受控草稿推送至 Desktop 审阅', category: 'bridge' },
  { command: '/open', argHint: '[studio|audit|drafts|overview|evidence|cli|docs|local|tree|remote|flip|chat|gitee]', summary: '在桌面端或浏览器中打开指定页面', category: 'bridge' },
  { command: '/tui', argHint: '[fullscreen|classic]', summary: '热切换全屏独占画布 / 经典内联渲染器', category: 'view' },
  { command: '/sidebar', summary: '显示或隐藏全屏右侧实时工作区遥测侧边栏', category: 'view' },
  { command: '/clear', summary: '清空当前屏幕对话记录并重置滚动位置', category: 'view' },
  { command: '/exit', summary: '退出交互式 TUI 并恢复终端主缓冲区', category: 'view' },
];

/** 供 @file 引用注入的附加文件结构 */
export type TuiMentionedFile = StudioProjectFile;
