'use client';

import Image from 'next/image';
import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowUpRight, CircleAlert, Eye, EyeOff, GitFork, Globe2, KeyRound,
  Link2, LockKeyhole, PencilLine, RefreshCw, ShieldCheck, Unlink2,
} from 'lucide-react';
import type { GiteeAccountSummary } from '@/contracts/zones';
import { api, changed } from '@/features/workbench/client';
import './gitee-settings.css';

const endpoint = '/api/auth/gitee';
type AccountResponse = { gitee: GiteeAccountSummary | null };

function accountFrom(response: AccountResponse) {
  const account = response?.gitee;
  if (account === null || (account && typeof account.login === 'string' &&
    typeof account.name === 'string' && typeof account.canWrite === 'boolean')) {
    return account;
  }
  throw new Error('未能读取 Gitee 账户状态，请重试。');
}

function PlatformCard() {
  return (
    <div className="gitee-overview">
      <header className="gitee-overview-head">
        <h2>远端仓库接入</h2>
        <div className="gitee-platforms">
          <span><GitFork size={17} aria-hidden="true" />GitHub</span>
          <span className="gitee-connector" aria-hidden="true"><Link2 size={14} /></span>
          <span><i className="gitee-mark" aria-hidden="true">G</i>Gitee</span>
        </div>
      </header>
      <div className="gitee-modes">
        <div><Globe2 aria-hidden="true" /><div>
          <h3>公开地址直连</h3>
          <p>粘贴 GitHub 或 Gitee 公开仓库地址，即可免登录读取仓库。</p>
        </div></div>
        <div><KeyRound aria-hidden="true" /><div>
          <h3>账户授权接入</h3>
          <p>授权 GitHub 或绑定 Gitee 私人令牌，即可浏览仓库列表和获授权的私有仓库。有写入权限时，可在确认后发布评论或 Draft PR。</p>
        </div></div>
      </div>
    </div>
  );
}

function AccountAvatar({ account }: { account: GiteeAccountSummary }) {
  const [failed, setFailed] = useState(false);
  const initial = Array.from((account.name || account.login).trim())[0]?.toLocaleUpperCase();
  return (
    <span className="gitee-avatar" aria-hidden="true">
      {initial}
      {!failed && account.avatarUrl && /^https?:\/\//i.test(account.avatarUrl) && (
        <Image unoptimized src={account.avatarUrl} width={48} height={48} alt=""
          referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      )}
    </span>
  );
}

