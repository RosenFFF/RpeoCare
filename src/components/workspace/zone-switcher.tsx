"use client";

import { useEffect } from "react";
import { ArrowLeftRight, ArrowUpDown, ArrowUpRight, FolderGit2, Globe2, Link2 } from "lucide-react";
import type { Project } from "@/contracts/workbench";
import {
  WORKSPACE_ZONE_META,
  flipWorkspaceZone,
  normalizeRepositoryKey,
  resolveSpatialWheelOrder,
  type LocalWorkspaceState,
  type WorkspaceBridgeTask,
  type WorkspaceZone,
  type ZoneTransitionDirection,
} from "@/contracts/zones";
import "./zone-switcher.css";

export interface ZoneSwitcherProps {
  zone: WorkspaceZone;
  instant?: boolean;
  transitionDirection?: ZoneTransitionDirection | null;
  onSelectZone: (next: WorkspaceZone, viaKeyboard?: boolean) => void;
  onOpenProjectModal?: () => void;
  localProject?: LocalWorkspaceState | null;
  remoteProject?: Project | null;
  activeBridge?: WorkspaceBridgeTask | null;
  onBridgeAction?: (action: "open-bridge" | "auto-link" | "open-connect") => void;
  linking?: boolean;
  variant?: "rail" | "drawer";
  wheelMode?: "swap" | "fixed";
  disableShortcuts?: boolean;
}

function formatLocalSubtitle(localProject?: LocalWorkspaceState | null): string {
  const branch = localProject?.branch?.trim();
  if (branch && branch.length <= 14) {
    return `工作树 · ${branch}`;
  }
  return "本机 Git 工作树";
}

function formatRemoteSubtitle(remoteProject?: Project | null): string {
  if (!remoteProject || remoteProject.sourceKind === "sample") {
    return "GitHub · Gitee";
  }
  if (remoteProject.provider === "gitee" || remoteProject.repoUrl?.includes("gitee.com")) {
    return "Gitee 开源协同";
  }
  return "GitHub 开源协同";
}

