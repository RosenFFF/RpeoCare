"use client";

import Link from "next/link";
import { BrandMark } from "../../shared/components/brand-mark";
import { DesktopNavigationButtons } from "../../shared/components/desktop-chrome-bridge";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Bell,
  BookOpenCheck,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Command,
  FolderGit2,
  GitBranch,
  GitFork,
  Globe2,
  Menu,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  X,
} from "lucide-react";
import { ThemePicker } from "../../shared/components/theme-picker";
import { useAppearance } from "@/shared/lib/use-appearance";
import { useWorkspacePreferences } from "@/shared/lib/workspace-settings";
import { navigation, resolveViewZone, type ViewId } from "@/shared/lib/navigation";
import {
  WORKSPACE_ZONE_META,
  flipWorkspaceZone,
  isCliSnapshotWorkspace,
  resolveZoneTransitionDirection,
  type WorkspaceZone,
  type ZoneTransitionDirection,
} from "@/contracts/zones";
import {
  getStudioModuleSpec,
  getStudioWorkspace,
  resolveStudioModule,
  STUDIO_WORKSPACES,
  type StudioWorkspaceId,
} from "@/shared/lib/studio-navigation";
import { GitItems } from "@/features/workbench/git-items";
import { DraftWorkspace } from "@/features/workbench/draft-workspace";
import { api, changed, useWorkbench } from "@/features/workbench/client";
import { ClaudeDeskView } from "../../features/desktop-chat/claude-desk-view";
import { LocalWorkspaceView } from "../../features/local/local-workspace-view";
import { OverviewView } from "../../features/overview/overview-view";
import { AuditView } from "../../features/audit/audit-view";
import { SettingsView } from "../../features/settings/settings-view";
import { StudioView } from "../../features/studio/studio-view";
import { CodeAssistantWidget } from "../../features/studio/assistant-widget";
import { ProjectActivityContext, useProjectActivity } from "@/features/workbench/use-project-activity";
import { ActivityNotifications } from "@/features/workbench/project-activity";
import { RepositoryChooser } from "@/features/workbench/repository-chooser";
import { SpatialRail, SpatialTransitionHud } from "./spatial-rail";
import { ZoneSwitcher } from "./zone-switcher";
import "./desktop-shell.css";

type Modal = "search" | "project" | "notifications" | null;
const ZONE_STORAGE_KEY = "repocare.workspace.zone.v1";
const STAGE_DURATION_MS = 460;
const HUD_DURATION_MS = 900;
const RAIL_AUTO_COLLAPSE_MS = 370;
// 跨独立路由（如 /docs 或 /evidence）返回工作区时，同步保留母轨收起态、桌面壳层标记与分区记忆，杜绝首帧跳闪。
let pendingTransition: { zone: WorkspaceZone; startedAt: number } | null = null;
let persistedRailCollapsed = false;
let persistedDesktopShell = false;
let persistedPreferredZone: WorkspaceZone = "remote";
let pendingRailCollapseAt: number | null = null;

interface SidebarNavItem {
  key: string;
  label: string;
  english: string;
  keywords?: string;
  href: string;
  icon: typeof Network;
  viewId: ViewId;
  zone?: WorkspaceZone;
  studioWorkspace?: StudioWorkspaceId;
  badge?: string;
}

function pickNav(id: ViewId) {
  return navigation.find((entry) => entry.id === id)!;
}

/** 本地开发分区专属导航组：聚焦本机变更门禁、合规安检、3D 架构影响面透视与代码单测辅助 */
const localSidebarGroups: { label: string; items: SidebarNavItem[] }[] = [
  {
    label: "本机变更与门禁",
    items: [
      {
        key: "local-tree",
        label: "工作树与安检",
        english: "Working Tree & Diff",
        keywords: "本地仓库 git diff status 未提交变更 桥接 安检舱 双版对照",
        href: "/local",
        icon: pickNav("local").icon,
        viewId: "local",
        zone: "local",
      },
      {
        key: "local-audit",
        label: "本地合规体检",
        english: "Local Readiness Audit",
        keywords: "本地体检 开源合规 许可证 规则扫描 工程门禁 Pre-PR",
        href: "/audit?zone=local",
        icon: pickNav("audit").icon,
        viewId: "audit",
        zone: "local",
      },
    ],
  },
  {
    label: "代码透视与辅助",
    items: STUDIO_WORKSPACES.map((workspace) => ({
      key: `studio-${workspace.id}`,
      label: workspace.label,
      english: workspace.english,
      keywords: "代码开发台 架构图谱 爆炸半径 静态诊断 单元测试 OpenAPI",
      href: workspace.modules[0].href,
      icon: workspace.modules[0].icon,
      viewId: "studio" as const,
      zone: "local" as const,
      studioWorkspace: workspace.id,
    })),
  },
];

/** 远端开源协同分区专属导航组：聚焦 GitHub / Gitee 社区态势、Issue 对照验证与受控 PR 交付 */
const remoteSidebarGroups: { label: string; items: SidebarNavItem[] }[] = [
  {
    label: "社区态势与治理",
    items: [
      {
        key: "overview",
        label: "项目概览",
        english: "Community Overview",
        keywords: "3D 维护地图 远端态势 GitHub Gitee",
        href: "/overview",
        icon: pickNav("overview").icon,
        viewId: "overview",
        zone: "remote",
      },
      {
        key: "remote-audit",
        label: "项目体检",
        english: "Project Audit",
        keywords: "远端体检 固定SHA 规则扫描 健康度",
        href: "/audit?zone=remote",
        icon: pickNav("audit").icon,
        viewId: "audit",
        zone: "remote",
      },
    ],
  },
  {
    label: "协同与受控交付",
    items: [
      {
        key: "issues",
        label: "Issue 分诊",
        english: "Issue Triage",
        keywords: "问题分诊 复现 双版对照 补丁验证 拉入本地",
        href: "/issues",
        icon: pickNav("issues").icon,
        viewId: "issues",
        zone: "remote",
      },
      {
        key: "pull-requests",
        label: "PR 检查",
        english: "Pull Requests",
        keywords: "代码评审 合并请求 航道 GitHub Gitee",
        href: "/pull-requests",
        icon: pickNav("pull-requests").icon,
        viewId: "pull-requests",
        zone: "remote",
      },
      {
        key: "improvements",
        label: "草稿与交付",
        english: "Drafts & Delivery",
        keywords: "草稿箱 发布 Draft PR Gitee PR 补丁导出 桥接",
        href: "/improvements",
        icon: pickNav("improvements").icon,
        viewId: "improvements",
        zone: "remote",
      },
    ],
  },
];

