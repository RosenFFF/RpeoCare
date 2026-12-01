'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { BrandMark } from '../../shared/components/brand-mark';
import { DesktopNavigationButtons } from '../../shared/components/desktop-chrome-bridge';
import { BrandSculpture } from './brand-sculpture';
import { WelcomeProjectHint } from './welcome-project-hint';
import { ThemePicker } from '../../shared/components/theme-picker';
import { useAppearance } from '@/shared/lib/use-appearance';
import { AuthPanel, type EntryView } from '../auth/auth-panel';
import './landing-page.css';

/**
 * 从当前浏览器地址栏读取账号视图状态。
 */
function viewFromURL(): EntryView {
  const value = new URLSearchParams(window.location.search).get('auth');
  return value === 'login' || value === 'register' || value === 'reset' ? value : 'welcome';
}

/**
 * 公共首页：保持克制留白的单屏品牌雕塑与简洁引导，兼容登录/注册/找回密码切换。
 */
export function LandingPage({ initialView = 'welcome' }: { initialView?: EntryView }) {
  const { appearance, updateAppearance } = useAppearance();
  const [view, setView] = useState<EntryView>(initialView);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sync = () => setView(viewFromURL());
    if (initialView === 'welcome') sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, [initialView]);

  /**
   * 切换入口视图（欢迎页 / 登录 / 注册 / 重置密码）并同步焦点与 URL。
   */
  function changeView(next: EntryView) {
    if (next === view) return;
    setView(next);
    window.history.pushState(null, '', next === 'welcome' ? '/' : `/?auth=${next}`);
    requestAnimationFrame(() => {
      const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
      panel.current?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
      if (window.innerWidth <= 850) {
        panel.current?.scrollIntoView({
          behavior: reducedMotion ? 'instant' : 'smooth',
          block: 'start',
        });
      }
    });
  }

  return (
    <div className={`entry-page ${view !== 'welcome' ? 'entry-auth-open' : ''}`}>
      <a className="skip-link" href="#entry-content">
        跳到主要内容
      </a>

      <header className="entry-header">
        <div className="entry-header-left">
          <DesktopNavigationButtons showLabel fallbackHref="/chat" />
          <Link
            href="/"
            className="entry-brand"
            aria-label="RepoCare 首页"
            onClick={(event) => {
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                changeView('welcome');
              }
            }}
          >
            <BrandMark size={33} />
            <span>
              RepoCare<span className="entry-brand-dot">.</span>
            </span>
          </Link>
        </div>

        <nav aria-label="首页导航">
          <button type="button" onClick={() => changeView('welcome')}>
            品牌介绍
          </button>
          <Link href="/evidence">验证案例</Link>
          <Link href="/docs">产品文档</Link>
          <Link href="/workspace">进入工作台</Link>
        </nav>

        <div className="entry-header-actions">
          <ThemePicker
            theme={appearance.theme}
            onChange={(theme) => updateAppearance({ theme })}
          />
          <button
            type="button"
            className="entry-header-login"
            onClick={() => changeView('login')}
          >
            登录
          </button>
        </div>
      </header>

      <main id="entry-content" className="entry-main">
        <section id="entry-model" className="entry-visual" aria-label="RepoCare 品牌展示">
          <span className="entry-art-word" aria-hidden="true">
            Care.
          </span>
          <BrandSculpture />
        </section>

        <section
          ref={panel}
          className="entry-panel"
          aria-label={view === 'welcome' ? '开始使用 RepoCare' : '账号入口'}
        >
          <div className="entry-panel-content" key={view}>
            {view === 'welcome' ? (
              <div className="entry-welcome">
                <p className="entry-eyebrow">Web · Desktop · CLI</p>

                <h1 tabIndex={-1}>
                  让好的项目，
                  <br />
                  一直生长。
                </h1>

                <p className="entry-welcome-description">
                  在本地开发与远端开源协同两个独立空间之间切换。把 GitHub 或 Gitee 的 Issue 拉到本地修复，再将选定的改动和静态安检结果送回远端草稿箱，交由维护者审核。
                </p>

                <div className="entry-actions">
                  <Link className="entry-primary" href="/workspace">
                    开始使用
                  </Link>
                  <button
                    className="entry-login-inline"
                    type="button"
                    onClick={() => changeView('login')}
                  >
                    登录账户
                  </button>
                </div>

                <WelcomeProjectHint
                  onLogin={() => changeView('login')}
                  onDismiss={() => panel.current?.querySelector<HTMLElement>('.entry-primary')?.focus({ preventScroll: true })}
                />
              </div>
            ) : (
              <AuthPanel mode={view} onChange={changeView} />
            )}
          </div>
        </section>
      </main>

      <footer className="entry-footer">
        <span>
          RepoCare
          <span className="entry-footer-dot" />
          证据驱动的开源维护助手
        </span>
        <span>双向桥接 · 双版同测试核验 · 受控草稿交付</span>
      </footer>
    </div>
  );
}
