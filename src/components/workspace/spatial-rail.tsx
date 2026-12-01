"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, MessageSquareText, Search, SlidersHorizontal } from "lucide-react";
import {
  formatSpatialHudMessage,
  WORKSPACE_ZONE_META,
  type LocalWorkspaceState,
  type WorkspaceBridgeTask,
  type WorkspaceZone,
  type ZoneTransitionDirection,
} from "@/contracts/zones";
import type { Project } from "@/contracts/workbench";
import type { ViewId } from "@/shared/lib/navigation";
import { BrandMark } from "../../shared/components/brand-mark";
import { ZoneSwitcher } from "./zone-switcher";
import "./spatial-rail.css";

export interface SpatialRailProps {
  zone: WorkspaceZone;
  view: ViewId;
  isDesktopShell?: boolean;
  instant?: boolean;
  transitionDirection?: ZoneTransitionDirection | null;
  localProject?: LocalWorkspaceState | null;
  remoteProject?: Project | null;
  activeBridge?: WorkspaceBridgeTask | null;
  linking?: boolean;
  collapsed?: boolean;
  inert?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  onSelectZone: (next: WorkspaceZone, viaKeyboard?: boolean) => void;
  onOpenProjectModal: () => void;
  onBridgeAction: (action: "open-bridge" | "auto-link" | "open-connect") => void;
  onOpenSearch: () => void;
}