const evidenceLink = {
  key: "evidence",
  label: "验证案例",
  english: "Evidence replay",
  keywords: "历史验证 双版对照 回归案例 benchmark",
  href: "/evidence",
  icon: BookOpenCheck,
};
type QuickJumpEntry = Pick<SidebarNavItem, "key" | "label" | "english" | "href" | "icon" | "keywords">;
const giteeSettingsLink: QuickJumpEntry = {
  key: "settings-gitee",
  label: "Gitee 码云接入",
  english: "Gitee Integration",
  keywords: "码云 Gitee 令牌 开源社区 国内托管",
  href: "/settings?section=gitee",
  icon: Globe2,
};
const mcpSettingsLink: QuickJumpEntry = {
  key: "settings-mcp",
  label: "MCP 协议接入",
  english: "MCP Protocol",
  keywords: "工具协议 外部服务 JSON-RPC",
  href: "/settings?section=mcp",
  icon: PlugZap,
};
const cliSettingsLink: QuickJumpEntry = {
  key: "settings-cli",
  label: "CLI 终端联动",
  english: "CLI Ecosystem",
  keywords: "命令行 CLI 终端 token 同步 SARIF CI 脚手架",
  href: "/settings?section=cli",
  icon: Terminal,
};

const studioShortcuts = STUDIO_WORKSPACES.flatMap((workspace) =>
  workspace.modules.map((tool) => ({ ...tool, key: `tool-${tool.id}`, parentKey: `studio-${workspace.id}` })),
);
const quickJumpEntries: QuickJumpEntry[] = [
  {
    key: "chat-desk",
    label: "智能体对话",
    english: "Assistant Chat",
    keywords: "对话 问答 灵感 Artifacts Claude 桌面 本地开发",
    href: "/chat",
    icon: pickNav("chat").icon,
  },
  ...localSidebarGroups.flatMap((group) => group.items),
  ...remoteSidebarGroups.flatMap((group) => group.items),
  evidenceLink,
  giteeSettingsLink,
  cliSettingsLink,
  mcpSettingsLink,
  {
    key: "settings-main",
    label: "工作区设置",
    english: "Settings",
    keywords: "模型连接 API Key GitHub Gitee 项目规则",
    href: "/settings",
    icon: pickNav("settings").icon,
  },
];

function isSidebarItemActive(
  item: SidebarNavItem,
  view: ViewId,
  panel: string | null,
  mode: string | null,
) {
  if (item.studioWorkspace) {
    if (view !== "studio") return false;
    return getStudioWorkspace(resolveStudioModule(panel, mode)).id === item.studioWorkspace;
  }
  return view === item.viewId;
}

