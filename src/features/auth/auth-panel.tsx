'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { Check, Eye, EyeOff, GitFork, KeyRound, LoaderCircle } from 'lucide-react';
import { beginGitSignIn, submitEmailAuth, type AuthIntent, type GitProvider } from '@/shared/lib/auth-client';

export type EntryView = 'welcome' | AuthIntent;

const copy = {
  login: {
    title: '登录 RepoCare',
    description: '使用 GitHub 或邮箱登录。',
    submit: '立即登录',
  },
  register: {
    title: '创建维护账号',
    description: '填写称呼、邮箱和密码，注册后请查收验证邮件。',
    submit: '创建账号',
  },
  reset: {
    title: '找回登录密码',
    description: '输入注册邮箱，获取重置密码的邮件。',
    submit: '发送重置邮件',
  },
};

type FormError = { message: string; field?: 'name' | 'confirm' };

export function AuthPanel({ mode, onChange }: { mode: AuthIntent; onChange: (mode: EntryView) => void }) {
  const [visible, setVisible] = useState(false);
  const [password, setPassword] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<FormError | null>(null);
  const [pending, setPending] = useState<'email' | GitProvider | null>(null);
  const registration = mode === 'register';
  const resetting = mode === 'reset';

  async function providerSignIn(provider: GitProvider) {
    if (pending) return;
    setPending(provider);
    setError(null);
    setNotice('');
    try {
      const result = await beginGitSignIn(provider);
      setNotice(result.message);
    } catch {
      setError({ message: '暂时无法连接登录服务，请稍后再试。' });
    } finally {
      setPending(null);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setError(null);
    setNotice('');

    const form = event.currentTarget;
    const fields = new FormData(form);
    const email = String(fields.get('email') ?? '');
    const name = String(fields.get('name') ?? '').trim();
    const submittedPassword = String(fields.get('password') ?? '');

    if (registration && name.length < 2) {
      setError({ field: 'name', message: '称呼至少需要 2 个字符。' });
      form.querySelector<HTMLInputElement>('[name="name"]')?.focus();
      return;
    }
    if (registration && fields.get('confirm') !== submittedPassword) {
      setError({ field: 'confirm', message: '两次输入的密码不一致。' });
      form.querySelector<HTMLInputElement>('[name="confirm"]')?.focus();
      return;
    }

    setPending('email');
    try {
      const result = await submitEmailAuth(mode, {
        email,
        ...(!resetting && { password: submittedPassword }),
        ...(registration && { name }),
      });
      setNotice(result.message);
      setPassword('');
      setVisible(false);
      form.reset();
    } catch (cause) {
      setError({ message: cause instanceof Error ? cause.message : '暂时无法连接账号服务，请稍后再试。' });
    } finally {
      setPending(null);
    }
  }

  return (
    <div className={registration ? 'entry-auth entry-auth-register' : 'entry-auth'}>
      <div className="entry-auth-navigation">
        {!resetting && (
          <div className="entry-auth-tabs" role="group" aria-label="账号入口">
            <button type="button" aria-pressed={!registration} onClick={() => onChange('login')}>登录</button>
            <button type="button" aria-pressed={registration} onClick={() => onChange('register')}>注册</button>
          </div>
        )}
        <button type="button" className="entry-back" onClick={() => onChange(resetting ? 'login' : 'welcome')}>
          {resetting ? '返回登录' : '返回介绍'}
        </button>
      </div>

      <h1 className="entry-auth-title" tabIndex={-1}>{copy[mode].title}</h1>
      <p className="entry-auth-subtitle">{copy[mode].description}</p>

      {mode === 'login' && (
        <>
          <div className="entry-actions" role="group" aria-label="Git 平台入口">
            <button type="button" className="button button-secondary" disabled={!!pending}
              aria-label="使用 GitHub 授权登录" onClick={() => providerSignIn('github')}>
              {pending === 'github' ? <LoaderCircle size={16} className="entry-spin" aria-hidden="true" /> : <GitFork size={16} aria-hidden="true" />}
              使用 GitHub 授权登录
            </button>
            <Link href="/settings?section=gitee" className="button button-secondary" aria-describedby="entry-gitee-hint">
              <KeyRound size={16} aria-hidden="true" />连接 Gitee 私人令牌
            </Link>
          </div>
          <p id="entry-gitee-hint" className="entry-preview-note">
            访客模式下，无需账号密码即可<Link href="/workspace">进入工作台</Link>绑定 Gitee 令牌。
          </p>
          <p className="entry-auth-subtitle">或使用邮箱登录</p>
        </>
      )}

      <form className="entry-form" onSubmit={submit} onChange={() => { setError(null); setNotice(''); }}>
        {registration && (
          <label htmlFor="entry-name">
            称呼
            <input id="entry-name" name="name" autoComplete="nickname" required minLength={2} maxLength={40}
              placeholder="姓名或开源昵称" aria-invalid={error?.field === 'name' || undefined}
              aria-describedby={error?.field === 'name' ? 'entry-form-error' : undefined} />
          </label>
        )}
        <label htmlFor="entry-email">
          邮箱地址
          <input id="entry-email" name="email" type="email" autoComplete="email" required maxLength={254}
            placeholder="you@example.com" />
        </label>

        {!resetting && (
          <div className="entry-field">
            <div className="entry-label-row">
              <label htmlFor="entry-password">密码</label>
              {!registration && <button type="button" onClick={() => onChange('reset')}>忘记密码？</button>}
            </div>
            <div className="entry-input-wrap entry-password">
              <input id="entry-password" name="password" type={visible ? 'text' : 'password'}
                autoComplete={registration ? 'new-password' : 'current-password'}
                required minLength={registration ? 10 : 1} maxLength={128}
                value={password} onChange={event => setPassword(event.target.value)}
                aria-describedby={registration ? 'entry-password-hint' : undefined} />
              <button type="button" aria-label={visible ? '隐藏密码' : '显示密码'}
                onClick={() => setVisible(value => !value)}>
                {visible ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
              </button>
            </div>
          </div>
        )}
        {registration && (
          <>
            <p id="entry-password-hint" className={password.length >= 10 ? 'entry-password-hint is-valid' : 'entry-password-hint'}>
              {password.length >= 10 && <Check size={12} aria-hidden="true" />}至少 10 个字符
            </p>
            <label htmlFor="entry-confirm">
              确认密码
              <input id="entry-confirm" name="confirm" type={visible ? 'text' : 'password'}
                autoComplete="new-password" required minLength={10} maxLength={128} placeholder="再输入一次密码"
                aria-invalid={error?.field === 'confirm' || undefined}
                aria-describedby={error?.field === 'confirm' ? 'entry-form-error' : undefined} />
            </label>
          </>
        )}

        {error && <p id="entry-form-error" className="entry-form-error" role="alert">{error.message}</p>}
        {notice && <p className="entry-auth-notice" role="status">{notice}</p>}
        <button type="submit" className="entry-primary entry-submit" disabled={!!pending}>
          {pending === 'email' && <LoaderCircle size={17} className="entry-spin" aria-hidden="true" />}
          {pending === 'email' ? '正在提交…' : copy[mode].submit}
        </button>
      </form>

      <p className="entry-auth-switch">
        {registration ? '已有账号？' : '还没有账号？'}
        <button type="button" onClick={() => onChange(registration ? 'login' : 'register')}>
          {registration ? '去登录' : '邮箱注册'}
        </button>
      </p>
      {mode !== 'login' && <p className="entry-preview-note"><Link href="/workspace">进入工作台</Link></p>}
    </div>
  );
}
