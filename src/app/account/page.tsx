'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, CheckCircle2, CircleAlert, Clock3, Eye, EyeOff, KeyRound, Mail } from 'lucide-react';
import { api } from '@/features/workbench/client';
import { BrandMark } from '@/shared/components/brand-mark';
import { DesktopNavigationButtons } from '@/shared/components/desktop-chrome-bridge';
import { ThemePicker } from '@/shared/components/theme-picker';
import "./account.css";

type EmailLink = { purpose: string | null; token: string };
type Notice = { state: 'loading' | 'success' | 'error'; message: string };

function StatusCard({ state, message }: Notice) {
  const Icon = { loading: Clock3, success: CheckCircle2, error: CircleAlert }[state];
  return (
    <div className="account-status" data-state={state} role={state === 'error' ? 'alert' : 'status'}>
      <Icon size={18} aria-hidden="true" />
      <p>{message}</p>
    </div>
  );
}

export default function AccountPage() {
  const [link, setLink] = useState<EmailLink | null>(null);
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const readLink = useRef(false);

  useEffect(() => {
    // In Strict Mode the effect runs again after the address has been cleared.
    if (readLink.current) return;
    readLink.current = true;
    const query = new URLSearchParams(window.location.search);
    setLink({ purpose: query.get('purpose'), token: query.get('token') || '' });
    window.history.replaceState(null, '', '/account');
  }, []);

  const verifying = link?.purpose === 'verify';
  const resetting = link?.purpose === 'reset';
  const usable = Boolean(link?.token && (verifying || resetting));
  const busy = notice?.state === 'loading';
  const succeeded = notice?.state === 'success';
  const title = verifying ? '验证邮箱' : resetting ? '设置新密码' : '账户验证';
  const Icon = resetting ? KeyRound : Mail;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!link || !usable || busy || succeeded) return;
    setNotice({ state: 'loading', message: verifying ? '正在验证邮箱…' : '正在保存新密码…' });
    try {
      const payload = verifying
        ? { action: 'verify', token: link.token }
        : { action: 'reset-confirm', token: link.token, password };
      const response = await api<{ message: string }>('/api/auth/email', payload);
      if (!response?.message) throw new Error('未收到确认结果，请稍后重试。');
      setLink({ ...link, token: '' });
      setPassword('');
      setVisible(false);
      setNotice({ state: 'success', message: verifying ? '邮箱已验证，可以返回登录。' : '密码已更新，可以使用新密码登录。' });
    } catch (cause) {
      const message = cause instanceof Error && !(cause instanceof TypeError)
        ? cause.message
        : '暂时无法连接账户服务，请稍后重试。';
      setNotice({ state: 'error', message });
    }
  }

  return (
    <div className="account-page">
      <header className="account-topbar">
        <div className="ev-bar-left" style={{ display: 'inline-flex', alignItems: 'center', gap: '10px' }}>
          <DesktopNavigationButtons showLabel fallbackHref="/chat" />
          <Link href="/" className="account-brand" aria-label="RepoCare 首页">
            <BrandMark size={30} /><span>RepoCare<span className="brand-dot">.</span></span>
          </Link>
        </div>
        <nav className="account-nav" aria-label="账户导航" style={{ display: 'inline-flex', alignItems: 'center', gap: '12px' }}>
          <ThemePicker />
          <Link href="/">返回首页</Link>
          <Link href="/?auth=login">返回登录</Link>
        </nav>
      </header>

      <main className="account-main">
        <section className="account-card" aria-labelledby="account-title">
          <span className="account-card-icon"><Icon size={24} aria-hidden="true" /></span>
          <h1 id="account-title">{title}</h1>
          {!link && <StatusCard state="loading" message="正在读取邮件链接…" />}
          {link && !usable && !succeeded && (
            <StatusCard state="error" message="链接不完整。请回到收件箱，重新打开 RepoCare 邮件里的完整链接。" />
          )}
          {usable && !succeeded && (
            <form onSubmit={submit} className="account-form" aria-busy={busy}>
              {verifying ? (
                <p>确认后，你就可以用这个邮箱登录 RepoCare。</p>
              ) : (
                <div className="account-password-field">
                  <label htmlFor="new-password">新密码</label>
                  <div className="account-password-control">
                    <input id="new-password" name="password" type={visible ? 'text' : 'password'}
                      autoComplete="new-password" minLength={10} maxLength={128} required
                      aria-describedby="password-hint" value={password} disabled={busy}
                      onChange={event => setPassword(event.target.value)} />
                    <button type="button" className="icon-button account-password-toggle" aria-controls="new-password"
                      aria-label={visible ? '隐藏密码' : '显示密码'} disabled={busy} onClick={() => setVisible(!visible)}>
                      {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
                    </button>
                  </div>
                  <p id="password-hint" className="account-hint">密码至少 10 位，最多 128 位。</p>
                </div>
              )}
              <button type="submit" className="button button-primary account-submit" disabled={busy}>
                {busy ? '正在提交…' : verifying ? '确认验证邮箱' : '保存新密码'}
              </button>
            </form>
          )}
          {notice && <StatusCard {...notice} />}
          {succeeded && <Link className="button button-primary account-submit" href="/?auth=login">去登录 <ArrowRight size={16} aria-hidden="true" /></Link>}
          {resetting && (!usable || notice?.state === 'error') && !succeeded && (
            <Link className="account-recover" href="/?auth=reset">重新申请密码重置邮件</Link>
          )}
        </section>
      </main>
    </div>
  );
}