export function GiteeSettings({ onNotify }: { onNotify?: (message: string) => void }) {
  const id = useId();
  const [account, setAccount] = useState<GiteeAccountSummary | null>();
  const [attempt, setAttempt] = useState(0);
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const locked = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const section = useRef<HTMLElement>(null);
  const unbindButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    api<AccountResponse>(endpoint).then(accountFrom).then(value => {
      if (current) setAccount(value);
    }).catch((cause: unknown) => {
      if (current) setError(cause instanceof Error ? cause.message : '无法读取 Gitee 账户，请重试。');
    });
    return () => { current = false; };
  }, [attempt]);

  async function updateAccount(action: 'bind' | 'unbind') {
    if (locked.current || account === undefined || (action === 'unbind' && !confirmUnbind)) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const binding = action === 'bind';
      const response = binding
        ? await api<AccountResponse>(endpoint, { token: token.trim() })
        : await api<AccountResponse>(endpoint, {}, 'DELETE');
      const next = accountFrom(response);
      if (binding !== Boolean(next)) throw new Error('账户状态与本次操作不符，请刷新后重试。');
      if (section.current?.contains(document.activeElement)) heading.current?.focus();
      setAccount(next);
      setToken('');
      setShowToken(false);
      setConfirmUnbind(false);
      const message = next ? `已绑定 Gitee 账户 @${next.login}。` : '已解绑 Gitee 账户。';
      setNotice(message);
      changed();
      onNotify?.(message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败，请重试。');
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="gitee-settings" aria-label="多平台远端接入" ref={section}>
      <PlatformCard />
      <header className="gitee-account-head">
        <h3 ref={heading} tabIndex={-1}>Gitee 账户</h3>
        {account !== undefined && <span className={account ? 'gitee-state is-bound' : 'gitee-state'}>
          {account ? '已绑定' : '未绑定'}
        </span>}
      </header>

      {account === undefined && (error ? (
        <button className="gitee-button" type="button" onClick={() => { setError(''); setAttempt(n => n + 1); }}>
          <RefreshCw size={15} />重新读取
        </button>
      ) : <p className="gitee-note" role="status">正在读取账户状态…</p>)}

      {account && <>
        <div className="gitee-identity">
          <AccountAvatar key={account.avatarUrl} account={account} />
          <div className="gitee-profile">
            <strong>{account.name || account.login}</strong><span>@{account.login}</span>
          </div>
          <button className="gitee-button gitee-unbind" type="button" ref={unbindButton}
            aria-expanded={confirmUnbind} disabled={busy}
            onClick={() => { setConfirmUnbind(!confirmUnbind); setNotice(''); setError(''); }}>
            <Unlink2 size={15} />解绑账户
          </button>
        </div>
        <div className="gitee-badges">
          <span><ShieldCheck />AES-256-GCM 加密存储</span>
          <span className={account.canWrite ? 'can-write' : ''}>
            {account.canWrite ? <PencilLine /> : <LockKeyhole />}
            {account.canWrite ? '已授权写入' : '只读权限'}
          </span>
        </div>
        {confirmUnbind && (
          <div className="gitee-confirm" role="group" aria-label="解绑确认">
            <strong>确认解绑 @{account.login}？</strong>
            <p>解绑后，RepoCare 将停止使用此令牌访问私有仓库和发布草稿。</p>
            <div className="gitee-confirm-actions">
              <button type="button" className="gitee-button" disabled={busy} onClick={() => {
                setConfirmUnbind(false); setError(''); unbindButton.current?.focus();
              }}>取消</button>
              <button type="button" className="gitee-button gitee-danger" disabled={busy}
                onClick={() => void updateAccount('unbind')}>{busy ? '解绑中…' : '确认解绑'}</button>
            </div>
          </div>
        )}
      </>}

      {account === null && (
        <form className="gitee-form" onSubmit={event => { event.preventDefault(); void updateAccount('bind'); }}>
          <div className="gitee-field-head">
            <label htmlFor={id}>Gitee 私人令牌</label>
            <a href="https://gitee.com/profile/personal_access_tokens" target="_blank" rel="noreferrer">
              创建私人令牌<ArrowUpRight size={14} aria-hidden="true" />
            </a>
          </div>
          <div className="gitee-form-row">
            <div className="gitee-token">
              <input id={id} type={showToken ? 'text' : 'password'} required minLength={8} maxLength={256}
                autoComplete="new-password" autoCapitalize="none" spellCheck={false}
                aria-describedby={`${id}-scopes`} readOnly={busy} placeholder="粘贴 Gitee 私人令牌"
                value={token} onChange={event => { setToken(event.target.value); setError(''); setNotice(''); }} />
              <button type="button" aria-label={showToken ? '隐藏令牌' : '显示令牌'} disabled={busy}
                onClick={() => setShowToken(value => !value)}>{showToken ? <EyeOff size={17} /> : <Eye size={17} />}</button>
            </div>
            <button type="submit" className="gitee-button gitee-primary" disabled={busy || !token.trim()}>
              <Link2 size={16} />{busy ? '绑定中…' : '绑定账户'}
            </button>
          </div>
          <p id={`${id}-scopes`} className="gitee-scopes">
            创建令牌时请按需勾选 <code>projects</code>（仓库）、<code>pull_requests</code>（PR）和 <code>issues</code>（议题）。
          </p>
        </form>
      )}

      {error && <p className="gitee-error" role="alert"><CircleAlert size={16} />{error}</p>}
      {!onNotify && notice && <p className="gitee-notice" role="status">{notice}</p>}
    </section>
  );
}
