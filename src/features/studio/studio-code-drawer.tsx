'use client';

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Maximize2,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react';
import "./studio-code-drawer.css";

export interface StudioCodeDrawerProps {
  /** 抽屉是否展开 */
  open: boolean;
  /** 切换展开/收起回调 */
  onOpenChange: (nextOpen: boolean) => void;
  /** 抽屉主标题（如：源码与补丁审阅 / 模块源码详情） */
  title: string;
  /** 当前聚焦文件路径 */
  selectedPath: string;
  /** 可选的文件列表，支持在抽屉头部直接快速切换文件 */
  files?: Array<{ path: string; language: string; size: number }>;
  onSelectFile?: (path: string) => void;
  /** 待处理风险或提示计数（显示在侧边唤起把手上） */
  badgeCount?: number;
  /** 把手副文案 */
  triggerHint?: string;
  /** 抽屉主体内容 */
  children: ReactNode;
}

export function StudioCodeDrawer({
  open,
  onOpenChange,
  title,
  selectedPath,
  files,
  onSelectFile,
  badgeCount = 0,
  triggerHint,
  children,
}: StudioCodeDrawerProps) {
  const [wide, setWide] = useState(false);
  const dialogId = useId();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const trigger = triggerRef.current;
    if (!open || !dialog) return;

    dialog.showModal();
    closeBtnRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      // 书签直达或原入口已移除时，返回把手或架构页当前视图。
      if (document.activeElement === document.body || dialog.contains(document.activeElement)) {
        const fallback = trigger?.getClientRects().length
          ? trigger
          : dialog.parentElement?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
        fallback?.focus({ preventScroll: true });
      }
    };
  }, [open]);

  const shortFile = selectedPath
    ? selectedPath.split('/').slice(-2).join('/')
    : triggerHint || '未选文件';

  return (
    <>
      {/* 右侧贴边常驻唤起把手 */}
      <button
        ref={triggerRef}
        type="button"
        className={`scdr-edge-trigger ${open ? 'is-hidden' : ''}`}
        tabIndex={open ? -1 : 0}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={dialogId}
        aria-label={`展开右侧${title}`}
        title={`展开右侧${title}（${shortFile}）`}
        onClick={() => onOpenChange(true)}
      >
        <PanelRightOpen size={16} aria-hidden="true" />
        <span className="scdr-edge-label">源码栏</span>
        {badgeCount > 0 && (
          <span className="scdr-edge-badge" title={`${badgeCount} 项待处理风险`}>
            {badgeCount}
          </span>
        )}
      </button>

      <dialog
        ref={dialogRef}
        id={dialogId}
        className={`scdr-dialog ${open ? 'is-open' : ''}`}
        aria-labelledby={titleId}
        inert={!open}
        onCancel={(event) => {
          event.preventDefault();
          onOpenChange(false);
        }}
        onKeyDown={(event) => {
          const isSearchShortcut = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k';
          if (isSearchShortcut) event.preventDefault();
          if (isSearchShortcut || event.key === 'Escape') {
            event.stopPropagation();
          }
        }}
      >
        <div
          className={`scdr-backdrop ${open ? 'is-open' : ''}`}
          aria-hidden="true"
          onClick={() => onOpenChange(false)}
        />
        <div className={`scdr-panel ${open ? 'is-open' : ''} ${wide ? 'is-wide' : ''}`}>
          <header className="scdr-header">
            <div className="scdr-header-left">
              <h2 id={titleId} className="scdr-title">{title}</h2>

              {files && files.length > 0 && onSelectFile ? (
                <select
                  className="scdr-file-select"
                  aria-label="源码文件"
                  title={selectedPath}
                  value={selectedPath}
                  onChange={(e) => onSelectFile(e.target.value)}
                >
                  {files.map((f) => (
                    <option key={f.path} value={f.path}>
                      {f.path}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>

            <div className="scdr-header-actions">
              <button
                type="button"
                className="scdr-btn scdr-width-toggle"
                aria-pressed={wide}
                onClick={() => setWide((v) => !v)}
                title={wide ? '恢复标准宽度' : '加宽源码栏'}
              >
                {wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                <span>加宽</span>
              </button>

              <button
                ref={closeBtnRef}
                type="button"
                className="scdr-btn"
                aria-label="收起源码侧边栏"
                onClick={() => onOpenChange(false)}
              >
                <PanelRightClose size={15} />
                <span>收起</span>
              </button>
            </div>
          </header>

          <div className="scdr-body">{children}</div>
        </div>
      </dialog>
    </>
  );
}