export function SpatialRail(props: SpatialRailProps) {
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const collapsed = props.collapsed ?? internalCollapsed;
  const railRef = useRef<HTMLElement | null>(null);
  const expandedBodyRef = useRef<HTMLDivElement | null>(null);
  const peekTriggerRef = useRef<HTMLButtonElement | null>(null);
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const justSwitchedRef = useRef(false);

  const setCollapsed = useCallback(
    (next: boolean) => {
      const focusInsideExpanded =
        next &&
        typeof document !== "undefined" &&
        Boolean(expandedBodyRef.current?.contains(document.activeElement));
      setInternalCollapsed(next);
      props.onCollapsedChange?.(next);
      if (focusInsideExpanded) {
        requestAnimationFrame(() => {
          peekTriggerRef.current?.focus();
        });
      }
    },
    [props],
  );

  const clearTimers = useCallback(() => {
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current);
      if (lockTimerRef.current) clearTimeout(lockTimerRef.current);
    },
    [],
  );

  /** 点击切换空间：先完成双卡轮转动画，随后平滑自动收起左轨 */
  const handleRailZoneSelect = useCallback(
    (next: WorkspaceZone, viaKeyboard = false) => {
      props.onSelectZone(next, viaKeyboard);
      if (viaKeyboard) return;

      clearTimers();
      if (lockTimerRef.current) clearTimeout(lockTimerRef.current);
      justSwitchedRef.current = true;

      collapseTimerRef.current = setTimeout(() => {
        setCollapsed(true);
        collapseTimerRef.current = null;
        lockTimerRef.current = setTimeout(() => {
          justSwitchedRef.current = false;
          lockTimerRef.current = null;
        }, 40);
      }, 370);
    },
    [clearTimers, props, setCollapsed],
  );

  /** 鼠标移入收起态窄轨：立即丝滑展开大尺寸双卡面板 */
  const handleMouseEnter = useCallback(() => {
    clearTimers();
    if (justSwitchedRef.current) return;
    if (collapsed) {
      setCollapsed(false);
    }
  }, [clearTimers, collapsed, setCollapsed]);

  /** 鼠标移出展开态左轨：柔和延迟后自动平滑收起 */
  const handleMouseLeave = useCallback(() => {
    clearTimers();
    justSwitchedRef.current = false;
    if (!collapsed) {
      collapseTimerRef.current = setTimeout(() => {
        setCollapsed(true);
        collapseTimerRef.current = null;
      }, 260);
    }
  }, [clearTimers, collapsed, setCollapsed]);

  const shortZoneWord = props.zone === "local" ? "本地" : "远端";
  const fullZoneLabel = WORKSPACE_ZONE_META[props.zone].label;

  return (
    <nav
      ref={railRef}
      inert={props.inert}
      className={`rc-spatial-rail ${collapsed ? "is-collapsed" : "is-expanded"}`}
      aria-label="一级空间轮转母轨"
      data-zone={props.zone}
      data-collapsed={collapsed ? "true" : "false"}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onBlur={(event) => {
        const nextFocus = event.relatedTarget as Node | null;
        if (nextFocus && railRef.current?.contains(nextFocus)) return;
        if (!collapsed) {
          clearTimers();
          collapseTimerRef.current = setTimeout(() => {
            setCollapsed(true);
            collapseTimerRef.current = null;
          }, 220);
        }
      }}
    >
      <div className="rc-rail-top">
        <Link
          href={props.isDesktopShell ? "/chat" : "/"}
          className="rc-rail-brand"
          aria-label="返回 RepoCare 首页"
          title="RepoCare 首页"
        >
          <BrandMark size={26} />
          <span className="rc-rail-brand-text">
            RepoCare<span className="brand-dot">.</span>
          </span>
        </Link>
      </div>

      {/* 展开态：大尺寸、简洁有张力的上下双卡轮转面板 */}
      <div ref={expandedBodyRef} className="rc-rail-expanded-body" inert={collapsed}>
        <ZoneSwitcher
          variant="rail"
          disableShortcuts={props.inert}
          zone={props.zone}
          instant={props.instant}
          transitionDirection={props.transitionDirection}
          onSelectZone={handleRailZoneSelect}
          onOpenProjectModal={props.onOpenProjectModal}
          localProject={props.localProject}
          remoteProject={props.remoteProject}
          activeBridge={props.activeBridge}
          onBridgeAction={props.onBridgeAction}
          linking={props.linking}
        />
      </div>

      {/* 收起态：精巧竖向空间感应胶囊（鼠标移入或点按即展开） */}
      <div className="rc-rail-collapsed-pill" inert={!collapsed}>
        <button
          ref={peekTriggerRef}
          type="button"
          className="rc-rail-peek-trigger"
          onClick={() => {
            justSwitchedRef.current = false;
            setCollapsed(false);
            requestAnimationFrame(() => {
              expandedBodyRef.current
                ?.querySelector<HTMLElement>(".rc-pole-card.is-active, .rc-pole-card")
                ?.focus();
            });
          }}
          onFocus={() => {
            justSwitchedRef.current = false;
            setCollapsed(false);
            requestAnimationFrame(() => {
              expandedBodyRef.current
                ?.querySelector<HTMLElement>(".rc-pole-card.is-active, .rc-pole-card")
                ?.focus();
            });
          }}
          aria-label={`当前位于${fullZoneLabel}空间，悬停或点击展开切换面板`}
          title={`当前：${fullZoneLabel} · 鼠标移入或点击展开空间切换`}
        >
          <span className="rc-rail-peek-dot" aria-hidden="true" />
          <span className="rc-rail-peek-word">{shortZoneWord}</span>
          <ChevronRight size={14} strokeWidth={2.2} className="rc-rail-peek-arrow" aria-hidden="true" />
        </button>
      </div>

      <div className="rc-rail-bottom">
        <div className="rc-rail-tools">
          <Link
            href={props.view === "chat" ? "/chat?new=1" : "/chat"}
            className={`rc-rail-tool ${props.view === "chat" ? "is-active" : ""}`}
            aria-label="智能体对话"
            title="智能体对话 (/chat)"
          >
            <MessageSquareText size={17} strokeWidth={1.8} aria-hidden="true" />
          </Link>
          <button
            type="button"
            className="rc-rail-tool"
            onClick={props.onOpenSearch}
            aria-label="快速跳转搜索 (Ctrl+K)"
            title="快速跳转 (Ctrl + K)"
          >
            <Search size={17} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <Link
            href="/settings"
            className={`rc-rail-tool ${props.view === "settings" ? "is-active" : ""}`}
            aria-label="工作区设置"
            title="工作区设置"
          >
            <SlidersHorizontal size={17} strokeWidth={1.8} aria-hidden="true" />
          </Link>
        </div>
      </div>
    </nav>
  );
}

export interface SpatialTransitionHudProps {
  visible: boolean;
  zone: WorkspaceZone;
  projectLabel?: string | null;
}

export function SpatialTransitionHud({ visible, zone, projectLabel }: SpatialTransitionHudProps) {
  const message = formatSpatialHudMessage(zone, projectLabel);
  const title = formatSpatialHudMessage(zone);
  const subtitlePrefix = `${title} · `;
  const subtitle = message.startsWith(subtitlePrefix) ? message.slice(subtitlePrefix.length) : null;

  return (
    <div
      key={zone}
      className={`rc-spatial-hud is-${zone} ${visible ? "is-visible" : ""}`}
      role="status"
      aria-live="polite"
      aria-hidden={!visible}
    >
      <span className="rc-spatial-hud-dot" aria-hidden="true" />
      <strong>{title}</strong>
      {subtitle && <span className="rc-spatial-hud-sub">{subtitle}</span>}
    </div>
  );
}