export function ZoneSwitcher({
  zone,
  instant = false,
  transitionDirection,
  onSelectZone,
  onOpenProjectModal,
  localProject,
  remoteProject,
  activeBridge,
  onBridgeAction,
  linking = false,
  variant = "rail",
  wheelMode = "swap",
  disableShortcuts = false,
}: ZoneSwitcherProps) {
  const nextZone = flipWorkspaceZone(zone);
  const nextLabel = WORKSPACE_ZONE_META[nextZone].label;
  const { top: topZone, bottom: bottomZone } = resolveSpatialWheelOrder(zone, wheelMode);

  useEffect(() => {
    if (disableShortcuts) return;

    function handleShortcut(event: KeyboardEvent) {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.matches("input, textarea, select") || target.isContentEditable)) {
        return;
      }
      if (event.key === "1") {
        event.preventDefault();
        onSelectZone("local", true);
      } else if (event.key === "2") {
        event.preventDefault();
        onSelectZone("remote", true);
      } else if (event.key.toLowerCase() === "z") {
        event.preventDefault();
        onSelectZone(nextZone, true);
      }
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [disableShortcuts, onSelectZone, nextZone]);

  const cardInfo = {
    local: {
      Icon: FolderGit2,
      subtitle: formatLocalSubtitle(localProject),
    },
    remote: {
      Icon: Globe2,
      subtitle: formatRemoteSubtitle(remoteProject),
    },
  };

  function renderCard(cardZone: WorkspaceZone, slot: "top" | "bottom") {
    const active = cardZone === zone;
    const { Icon, subtitle } = cardInfo[cardZone];
    const meta = WORKSPACE_ZONE_META[cardZone];
    const targetZoneLabel = active ? nextLabel : meta.label;
    const description = active
      ? `${meta.label}（当前激活），点击轮转切换至${nextLabel}`
      : `${meta.label}（待命 · ${meta.shortcut}），点击切换至${meta.label}`;

    return (
      <button
        type="button"
        key={cardZone}
        className={`rc-pole-card is-pole-${cardZone} is-slot-${slot} ${active ? "is-active" : "is-standby"}`}
        data-zone-card={cardZone}
        data-slot={slot}
        data-active={active ? "true" : "false"}
        onClick={(event) => onSelectZone(active ? nextZone : cardZone, event.detail === 0)}
        aria-pressed={active}
        aria-label={description}
        title={`${description} → ${targetZoneLabel}`}
      >
        <span className="rc-pole-head">
          <span className="rc-pole-icon-box" aria-hidden="true">
            <Icon size={17} strokeWidth={2} />
          </span>
          <span className="rc-pole-pill" aria-hidden="true">
            {active ? "当前" : "切换"}
          </span>
        </span>
        <span className="rc-pole-copy">
          <strong className="rc-pole-title">{meta.label}</strong>
          <small className="rc-pole-meta">{subtitle}</small>
        </span>
      </button>
    );
  }

  const detectedUrl = normalizeRepositoryKey(localProject?.detectedRemoteUrl);
  const remoteUrl = normalizeRepositoryKey(remoteProject?.repoUrl);
  const isPaired = Boolean(detectedUrl && remoteUrl && detectedUrl === remoteUrl);
  const canAutoLink = Boolean(detectedUrl && !isPaired);
  const hasActiveBridge = activeBridge?.status === "active";
  const bridgeProvider = hasActiveBridge ? activeBridge.provider : localProject?.detectedProvider;
  const providerBadge = (bridgeProvider ?? (detectedUrl?.includes("gitee.com") ? "gitee" : "github")) === "gitee"
    ? "Gitee"
    : "GitHub";
  const issueId = activeBridge?.externalIssueIdent || activeBridge?.issueNumber;

  return (
    <section
      className={`rc-zone-dock is-variant-${variant}`}
      aria-label="双域工作空间卡片切换器"
      data-zone={zone}
      data-wheel={wheelMode}
      data-instant={instant ? "true" : undefined}
      data-flipping={transitionDirection || undefined}
    >
      <div className="rc-wheel-stage" data-active-zone={zone}>
        {renderCard(topZone, "top")}
        <div className="rc-hub-wrap">
          <button
            type="button"
            className="rc-hub-dial"
            onClick={(event) => onSelectZone(nextZone, event.detail === 0)}
            aria-label={`上下轮转至${nextLabel} (${WORKSPACE_ZONE_META[zone].flipShortcut})`}
            title={`点击上下轮转至${nextLabel} (${WORKSPACE_ZONE_META[zone].flipShortcut})`}
          >
            <ArrowUpDown size={16} strokeWidth={2.3} className="rc-hub-dial-icon" aria-hidden="true" />
          </button>
        </div>
        {renderCard(bottomZone, "bottom")}
      </div>

      {hasActiveBridge ? (
        <button
          type="button"
          className="rc-bridge-pill is-task"
          onClick={() => onBridgeAction?.("open-bridge")}
          title={`${providerBadge}${issueId ? ` #${issueId}` : ""} · ${activeBridge.issueTitle || "跨区任务"}，点击查看本地工作树任务`}
        >
          <ArrowUpRight size={14} className="rc-bridge-arrow" aria-hidden="true" />
          <span className="rc-bridge-copy">
            <strong>{providerBadge}{issueId ? ` #${issueId}` : " 跨区任务"}</strong>
          </span>
        </button>
      ) : isPaired ? (
        <button
          type="button"
          className="rc-bridge-pill is-linked"
          onClick={() => onBridgeAction?.("open-bridge")}
          title={`${localProject?.branch || "工作树"} ⇄ ${providerBadge}，点击前往${nextLabel}`}
        >
          <span className="rc-bridge-dot is-green" aria-hidden="true" />
          <span className="rc-bridge-copy">
            <strong>已连通 {providerBadge}</strong>
          </span>
        </button>
      ) : canAutoLink ? (
        <button
          type="button"
          className="rc-bridge-pill is-autolink"
          disabled={linking}
          onClick={() => onBridgeAction?.("auto-link")}
          title={`检测到 ${providerBadge} 远端 ${localProject?.detectedRemoteUrl}，点击一键连通远端分区`}
        >
          <Link2 size={14} aria-hidden="true" />
          <span className="rc-bridge-copy">
            <strong>{linking ? "正在连通…" : `连通 ${providerBadge}`}</strong>
          </span>
        </button>
      ) : (
        <button
          type="button"
          className="rc-bridge-pill is-idle"
          onClick={() => (onBridgeAction ? onBridgeAction("open-connect") : onOpenProjectModal?.())}
          title="连接本地 Git 目录与 GitHub / Gitee 仓库以打通跨区证据桥"
        >
          <ArrowLeftRight size={13} aria-hidden="true" />
          <span className="rc-bridge-copy">
            <strong>跨区双向桥接</strong>
          </span>
        </button>
      )}
    </section>
  );
}
