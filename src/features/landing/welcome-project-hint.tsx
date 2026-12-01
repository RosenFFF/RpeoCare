'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ArrowRight, FolderGit2, X } from 'lucide-react';

const dismissalKey = 'repocare.welcome-project-hint.dismissed';

function alreadyDismissed() {
  try { return sessionStorage.getItem(dismissalKey) === '1'; } catch { return false; }
}

export function WelcomeProjectHint({ onLogin, onDismiss }: { onLogin: () => void; onDismiss: () => void }) {
  const [action, setAction] = useState<'connect' | 'login' | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (dismissed || alreadyDismissed()) return;
    let controller: AbortController | undefined;
    async function refresh() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      try {
        const response = await fetch('/api/auth/session?view=welcome', { cache: 'no-store', signal: request.signal });
        const value = response.ok ? (await response.json()).projectAction : null;
        if (!request.signal.aborted) setAction(value === 'connect' || value === 'login' ? value : null);
      } catch {
        if (!request.signal.aborted) setAction(null);
      }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    return () => { controller?.abort(); window.removeEventListener('focus', refresh); };
  }, [dismissed]);

  function dismiss() {
    setDismissed(true);
    onDismiss();
    try { sessionStorage.setItem(dismissalKey, '1'); } catch { return; }
  }

  if (dismissed || !action) return <div className="entry-meta"><span>GitHub / 邮箱</span><small>公开仓库可直接开始体检</small></div>;

  return (
    <aside className="entry-project-hint" aria-label="项目连接提示">
      <FolderGit2 size={19} aria-hidden="true" />
      <div>
        <h2>先连接一个项目</h2>
        <p>
          {action === 'login'
            ? '此工作区需要先登录，再选择仓库。'
            : '粘贴 GitHub 或 Gitee 公开仓库地址即可连接，无需登录。'}
        </p>
        {action === 'login' ? (
          <button type="button" className="entry-project-action" onClick={onLogin}>去登录 <ArrowRight size={14} aria-hidden="true" /></button>
        ) : (
          <Link className="entry-project-action" href="/overview#connect-project" prefetch={false}>去连接项目 <ArrowRight size={14} aria-hidden="true" /></Link>
        )}
      </div>
      <button type="button" className="entry-project-dismiss" aria-label="本次不再提示连接项目" onClick={dismiss}><X size={16} aria-hidden="true" /></button>
    </aside>
  );
}
