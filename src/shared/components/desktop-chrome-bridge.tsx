'use client';

import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import '@/contracts/desktop';
import type { DesktopHistoryState } from '@/contracts/desktop';
import './desktop-chrome.css';

/**
 * 桌面端原生历史返回/前进按钮组：
 * - 工作台内（showLabel = false）：渲染紧凑的 [←] [→] 图标对，按真实导航栈自动启禁。
 * - 独立页面（showLabel = true，如 /docs、/evidence、/、/projects）：渲染醒目的「← 返回」胶囊，
 *   有历史记录时精确后退，无历史记录时兜底返回桌面工作台（默认 /chat），永不卡死。
 */
export function DesktopNavigationButtons({
  showLabel = false,
  fallbackHref = '/chat',
}: {
  showLabel?: boolean;
  fallbackHref?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [isDesktop, setIsDesktop] = useState(false);
  const [history, setHistory] = useState<DesktopHistoryState>({
    canGoBack: false,
    canGoForward: false,
  });

  useEffect(() => {
    const desk = window.repocareDesktop;
    if (!desk?.isDesktop) return;
    let active = true;
    queueMicrotask(() => {
      if (active) setIsDesktop(true);
    });
    void desk
      .getHistoryState?.()
      .then((state) => {
        if (active && state) setHistory(state);
      })
      .catch(() => null);
    const off = desk.onHistoryChange?.((state) => {
      if (active) setHistory(state);
    });
    return () => {
      active = false;
      off?.();
    };
  }, [pathname]);

  if (!isDesktop) return null;

  async function handleBack() {
    const desk = window.repocareDesktop;
    if (history.canGoBack) {
      if (desk?.goHistory) {
        const next = await desk.goHistory('back').catch(() => null);
        if (next) setHistory(next);
      } else {
        router.back();
      }
      return;
    }
    if (showLabel) {
      router.push(fallbackHref);
    }
  }

  async function handleForward() {
    if (!history.canGoForward) return;
    const desk = window.repocareDesktop;
    if (desk?.goHistory) {
      const next = await desk.goHistory('forward').catch(() => null);
      if (next) setHistory(next);
    } else {
      router.forward();
    }
  }

  const backDisabled = !showLabel && !history.canGoBack;

  return (
    <div
      className={`desk-nav-cluster${showLabel ? ' is-standalone' : ''}`}
      role="group"
      aria-label="桌面端页面历史导航"
    >
      <button
        type="button"
        className={`desk-nav-btn${showLabel ? ' has-label' : ''}`}
        disabled={backDisabled}
        onClick={() => void handleBack()}
        aria-label={history.canGoBack ? '返回上一页' : '返回工作台'}
        title={history.canGoBack ? '返回上一页 (Alt+←)' : '返回工作台'}
      >
        <ArrowLeft size={15} strokeWidth={2} aria-hidden="true" />
        {showLabel && <span>返回</span>}
      </button>
      {(!showLabel || history.canGoForward) && (
        <button
          type="button"
          className="desk-nav-btn"
          disabled={!history.canGoForward}
          onClick={() => void handleForward()}
          aria-label="前进"
          title="前进 (Alt+→)"
        >
          <ArrowRight size={15} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/**
 * 挂载于根布局的全局桌面壳层桥接器：
 * 1. 确保全站所有路由（含 /docs、/evidence、/、/projects、/account）同步写入 data-desktop 与平台标记
 * 2. 监听任意页面的亮/暗主题切换并实时同步 Electron 原生系统控制按钮颜色
 * 3. 全局响应托盘/CLI 深链跳转与 Alt+← / Alt+→ 历史快捷键
 * 4. 为无内置顶栏的独立子路由（如 /account）补齐顶部拖拽与返回栏
 */
export function DesktopChromeBridge() {
  const router = useRouter();
  const [isDesktop, setIsDesktop] = useState(false);

  useEffect(() => {
    const desk = window.repocareDesktop;
    if (!desk?.isDesktop) return;
    let active = true;
    const root = document.documentElement;
    root.dataset.desktop = 'true';
    queueMicrotask(() => {
      if (active) setIsDesktop(true);
    });

    const applyRuntimeStatus = (info?: { platform?: string; fullscreen?: boolean }) => {
      if (!active || !info) return;
      if (info.platform) root.dataset.platform = info.platform;
      root.dataset.fullscreen = info.fullscreen ? 'true' : 'false';
    };

    void desk
      .getStatus()
      .then((info) => {
        applyRuntimeStatus(info);
      })
      .catch(() => null);

    const offRuntime = desk.onRuntimeChange?.((info) => {
      applyRuntimeStatus(info);
    });

    const syncNativeTheme = () => {
      const current = root.dataset.theme === 'dark' ? 'dark' : 'light';
      void desk.setTheme?.(current).catch(() => null);
    };
    syncNativeTheme();

    const observer = new MutationObserver(syncNativeTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });

    const offNavigate = desk.onNavigate?.((targetPath) => {
      if (typeof targetPath === 'string' && targetPath.startsWith('/')) {
        window.dispatchEvent(
          new CustomEvent('repocare:desktop-zone-navigate', { detail: { targetPath } }),
        );
        router.push(targetPath);
      }
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        void desk.goHistory?.('back').catch(() => null);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        void desk.goHistory?.('forward').catch(() => null);
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      active = false;
      observer.disconnect();
      offNavigate?.();
      offRuntime?.();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [router]);

  if (!isDesktop) return null;

  // 全站常驻一条横贯窗口最上沿的透明原生拖拽热区带（Linux 原生标题栏或全屏态由 CSS 自动隐藏）
  return <div className="rc-desktop-top-drag" aria-hidden="true" />;
}