/** 渲染双域主导航分组；仅在跨本地/远端空间切换转场时播放方向性错峰滑入动画，同空间模块点击零闪烁 */
function SidebarNavGroups({
  zone,
  view,
  onNavigate,
  queryPanel,
  queryMode,
  draftCount,
  localBadges,
  animating = false,
}: {
  zone: WorkspaceZone;
  view: ViewId;
  onNavigate: () => void;
  queryPanel: string | null;
  queryMode: string | null;
  draftCount?: number;
  localBadges?: Record<string, string | undefined>;
  animating?: boolean;
}) {
  const groups = zone === "local" ? localSidebarGroups : remoteSidebarGroups;
  return (
    <nav
      key={zone}
      className={`nav-groups rc-zone-nav rc-zone-nav-${zone}${animating ? " is-zone-animating" : ""}`}
      aria-label={zone === "local" ? "本地开发流程" : "远端开源协同流程"}
    >
      {groups.map((group) => (
        <div className="nav-group" key={group.label}>
          <span className="nav-group-label">{group.label}</span>
          <div className="nav-links">
            {group.items.map((item, index) => {
              const Icon = item.icon;
              const active = isSidebarItemActive(
                item,
                view,
                queryPanel,
                queryMode,
              );
              const badgeText =
                item.viewId === "improvements" && draftCount && draftCount > 0
                  ? String(draftCount)
                  : item.badge;
              const liveCssBadge = localBadges?.[item.key];
              return (
                <Link
                  key={item.key}
                  href={item.href}
                  onClick={onNavigate}
                  aria-label={item.label}
                  title={item.label}
                  aria-current={active ? "page" : undefined}
                  data-live-badge={liveCssBadge || undefined}
                  style={{ "--stagger-idx": index } as React.CSSProperties}
                  className={`nav-link rc-stagger-item ${active ? "active" : ""}`}
                >
                  <Icon size={18} strokeWidth={1.7} />
                  <span>{item.label}</span>
                  {badgeText ? (
                    <em className="nav-mini-badge" aria-hidden="true">
                      {badgeText}
                    </em>
                  ) : null}
                </Link>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}

function GlobalNavLinks({ view, section, onNavigate }: {
  view: ViewId;
  section?: string | null;
  onNavigate: () => void;
}) {
  const settingsActive = view === "settings";
  const settingsBadge = settingsActive && (
    section === "gitee" ? "Gitee" : section === "cli" || section === "mcp" ? section.toUpperCase() : null
  );
  const settingsLabel = settingsBadge ? `工作区设置（${settingsBadge}）` : "工作区设置";

  return (
    <>
      <Link
        href={evidenceLink.href}
        className="nav-link"
        title={evidenceLink.label}
        aria-label={evidenceLink.label}
        onClick={onNavigate}
      >
        <BookOpenCheck size={18} strokeWidth={1.7} />
        <span>{evidenceLink.label}</span>
      </Link>
      <Link
        href="/settings"
        aria-label={settingsLabel}
        title={settingsLabel}
        onClick={onNavigate}
        className={`nav-link ${settingsActive ? "active" : ""}`}
        aria-current={settingsActive ? "page" : undefined}
      >
        <SettingsIcon />
        <span>工作区设置</span>
        {settingsBadge && <em className="nav-mini-badge">{settingsBadge}</em>}
      </Link>
      <Link
        href="/docs"
        className="nav-link"
        aria-label="使用指南"
        title="使用指南"
        onClick={onNavigate}
      >
        <CircleHelp size={18} strokeWidth={1.7} />
        <span>使用指南</span>
      </Link>
    </>
  );
}

function DynamicSidebarRegion({
  zone,
  onSyncZoneParam,
  view,
  workbench,
  onNavigate,
  animating,
}: {
  zone: WorkspaceZone;
  onSyncZoneParam: (zoneParam: string | null) => void;
  view: ViewId;
  workbench: ReturnType<typeof useWorkbench>["data"];
  onNavigate: () => void;
  animating: boolean;
}) {
  const searchParams = useSearchParams();
  const panel = searchParams.get("panel");
  const mode = searchParams.get("mode");
  const section = searchParams.get("section");
  const zoneParam = searchParams.get("zone");

  useEffect(() => {
    onSyncZoneParam(zoneParam);
  }, [zoneParam, onSyncZoneParam]);

  const activeDraftCount = workbench?.drafts?.filter((d) => !d.archived && d.status === "draft").length || 0;
  const [localChangedCount, setLocalChangedCount] = useState<number | null>(null);
  const localRoot = workbench?.localProject?.rootPath;

  useEffect(() => {
    if (zone !== "local" || !localRoot || isCliSnapshotWorkspace({ rootPath: localRoot })) {
      setLocalChangedCount(null);
      return;
    }
    const controller = new AbortController();
    async function probeCount() {
      try {
        const res = await fetch("/api/workbench/local", { cache: "no-store", signal: controller.signal });
        if (!res.ok) return;
        const payload = (await res.json()) as { tree?: { files?: unknown[] } | null };
        if (!controller.signal.aborted) {
          setLocalChangedCount(Array.isArray(payload.tree?.files) ? payload.tree!.files.length : null);
        }
      } catch {
        // 静默忽略侧栏角标探测失败
      }
    }
    void probeCount();
    let lastFocusProbe = 0;
    const onProjectChange = () => { void probeCount(); };
    const onFocusOrVisible = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastFocusProbe < 1500) return;
      lastFocusProbe = now;
      void probeCount();
    };
    window.addEventListener("repocare-project-change", onProjectChange);
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      controller.abort();
      window.removeEventListener("repocare-project-change", onProjectChange);
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [zone, localRoot]);

  const localAuditRun = workbench?.localProject?.latestAuditRunId
    ? workbench.runs?.find((r) => r.id === workbench.localProject?.latestAuditRunId)
    : undefined;
  const localAuditAttention =
    (localAuditRun?.report?.checks?.filter((c) => c.status === "needs_attention").length || 0) +
    (localAuditRun?.report?.localEngineeringGate?.blockerCount || 0);

  const hasActiveBridge = workbench?.activeBridge?.status === "active";
  const localBadges: Record<string, string | undefined> | undefined =
    zone === "local"
      ? {
          "local-tree":
            localChangedCount !== null && localChangedCount > 0
              ? String(localChangedCount)
              : hasActiveBridge
                ? "接单"
                : undefined,
          "local-audit": localAuditAttention > 0 ? String(localAuditAttention) : undefined,
        }
      : undefined;

  const workspacePrefs = useWorkspacePreferences();
  const customStationLabel =
    workspacePrefs.projectName && workspacePrefs.projectName !== "RepoCare"
      ? workspacePrefs.projectName
      : null;
  const identityLabel =
    workbench?.github?.login ||
    workbench?.gitee?.login ||
    customStationLabel ||
    "Maintainer";
  const identitySub = workbench?.github && workbench?.gitee
    ? "GitHub + Gitee 双栖已连"
    : workbench?.github
      ? "GitHub 账户"
      : workbench?.gitee
        ? "Gitee 码云账户"
        : customStationLabel
          ? "自定义工作站"
          : "本地会话";

  return (
    <>
      <SidebarNavGroups
        zone={zone}
        view={view}
        onNavigate={onNavigate}
        queryPanel={panel}
        queryMode={mode}
        draftCount={activeDraftCount}
        localBadges={localBadges}
        animating={animating}
      />
      <div className="sidebar-bottom">
        <GlobalNavLinks view={view} section={section} onNavigate={onNavigate} />
        <div className="profile" title="维护工作区">
          <span className="profile-avatar">
            {identityLabel.slice(0, 1).toUpperCase()}
          </span>
          <div>
            {identityLabel}
            <small>{identitySub}</small>
          </div>
          <span className="profile-status" title="会话状态" />
        </div>
      </div>
    </>
  );
}

function BreadcrumbCurrent({ view, fallback }: { view: ViewId; fallback: string }) {
  const searchParams = useSearchParams();
  const panel = searchParams.get("panel");
  const mode = searchParams.get("mode");
  const section = searchParams.get("section");
  const zone = searchParams.get("zone");
  if (view === "studio") {
    const mod = getStudioModuleSpec(resolveStudioModule(panel, mode));
    return <span>{mod.label}</span>;
  }
  if (view === "audit" && zone === "local") {
    return <span>本地合规体检</span>;
  }
  if (view === "settings" && section === "mcp") {
    return <span>MCP 协议接入</span>;
  }
  if (view === "settings" && section === "cli") {
    return <span>CLI 终端联动</span>;
  }
  if (view === "settings" && section === "gitee") {
    return <span>Gitee 码云接入</span>;
  }
  return <span>{fallback}</span>;
}

/** 全局双域工作区壳层，协调叠卡、主画板与快捷跳转面板的分区切换。 */
export function Workspace({ view }: { view: ViewId }) {
  const { data: workbench, refresh: refreshWorkbench } = useWorkbench();
  const { appearance, updateAppearance } = useAppearance();
  const [isDesktopShell, setIsDesktopShell] = useState(() => persistedDesktopShell);
  const [zoneParam, setZoneParam] = useState<string | null>(null);
  const [preferredZone, setPreferredZone] = useState<WorkspaceZone>(() => persistedPreferredZone);
  const [instantSwitch, setInstantSwitch] = useState(false);
  const [zoneTransitioning, setZoneTransitioning] = useState(false);
  const [hudVisible, setHudVisible] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(() => persistedRailCollapsed);
  const [transitionDirection, setTransitionDirection] = useState<ZoneTransitionDirection | null>(null);
  const [linkingRemote, setLinkingRemote] = useState(false);
  const transitionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hudTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const railCollapseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleRailCollapsedChange = useCallback((next: boolean) => {
    if (railCollapseTimer.current) {
      clearTimeout(railCollapseTimer.current);
      railCollapseTimer.current = null;
    }
    pendingRailCollapseAt = null;
    persistedRailCollapsed = next;
    setRailCollapsed(next);
  }, []);

  useEffect(() => {
    if (pendingRailCollapseAt !== null) {
      const remaining = Math.max(40, pendingRailCollapseAt - Date.now());
      railCollapseTimer.current = setTimeout(() => {
        railCollapseTimer.current = null;
        pendingRailCollapseAt = null;
        persistedRailCollapsed = true;
        setRailCollapsed(true);
      }, remaining);
    }
  }, []);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(ZONE_STORAGE_KEY);
      if (saved === "local" || saved === "remote") {
        persistedPreferredZone = saved;
        setPreferredZone(saved);
      } else if (window.repocareDesktop?.isDesktop) {
        persistedPreferredZone = "local";
        setPreferredZone("local");
      }
    } catch {
      /* 忽略存储受限场景 */
    }
  }, []);

  const effectiveZoneParam =
    view === "audit" || view === "settings" || view === "chat" || view === "studio"
      ? zoneParam
      : null;
  const activeZone = resolveViewZone(view, effectiveZoneParam, preferredZone);
  const [desktopHealthy, setDesktopHealthy] = useState(true);
  const [searchIndex, setSearchIndex] = useState(0);

  useEffect(() => {
    if (!isDesktopShell || typeof window === "undefined") return;
    let disposed = false;
    const applyStatus = (status: { workers?: { web?: boolean; audit?: boolean; agent?: boolean } }) => {
      if (disposed || !status?.workers) return;
      setDesktopHealthy(Boolean(status.workers.web && status.workers.audit && status.workers.agent));
    };
    void window.repocareDesktop?.getStatus().then(applyStatus).catch(() => {});
    const off = window.repocareDesktop?.onRuntimeChange?.(applyStatus);
    return () => {
      disposed = true;
      off?.();
    };
  }, [isDesktopShell]);

  useEffect(() => {
    persistedPreferredZone = activeZone;
    try {
      window.localStorage.setItem(ZONE_STORAGE_KEY, activeZone);
    } catch {
      /* 忽略存储受限场景 */
    }
  }, [activeZone]);

  const savedProject = workbench?.project;
  const localProject = workbench?.localProject || null;
  const remoteProject =
    workbench?.remoteProject ??
    (savedProject && !savedProject.repoUrl.includes("/local-workspace/") ? savedProject : null);

  const zoneProject = activeZone === "local"
    ? localProject || (savedProject?.sourceKind === "local" ? savedProject : null)
    : remoteProject;
  const workspaceName = zoneProject?.fullName || (activeZone === "local" ? "连接本机 Git 目录" : "尚未连接远端项目");

  const [isMobile, setIsMobile] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const [modal, setModal] = useState<Modal>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [toast, setToast] = useState("");
  const activity = useProjectActivity(remoteProject?.repoUrl || savedProject?.repoUrl, remoteProject?.branch || savedProject?.branch || "");
  const dialogRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const router = useRouter();

  const triggerStageTransition = useCallback((nextZone: WorkspaceZone, viaKeyboard = false, startedAt = Date.now()) => {
    setInstantSwitch(viaKeyboard);
    if (transitionTimer.current) clearTimeout(transitionTimer.current);
    if (hudTimer.current) clearTimeout(hudTimer.current);
    if (viaKeyboard) {
      pendingTransition = null;
      transitionTimer.current = null;
      hudTimer.current = null;
      setHudVisible(false);
      setZoneTransitioning(false);
      setTransitionDirection(null);
      return;
    }
    pendingTransition = { zone: nextZone, startedAt };
    const elapsed = Date.now() - startedAt;
    const stageRemaining = STAGE_DURATION_MS - elapsed;
    setZoneTransitioning(stageRemaining > 0);
    setTransitionDirection(stageRemaining > 0 ? resolveZoneTransitionDirection(nextZone) : null);
    if (stageRemaining > 0) {
      transitionTimer.current = setTimeout(() => {
        setZoneTransitioning(false);
        setTransitionDirection(null);
        transitionTimer.current = null;
      }, stageRemaining);
    }
    setHudVisible(true);
    hudTimer.current = setTimeout(() => {
      setHudVisible(false);
      hudTimer.current = null;
      pendingTransition = null;
    }, HUD_DURATION_MS - elapsed);
  }, []);

  useEffect(() => {
    if (pendingTransition?.zone === activeZone && !hudTimer.current &&
        Date.now() - pendingTransition.startedAt < HUD_DURATION_MS) {
      triggerStageTransition(activeZone, false, pendingTransition.startedAt);
    }
  }, [activeZone, triggerStageTransition]);

  useEffect(() => {
    function onDesktopZoneNavigate(event: Event) {
      const targetPath = (event as CustomEvent<{ targetPath?: string }>).detail?.targetPath;
      if (typeof targetPath !== "string" || !targetPath.startsWith("/")) return;
      const target = new URL(window.location.origin + targetPath);
      const targetView = navigation.find((item) => item.href === target.pathname.replace(/\/$/, ""));
      if (!targetView) return;
      const targetZone = resolveViewZone(targetView.id, target.searchParams.get("zone"), activeZone);
      if (targetZone !== activeZone) triggerStageTransition(targetZone, false);
    }
    window.addEventListener("repocare:desktop-zone-navigate", onDesktopZoneNavigate);
    return () => window.removeEventListener("repocare:desktop-zone-navigate", onDesktopZoneNavigate);
  }, [activeZone, triggerStageTransition]);

  const handleSelectZone = useCallback(
    (nextZone: WorkspaceZone, viaKeyboard = false) => {
      if (nextZone === activeZone && view !== "settings") return;
      setPreferredZone(nextZone);
      triggerStageTransition(nextZone, viaKeyboard);
      if (!viaKeyboard) {
        if (railCollapseTimer.current) clearTimeout(railCollapseTimer.current);
        persistedRailCollapsed = false;
        setRailCollapsed(false);
        pendingRailCollapseAt = Date.now() + RAIL_AUTO_COLLAPSE_MS;
        railCollapseTimer.current = setTimeout(() => {
          railCollapseTimer.current = null;
          pendingRailCollapseAt = null;
          persistedRailCollapsed = true;
          setRailCollapsed(true);
        }, RAIL_AUTO_COLLAPSE_MS);
      }
      setMobileOpen(false);
      if (nextZone === "local") {
        const targetHref = view === "audit" ? "/audit?zone=local" : "/local";
        router.push(targetHref);
      } else {
        const targetHref = view === "audit" ? "/audit?zone=remote" : "/overview";
        router.push(targetHref);
      }
    },
    [activeZone, router, triggerStageTransition, view],
  );

  function notify(message: string) {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = setTimeout(() => setToast(""), 4200);
  }

  const handleBridgeAction = useCallback(
    async (action: "open-bridge" | "auto-link" | "open-connect") => {
      setMobileOpen(false);
      if (action === "open-connect") {
        setModal("project");
        return;
      }
      if (action === "open-bridge") {
        if (workbench?.activeBridge?.status === "active") {
          setPreferredZone("local");
          triggerStageTransition("local");
          router.push("/local");
          return;
        }
        if (activeZone === "local") {
          setPreferredZone("remote");
          triggerStageTransition("remote");
          router.push("/improvements");
        } else {
          setPreferredZone("local");
          triggerStageTransition("local");
          router.push("/local");
        }
        return;
      }
      if (action === "auto-link" && localProject?.detectedRemoteUrl && !linkingRemote) {
        setLinkingRemote(true);
        try {
          await api("/api/workbench/bridge", {
            action: "link-remote",
            repoUrl: localProject.detectedRemoteUrl,
            branch: localProject.branch,
          });
          changed();
          await refreshWorkbench();
          notify(`已打通跨区桥梁：远端分区已绑定 ${localProject.fullName}`);
        } catch (err) {
          notify(err instanceof Error ? err.message : "自动关联远端仓库失败");
        } finally {
          setLinkingRemote(false);
        }
      }
    },
    [activeZone, linkingRemote, localProject, refreshWorkbench, router, triggerStageTransition, workbench?.activeBridge?.status],
  );

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 760px)");
    const resize = () => {
      setIsMobile(mq.matches);
      if (!mq.matches) setMobileOpen(false);
    };
    resize();
    mq.addEventListener("change", resize);
    return () => {
      mq.removeEventListener("change", resize);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !window.repocareDesktop?.isDesktop) return;
    persistedDesktopShell = true;
    setIsDesktopShell(true);
    document.documentElement.dataset.desktop = "true";
    void window.repocareDesktop
      .getStatus()
      .then((info) => {
        document.documentElement.dataset.platform = info.platform;
      })
      .catch(() => null);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !window.repocareDesktop?.setTheme) return;
    void window.repocareDesktop.setTheme(appearance.theme).catch(() => null);
  }, [appearance.theme]);

  useEffect(() => {
    if (!mobileOpen || !isMobile) return;
    const previous = document.activeElement as HTMLElement;
    const timer = setTimeout(
      () => sidebarRef.current?.querySelector<HTMLElement>("a, button")?.focus(),
      30,
    );
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || modal) return;
      const nodes = sidebarRef.current?.querySelectorAll<HTMLElement>("a[href],button");
      if (!nodes?.length) return;
      if (event.shiftKey && document.activeElement === nodes[0]) {
        event.preventDefault();
        nodes[nodes.length - 1].focus();
      } else if (!event.shiftKey && document.activeElement === nodes[nodes.length - 1]) {
        event.preventDefault();
        nodes[0].focus();
      }
    };
    document.addEventListener("keydown", trap);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("keydown", trap);
      previous?.focus();
    };
  }, [mobileOpen, isMobile, modal]);

  const overlayOpen = Boolean(modal) || (mobileOpen && isMobile);
  useEffect(() => {
    if (!overlayOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [overlayOpen]);

  const current = navigation.find((item) => item.id === view)!;

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      if (transitionTimer.current) clearTimeout(transitionTimer.current);
      if (hudTimer.current) clearTimeout(hudTimer.current);
      if (railCollapseTimer.current) clearTimeout(railCollapseTimer.current);
      hudTimer.current = null;
      railCollapseTimer.current = null;
    },
    [],
  );

  useEffect(() => {
    function keys(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setMobileOpen(false);
        setQuery("");
        setModal((value) => (value === "search" ? null : "search"));
      }
      if (event.key === "Escape") {
        setModal(null);
        setMobileOpen(false);
      }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, []);

  useEffect(() => {
    if (!modal) return;
    const previous = document.activeElement as HTMLElement;
    const timer = setTimeout(
      () =>
        (
          dialogRef.current?.querySelector<HTMLElement>("input") ||
          dialogRef.current?.querySelector<HTMLElement>("button, a")
        )?.focus(),
      30,
    );
    function trap(event: KeyboardEvent) {
      if (event.key !== "Tab") return;
      const elements = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea, [tabindex="0"]',
      );
      if (!elements?.length) return;
      const first = elements[0];
      const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", trap);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("keydown", trap);
      previous?.focus();
    };
  }, [modal]);

  const term = query.trim().toLowerCase();
  const flipActionLabel = "轮转切换本地 / 远端工作空间 (Alt + Z)";
  const showFlipAction = `${flipActionLabel.toLowerCase()} 翻转切换本地远端 zone flip`.includes(term);
  const matches = (item: QuickJumpEntry) =>
    `${item.label} ${item.english} ${item.keywords || ""}`.toLowerCase().includes(term);
  const matchingTools = term ? studioShortcuts.filter(matches) : [];
  const searchItems = quickJumpEntries.flatMap<QuickJumpEntry>((item) => {
    const tools = matchingTools.filter((tool) => tool.parentKey === item.key);
    if (tools.length) return tools;
    return matches(item) ? [item] : [];
  });
  const searchActions = [
    ...(showFlipAction
      ? [
          {
            key: "__flip_zone__",
            run: () => {
              setModal(null);
              handleSelectZone(flipWorkspaceZone(activeZone), false);
            },
          },
        ]
      : []),
    ...searchItems.map((item) => ({
      key: item.key,
      run: () => {
        setModal(null);
        router.push(item.href);
      },
    })),
  ];
  const clampedSearchIndex = searchActions.length
    ? Math.min(searchIndex, searchActions.length - 1)
    : 0;
  const closeMobile = () => setMobileOpen(false);
  const openProjectModal = () => {
    closeMobile();
    setModal("project");
  };
  const openSearch = () => {
    closeMobile();
    setQuery("");
    setSearchIndex(0);
    setModal("search");
  };

  return (
    <ProjectActivityContext.Provider value={activity}>
      <div
        className="app-shell"
        data-active-zone={activeZone}
        data-rail-collapsed={railCollapsed ? "true" : "false"}
      >
        <a className="skip-link" href="#main-content">
          跳到主要内容
        </a>
        {mobileOpen && (
          <button className="sidebar-scrim" aria-label="关闭导航" onClick={closeMobile} />
        )}

        <SpatialRail
          zone={activeZone}
          view={view}
          inert={Boolean(modal)}
          isDesktopShell={isDesktopShell}
          instant={instantSwitch}
          transitionDirection={transitionDirection}
          localProject={localProject}
          remoteProject={remoteProject}
          activeBridge={workbench?.activeBridge}
          linking={linkingRemote}
          collapsed={railCollapsed}
          onCollapsedChange={handleRailCollapsedChange}
          onSelectZone={handleSelectZone}
          onOpenProjectModal={openProjectModal}
          onBridgeAction={handleBridgeAction}
          onOpenSearch={openSearch}
        />
        <aside
          id="workspace-sidebar"
          ref={sidebarRef}
          inert={Boolean(modal) || (isMobile && !mobileOpen) || (!isMobile && appearance.sidebarCollapsed)}
          className={`sidebar ${mobileOpen ? "is-open" : ""}`}
          aria-label="主导航"
        >
          {isMobile && (
            <>
              <div className="sidebar-top-head">
                <Link href={isDesktopShell ? "/chat" : "/"} className="brand" aria-label="返回 RepoCare 首页">
                  <BrandMark size={28} />
                  <span>
                    RepoCare<span className="brand-dot">.</span>
                  </span>
                </Link>
              </div>
              <ZoneSwitcher
                variant="drawer"
                disableShortcuts={true}
                zone={activeZone}
                instant={instantSwitch}
                transitionDirection={transitionDirection}
                onSelectZone={handleSelectZone}
                onOpenProjectModal={openProjectModal}
                localProject={localProject}
                remoteProject={remoteProject}
                activeBridge={workbench?.activeBridge}
                onBridgeAction={handleBridgeAction}
                linking={linkingRemote}
              />
            </>
          )}

          <button
            type="button"
            className="rc-sub-repo-card"
            onClick={openProjectModal}
            title={`切换仓库：${workspaceName}`}
          >
            <span className="rc-sub-repo-label">
              {activeZone === "local" ? "当前本机 Git 目录" : "当前远端开源仓库"}
              <ChevronDown size={14} aria-hidden="true" />
            </span>
            <strong className="rc-sub-repo-name" style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>
              {workspaceName}
            </strong>
            {zoneProject?.branch && (
              <span className="rc-sub-repo-branch">
                <GitBranch size={12} aria-label="分支" />
                {zoneProject.branch}
              </span>
            )}
          </button>

          <Link
            href={view === "chat" ? "/chat?new=1" : "/chat"}
            onClick={closeMobile}
            className={`desk-new-chat-btn ${view === "chat" ? "is-active" : ""}`}
            aria-label="智能体对话"
            title="开启智能体对话与灵感工作台"
          >
            <span className="desk-new-chat-plus" aria-hidden="true">
              <Plus size={14} strokeWidth={2.4} />
            </span>
            <span>{view === "chat" ? "新建对话" : "智能体对话"}</span>
          </Link>

          <Suspense
            fallback={
              <>
                <SidebarNavGroups
                  zone={activeZone}
                  view={view}
                  onNavigate={closeMobile}
                  queryPanel={null}
                  queryMode={null}
                  animating={zoneTransitioning}
                />
                <div className="sidebar-bottom">
                  <GlobalNavLinks view={view} onNavigate={closeMobile} />
                  <div className="profile" title="维护工作区">
                    <span className="profile-avatar">M</span>
                    <div>
                      Maintainer
                      <small>本地会话</small>
                    </div>
                    <span className="profile-status" title="会话状态" />
                  </div>
                </div>
              </>
            }
          >
            <DynamicSidebarRegion
              zone={activeZone}
              onSyncZoneParam={setZoneParam}
              view={view}
              workbench={workbench}
              onNavigate={closeMobile}
              animating={zoneTransitioning}
            />
          </Suspense>

          {isDesktopShell && (
            <div className="desk-runtime-pill" aria-label="桌面端本地守护状态">
              <span title={desktopHealthy ? "Web 服务与后台守护 Worker 均在线" : "部分后台守护进程正在恢复"}>
                <i
                  className="desk-runtime-dot"
                  style={desktopHealthy ? undefined : { background: "#d97706" }}
                  aria-hidden="true"
                />
                {desktopHealthy ? "Desktop 守护中" : "Desktop 恢复中"}
              </span>
              <button
                type="button"
                className="desk-runtime-import"
                onClick={async () => {
                  const res = await window.repocareDesktop?.pickAndImportLocalRepo();
                  if (!res || res.canceled) return;
                  if (res.error) {
                    notify(res.error);
                    return;
                  }
                  changed();
                  await refreshWorkbench();
                  notify(`已导入本地仓库 ${res.repoName || ""}`);
                  router.push("/local");
                }}
              >
                导入目录
              </button>
            </div>
          )}
        </aside>

        <div
          className="main-shell"
          inert={Boolean(modal)}
          data-zone={activeZone}
          data-zone-direction={transitionDirection || undefined}
        >
          <header className="topbar">
            <div className="breadcrumb">
              <DesktopNavigationButtons />
              <button
                type="button"
                className="icon-button sidebar-toggle"
                aria-label={appearance.sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
                title={appearance.sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
                aria-expanded={!appearance.sidebarCollapsed}
                aria-controls="workspace-sidebar"
                onClick={() =>
                  updateAppearance({ sidebarCollapsed: !appearance.sidebarCollapsed })
                }
              >
                {appearance.sidebarCollapsed ? (
                  <PanelLeftOpen size={18} />
                ) : (
                  <PanelLeftClose size={18} />
                )}
              </button>
              <button
                type="button"
                className="icon-button mobile-menu"
                aria-label="打开导航"
                aria-controls="workspace-sidebar"
                aria-expanded={mobileOpen}
                onClick={() => setMobileOpen(true)}
              >
                <Menu size={19} />
              </button>
              <button
                type="button"
                className={`rc-topbar-zone-badge rc-topbar-zone-flip is-${activeZone}`}
                onClick={() => handleSelectZone(flipWorkspaceZone(activeZone), false)}
                aria-label={`当前位于${WORKSPACE_ZONE_META[activeZone].label}，点击轮转切换至${WORKSPACE_ZONE_META[flipWorkspaceZone(activeZone)].label} (Alt + Z)`}
                title={`点按轮转切换至「${WORKSPACE_ZONE_META[flipWorkspaceZone(activeZone)].label}」 (Alt + Z)`}
              >
                {activeZone === "local" ? <FolderGit2 size={12} /> : <Globe2 size={12} />}
                <span>{WORKSPACE_ZONE_META[activeZone].label}</span>
                <RefreshCw size={10} className="rc-topbar-flip-icon" aria-hidden="true" />
              </button>
              <ChevronRight size={13} />
              <span className="breadcrumb-project">
                <GitFork size={15} />
                <span>{workspaceName}</span>
              </span>
              <ChevronRight size={13} />
              <Suspense fallback={<span>{current.label}</span>}>
                <BreadcrumbCurrent view={view} fallback={current.label} />
              </Suspense>
            </div>

            <div className="topbar-actions">
              <button
                type="button"
                className="search-button"
                aria-label="快速跳转"
                onClick={openSearch}
              >
                <Search size={16} />
                <span>快速跳转</span>
                <kbd>Ctrl K</kbd>
              </button>
              <ThemePicker
                theme={appearance.theme}
                onChange={(theme) => updateAppearance({ theme })}
              />
              <div className="topbar-divider" />
              <button
                type="button"
                className="icon-button notification-button"
                aria-label={
                  activity.unread ? `查看通知，${activity.unread} 条未读` : "查看通知"
                }
                onClick={() => {
                  setModal("notifications");
                  activity.markRead();
                }}
              >
                <Bell size={18} />
                {activity.unread > 0 && <span />}
              </button>
            </div>
          </header>
          <SpatialTransitionHud visible={hudVisible} zone={activeZone} projectLabel={workspaceName} />

          <main
            id="main-content"
            className={`main-content view-${view}`}
            data-zone-transitioning={zoneTransitioning ? "true" : undefined}
            data-zone-direction={transitionDirection || undefined}
            tabIndex={-1}
          >
            {view === "chat" && (
              <Suspense
                fallback={
                  <div className="overview-empty">
                    <span className="aw-spin" aria-hidden="true" />
                    正在加载对话工作台…
                  </div>
                }
              >
                <ClaudeDeskView
                  onNotify={notify}
                  onOpenProjectModal={() => setModal("project")}
                />
              </Suspense>
            )}
            {view === "local" && (
              <Suspense
                fallback={
                  <div className="overview-empty">
                    <span className="aw-spin" aria-hidden="true" />
                    正在扫描本机 Git 工作树…
                  </div>
                }
              >
                <LocalWorkspaceView
                  onNotify={notify}
                  onOpenProjectModal={() => setModal("project")}
                />
              </Suspense>
            )}
            {view === "overview" && <OverviewView />}
            {view === "studio" && (
              <Suspense
                fallback={
                  <div className="overview-empty">
                    <span className="aw-spin" aria-hidden="true" />
                    正在加载工作台…
                  </div>
                }
              >
                <StudioView onNotify={notify} />
              </Suspense>
            )}
            {view === "audit" && <AuditView onNotify={notify} />}
            {view === "issues" && <GitItems kind="issues" />}
            {view === "pull-requests" && <GitItems kind="pulls" />}
            {view === "improvements" && <DraftWorkspace />}
            {view === "settings" && (
              <Suspense
                fallback={
                  <div className="overview-empty">
                    <span className="aw-spin" aria-hidden="true" />
                    正在加载设置…
                  </div>
                }
              >
                <SettingsView onNotify={notify} />
              </Suspense>
            )}
            {view !== "chat" && (
              <footer className="workspace-footer">
                <span>RepoCare · 开源维护与代码审查工作台</span>
                <span>固定提交快照 · 双版同测试对照 · 人工确认交付</span>
              </footer>
            )}
          </main>
        </div>

        {view !== "chat" && (
          <Suspense fallback={null}>
            <CodeAssistantWidget onNotify={notify} />
          </Suspense>
        )}

        {toast && (
          <div className="toast" role="status">
            <Check size={17} />
            <span>{toast}</span>
            <button type="button" aria-label="关闭提示" onClick={() => setToast("")}>
              <X size={15} />
            </button>
          </div>
        )}

        {modal && (
          <div
            className="modal-backdrop"
            onClick={(event) => {
              if (event.target === event.currentTarget) setModal(null);
            }}
          >
            <div
              className={`modal ${modal === "search" ? "search-modal" : modal === "project" ? "project-modal" : ""}`}
              role="dialog"
              aria-modal="true"
              aria-labelledby="modal-title"
              ref={dialogRef}
            >
              <div className="modal-header">
                <div>
                  <span className="eyebrow">
                    {modal === "search" ? "快捷导航" : modal === "project" ? "仓库连接" : "动态通知"}
                  </span>
                  <h2 id="modal-title">
                    {modal === "search"
                      ? "快速跳转页面或动作"
                      : modal === "project"
                        ? "连接本地目录或远端仓库"
                        : "工作区动态"}
                  </h2>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="关闭弹窗"
                  onClick={() => setModal(null)}
                >
                  <X size={20} />
                </button>
              </div>

              {modal === "search" && (
                <>
                  <div className="command-input">
                    <Search size={19} />
                    <input
                      aria-label="搜索页面"
                      autoFocus
                      placeholder="搜索页面，如工作树与安检、Gitee 接入、验证案例、Issue 分诊…"
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setSearchIndex(0);
                      }}
                      onKeyDown={(e) => {
                        if (!searchActions.length) return;
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setSearchIndex((prev) => (prev + 1) % searchActions.length);
                        } else if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setSearchIndex((prev) => (prev - 1 + searchActions.length) % searchActions.length);
                        } else if (e.key === "Enter") {
                          e.preventDefault();
                          searchActions[clampedSearchIndex]?.run();
                        }
                      }}
                    />
                  </div>
                  <div className="command-results" role="listbox" aria-label="快捷导航结果">
                    {showFlipAction && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={clampedSearchIndex === 0}
                        className={clampedSearchIndex === 0 ? "is-active" : undefined}
                        onMouseEnter={() => setSearchIndex(0)}
                        onClick={() => {
                          setModal(null);
                          handleSelectZone(flipWorkspaceZone(activeZone), false);
                        }}
                      >
                        <RefreshCw size={18} aria-hidden="true" />
                        <span>{flipActionLabel}</span>
                        <ArrowRight size={16} aria-hidden="true" />
                      </button>
                    )}
                    {searchItems.map((item, idx) => {
                      const optionIndex = (showFlipAction ? 1 : 0) + idx;
                      const activeOption = clampedSearchIndex === optionIndex;
                      return (
                        <button
                          type="button"
                          role="option"
                          aria-selected={activeOption}
                          className={activeOption ? "is-active" : undefined}
                          key={item.key}
                          onMouseEnter={() => setSearchIndex(optionIndex)}
                          onClick={() => {
                            setModal(null);
                            router.push(item.href);
                          }}
                        >
                          <item.icon size={18} />
                          <span>
                            {item.label}
                            <small>{item.english}</small>
                          </span>
                          <ArrowRight size={16} />
                        </button>
                      );
                    })}
                    {!showFlipAction && searchItems.length === 0 && (
                      <div className="empty-state">
                        没有找到匹配页面，试试「工作树与安检」「Gitee」「Issue 分诊」或「体检」。
                      </div>
                    )}
                  </div>
                  <div className="command-footer">
                    <Command size={13} /> Ctrl / ⌘ + K 打开 · Alt + 1/2 切换本地/远端 <span>Esc 关闭</span>
                  </div>
                </>
              )}

              {modal === "project" &&
                (workbench ? (
                  <RepositoryChooser
                    github={workbench.github}
                    gitee={workbench.gitee}
                    defaultMode={activeZone}
                    currentProject={remoteProject?.fullName}
                    currentLocalPath={localProject?.rootPath}
                    onConnected={() => {
                      setModal(null);
                      void refreshWorkbench();
                    }}
                  />
                ) : (
                  <p role="status">正在读取账户信息…</p>
                ))}

              {modal === "notifications" && (
                <ActivityNotifications onOpen={() => setModal(null)} />
              )}
            </div>
          </div>
        )}
      </div>
    </ProjectActivityContext.Provider>
  );
}

function SettingsIcon() {
  const Icon = navigation.find((item) => item.id === "settings")!.icon;
  return <Icon size={18} strokeWidth={1.7} />;
}
