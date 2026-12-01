'use client';

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertCircle, ArrowRight, Check, Clock, FolderGit2, FolderOpen, GitBranch,
  GitFork, LockKeyhole, RefreshCw, Search, ShieldCheck, Unplug, X,
} from 'lucide-react';
import type {} from '@/contracts/desktop';
import type { GithubRepositoryPage } from '@/contracts/repositories';
import type {
  GiteeAccountSummary, LocalWorkspaceState, RecentLocalWorkspaceEntry,
  RemoteProvider, WorkspaceZone,
} from '@/contracts/zones';
import { api, changed } from './client';
import './repository-chooser.css';

type Account = { login: string; canWrite: boolean };
type Source = RemoteProvider | 'local' | 'sample';
type Affiliation = 'owner' | 'all';
type Connection =
  | { kind: 'remote' | 'address'; url: string }
  | { kind: 'directory'; path?: string }
  | { kind: 'picker' | 'sample' | 'disconnect' }
  | { kind: 'remove-history'; path: string };

interface RepositoryChooserProps {
  github?: Account | null;
  gitee?: GiteeAccountSummary | null;
  currentProject?: string;
  defaultMode?: WorkspaceZone;
  currentLocalPath?: string;
  onConnected?: () => void;
  addressOnly?: boolean;
}

const sources: Source[] = ['github', 'gitee', 'local', 'sample'];
const sourceLabels = { github: 'GitHub', gitee: 'Gitee', local: '本地工作树', sample: '内置示例' };
const permissionLabels = { admin: '管理员', maintain: '维护', write: '写入', read: '读取', unknown: '未返回' };

function AccountRepositories({ provider, account, currentProject, connecting, onConnect }: {
  provider: RemoteProvider;
  account: Account;
  currentProject?: string;
  connecting: Connection | null;
  onConnect: (url: string) => void;
}) {
  const [affiliation, setAffiliation] = useState<Affiliation>('owner');
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [visibility, setVisibility] = useState('all');
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{
    url: string; retry: number; data?: GithubRepositoryPage; error?: string;
  } | null>(null);
  const params = new URLSearchParams({ provider, page: String(page), affiliation });
  const url = '/api/workbench/repositories?' + params;
  const platform = provider === 'github' ? 'GitHub' : 'Gitee';
  const loading = result?.url !== url || result.retry !== retry;
  const data = loading ? undefined : result.data;

  useEffect(() => {
    const controller = new AbortController();
    async function loadPage() {
      try {
        const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
        const value = await response.json();
        if (!response.ok) throw new Error(value.error || '无法读取仓库列表。');
        if (!controller.signal.aborted) setResult({ url, retry, data: value });
      } catch (error) {
        if (!controller.signal.aborted) {
          setResult({ url, retry, error: error instanceof Error ? error.message : '无法读取仓库列表。' });
        }
      }
    }
    void loadPage();
    return () => controller.abort();
  }, [url, retry]);

  const search = query.trim().toLowerCase();
  const repositories = data?.repositories.filter(repo =>
    (repo.fullName + ' ' + repo.description).toLowerCase().includes(search) &&
    (visibility === 'all' || repo.private === (visibility === 'private')));

  return <>
    <div className="repo-tools">
      <label className="repo-search">
        <Search size={16} aria-hidden="true" />
        <input aria-label="搜索本页仓库" placeholder="搜索本页仓库名称或描述" value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <label>仓库范围
        <select value={affiliation} disabled={!!connecting} onChange={event => { setAffiliation(event.target.value as Affiliation); setPage(1); }}>
          <option value="owner">我的仓库</option><option value="all">我有权访问的仓库</option>
        </select>
      </label>
      <label>可见性
        <select aria-label="本页仓库可见性" value={visibility} onChange={event => setVisibility(event.target.value)}>
          <option value="all">全部</option><option value="public">公开</option><option value="private">私有</option>
        </select>
      </label>
    </div>
    <p className="repo-scope">{platform} · {account.login}。按最近更新排序，每页最多 30 个。搜索和可见性筛选仅作用于当前页。</p>
    <div className="repo-list" aria-busy={loading}>
      {loading ? <p className="repo-state" role="status">正在读取 {platform} 仓库…</p>
        : result.error ? <div className="repo-state" role="alert">
          <p>{result.error}</p>
          <button className="button button-secondary" type="button" onClick={() => setRetry(value => value + 1)}>
            <RefreshCw size={15} aria-hidden="true" />重新读取
          </button>
        </div>
        : repositories?.length ? <ul aria-label={platform + ' 仓库列表'}>{repositories.map(repo =>
          <li key={repo.id}>
            <div className="repo-row-content">
              <h3>{repo.fullName}{repo.fullName === currentProject && <span className="repo-current-tag">当前项目</span>}</h3>
              <div className="repo-badges">
                <span>{repo.private ? <><LockKeyhole size={12} aria-hidden="true" />私有</> : '公开'}</span>
                {repo.fork && <span className="repo-fork"><GitFork size={12} aria-hidden="true" />Fork</span>}
                {repo.archived && <span>已归档</span>}
                <span>{repo.owned ? '个人所有' : '协作 / 组织'}</span>
                <span>仓库权限：{permissionLabels[repo.permission]}</span>
              </div>
              {repo.description && <p>{repo.description}</p>}
            </div>
            <button className="button button-secondary" type="button" aria-label={'连接 ' + repo.fullName}
              disabled={!!connecting} onClick={() => onConnect(repo.url)}>
              {connecting?.kind === 'remote' && connecting.url === repo.url ? '正在连接…' : '连接'}<ArrowRight size={14} aria-hidden="true" />
            </button>
          </li>
        )}</ul>
        : <div className="repo-state">
          <p>{data?.repositories.length ? '本页没有匹配的仓库。可清除筛选、翻页，或粘贴完整地址。' : '当前授权范围内没有找到仓库。可切换仓库范围，或粘贴完整地址。'}</p>
          {(query || visibility !== 'all') && <button className="button button-secondary" type="button"
            onClick={() => { setQuery(''); setVisibility('all'); }}>清除本页筛选</button>}
        </div>}
    </div>
    <div className="repo-pagination">
      <button type="button" className="button button-secondary" disabled={loading || !!connecting || page === 1} onClick={() => setPage(page - 1)}>上一页</button>
      <span aria-live="polite">第 {page} 页</span>
      <button type="button" className="button button-secondary" disabled={loading || !!connecting || !data?.hasMore} onClick={() => setPage(page + 1)}>下一页</button>
    </div>
    <div className="repo-access">
      <ShieldCheck size={17} aria-hidden="true" />
      {provider === 'github' ? <div>
        <p>公开仓库无需追加写权限。列表中的仓库权限不代表已授权 RepoCare 发布。</p>
        <p>{account.canWrite ? '已追加仓库授权，私有仓库仍受账户权限及组织访问策略限制。' : '读取私有仓库需要额外授权，GitHub 的 repo 范围同时包含写权限。'}</p>
        {!account.canWrite && <a href="/api/auth/github?write=1">需要私有仓库？追加 GitHub 仓库授权</a>}
      </div> : <p>列表显示当前 Gitee 私人令牌可访问的仓库。<a href="/settings?section=gitee">管理 Gitee 令牌</a></p>}
    </div>
  </>;
}

export function RepositoryChooser({
  github = null, gitee, currentProject, defaultMode, currentLocalPath, onConnected, addressOnly = false,
}: RepositoryChooserProps) {
  const id = useId();
  const [selection, setSelection] = useState<Source | null>(null);
  const [repoUrl, setRepoUrl] = useState('');
  const [directory, setDirectory] = useState(currentLocalPath ?? '');
  const [connecting, setConnecting] = useState<Connection | null>(null);
  const [error, setError] = useState<{ kind: Connection['kind']; message: string } | null>(null);
  const [isDesktop, setIsDesktop] = useState(false);
  const [giteeLookup, setGiteeLookup] = useState<{ gitee?: GiteeAccountSummary | null; error?: string }>();
  const [recentLocal, setRecentLocal] = useState<RecentLocalWorkspaceEntry[]>([]);
  const [localErrorHint, setLocalErrorHint] = useState<string | null>(null);
  const busy = useRef(false);
  const preferredRemote = !github && gitee ? 'gitee' : 'github';
  const tab = selection ?? (defaultMode === 'local' ? 'local' : preferredRemote);
  const lookupNeeded = !addressOnly && tab === 'gitee' && gitee === undefined && !giteeLookup;
  const account = tab === 'github' ? github : gitee === undefined ? giteeLookup?.gitee : gitee;
  const current = !addressOnly && tab === 'local' ? currentLocalPath : currentProject;

  useEffect(() => { setIsDesktop(Boolean(window.repocareDesktop?.isDesktop)); }, []);

  const loadLocalMeta = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/workbench/local', { cache: 'no-store', signal });
      if (!response.ok) return;
      const value = await response.json() as {
        workspace?: LocalWorkspaceState | null;
        recentWorkspaces?: RecentLocalWorkspaceEntry[];
        error?: string;
      };
      if (!signal?.aborted) {
        if (Array.isArray(value.recentWorkspaces)) setRecentLocal(value.recentWorkspaces);
        setLocalErrorHint(value.workspace && value.error ? value.error : null);
      }
    } catch {
      // 忽略静默元信息探测失败
    }
  }, []);

  useEffect(() => {
    if (addressOnly || tab !== 'local') return;
    const controller = new AbortController();
    void loadLocalMeta(controller.signal);
    return () => controller.abort();
  }, [addressOnly, tab, loadLocalMeta]);

  // 旧入口只传入 GitHub 账户，打开 Gitee 页签时再查询绑定状态。
  useEffect(() => {
    if (!lookupNeeded) return;
    const controller = new AbortController();
    async function readAccount() {
      try {
        const response = await fetch('/api/auth/gitee', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('无法读取 Gitee 绑定状态。');
        const value: { gitee: GiteeAccountSummary | null } = await response.json();
        if (!controller.signal.aborted) setGiteeLookup({ gitee: value.gitee });
      } catch {
        if (!controller.signal.aborted) setGiteeLookup({ error: '暂时无法读取 Gitee 绑定状态。' });
      }
    }
    void readAccount();
    return () => controller.abort();
  }, [lookupNeeded]);

  async function connect(request: Connection) {
    if (busy.current) return;
    busy.current = true;
    setConnecting(request);
    setError(null);
    try {
      if (request.kind === 'remote' || request.kind === 'address') {
        await api('/api/workbench', { repoUrl: request.url });
      } else if (request.kind === 'directory') {
        const targetDir = (request.path ?? directory).trim();
        await api('/api/workbench/local', { directory: targetDir });
        setDirectory(targetDir);
      } else if (request.kind === 'disconnect') {
        await api('/api/workbench/local', {}, 'DELETE');
        setDirectory('');
        setLocalErrorHint(null);
        await loadLocalMeta();
      } else if (request.kind === 'remove-history') {
        const result = await api<{ recentWorkspaces?: RecentLocalWorkspaceEntry[] }>(
          `/api/workbench/local?historyPath=${encodeURIComponent(request.path)}`,
          {},
          'DELETE',
        );
        if (Array.isArray(result.recentWorkspaces)) setRecentLocal(result.recentWorkspaces);
        return;
      } else if (request.kind === 'sample') {
        // 若当前挂载了本机目录，先安全断开本地槽位（原磁盘文件不受影响），确保内置示例在 Studio 与对话台立即生效
        if (currentLocalPath) {
          await api('/api/workbench/local', {}, 'DELETE');
        }
        await api('/api/workbench/desktop-chat', { action: 'connect-sample', sampleId: 'nextjs-taskhub' });
      } else {
        const desktop = window.repocareDesktop;
        if (!desktop) throw new Error('无法打开文件夹选择器，请粘贴目录路径。');
        const picked = await desktop.pickAndImportLocalRepo();
        if (picked.canceled) return;
        if (picked.error) throw new Error(picked.error);
        if (picked.directory) setDirectory(picked.directory);
      }
      changed();
      onConnected?.();
    } catch (cause) {
      setError({ kind: request.kind, message: cause instanceof Error ? cause.message : '连接失败，请重试。' });
    } finally {
      busy.current = false;
      setConnecting(null);
    }
  }

  function selectTab(source: Source) {
    setSelection(source);
    setError(null);
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % sources.length; break;
      case 'ArrowLeft': next = (index + sources.length - 1) % sources.length; break;
      case 'Home': next = 0; break;
      case 'End': next = sources.length - 1; break;
      default: return;
    }
    event.preventDefault();
    selectTab(sources[next]);
    document.getElementById(id + '-tab-' + sources[next])?.focus();
  }

  const addressError = error?.kind === 'address';
  const directoryError = error?.kind === 'directory' || error?.kind === 'picker' || error?.kind === 'disconnect';
  const errorNotice = error && <p id={id + '-error'} className="repo-error" role="alert">
    <AlertCircle size={16} aria-hidden="true" />{error.message}
  </p>;
  const addressForm = <form className="repo-manual" aria-busy={!!connecting}
    onSubmit={event => { event.preventDefault(); void connect({ kind: 'address', url: repoUrl.trim() }); }}>
    <label htmlFor={id + '-url'}>GitHub 仓库地址或 Gitee 仓库地址</label>
    <div className="repo-address-row">
      <input id={id + '-url'} type="url" autoComplete="off" spellCheck={false} required maxLength={300}
        disabled={!!connecting} value={repoUrl} onChange={event => { setRepoUrl(event.target.value); setError(null); }}
        placeholder={tab === 'gitee' ? 'https://gitee.com/owner/repo' : 'https://github.com/owner/repo'}
        aria-invalid={addressError || undefined} aria-describedby={id + '-url-hint' + (addressError ? ' ' + id + '-error' : '')} />
      <button className="button button-primary" type="submit" disabled={!!connecting || !repoUrl.trim()}>
        {connecting?.kind === 'address' ? '正在连接…' : '连接项目'}<ArrowRight size={15} aria-hidden="true" />
      </button>
    </div>
    {addressError && errorNotice}
    <p id={id + '-url-hint'} className="repo-scope">公开仓库可直接使用首页地址连接，无需登录。</p>
  </form>;

  let panel;
  if (tab === 'local') {
    panel = <div className="repo-local-stack">
      {currentLocalPath && <div className={`repo-local-mounted ${localErrorHint ? 'is-invalid' : ''}`}>
        <div className="repo-local-mounted-meta">
          <span className="repo-local-mounted-label">
            <FolderGit2 size={14} aria-hidden="true" />
            {localErrorHint ? '当前挂载目录需复核（非有效 Git 工作树）' : '已挂载本机 Git 工作树'}
          </span>
          <code>{currentLocalPath}</code>
          {localErrorHint && <small className="repo-local-mounted-warn">{localErrorHint}</small>}
        </div>
        <button
          type="button"
          className="button button-secondary repo-disconnect-btn"
          disabled={!!connecting}
          onClick={() => void connect({ kind: 'disconnect' })}
        >
          <Unplug size={14} aria-hidden="true" />
          {connecting?.kind === 'disconnect' ? '正在断开…' : '断开本机目录'}
        </button>
      </div>}

      <form className="repo-manual" aria-busy={!!connecting}
        onSubmit={event => { event.preventDefault(); void connect({ kind: 'directory' }); }}>
        {isDesktop && <button className="button button-secondary" type="button" disabled={!!connecting}
          onClick={() => void connect({ kind: 'picker' })}>
          <FolderOpen size={16} aria-hidden="true" />{connecting?.kind === 'picker' ? '正在导入…' : '选择本地 Git 仓库文件夹…'}
        </button>}
        <label htmlFor={id + '-directory'}>本机 Git 目录路径（支持仓库根目录或子目录自动向上定位）</label>
        <div className="repo-address-row">
          <input id={id + '-directory'} type="text" autoComplete="off" spellCheck={false} required maxLength={600}
            disabled={!!connecting} value={directory} onChange={event => { setDirectory(event.target.value); setError(null); }}
            placeholder={'例如 C:\\dev\\my-repo 或 /home/me/my-repo'}
            aria-invalid={directoryError || undefined} aria-describedby={id + '-local-hint' + (directoryError ? ' ' + id + '-error' : '')} />
          <button className="button button-primary" type="submit" disabled={!!connecting || !directory.trim()}>
            {connecting?.kind === 'directory' && !connecting.path ? '正在挂载…' : '挂载目录'}<ArrowRight size={15} aria-hidden="true" />
          </button>
        </div>
        {directoryError && errorNotice}
        <p id={id + '-local-hint'} className="repo-scope">在本机运行 RepoCare 时，输入包含 <code>.git</code> 的项目路径即可实时透视未提交差异、增量安检与 3D 架构影响面。</p>
      </form>

      {recentLocal.length > 0 && <div className="repo-recent-block">
        <div className="repo-recent-head">
          <span><Clock size={13} aria-hidden="true" />最近打开的本机 Git 仓库</span>
          <small>共 {recentLocal.length} 个记录</small>
        </div>
        <ul className="repo-recent-list" aria-label="最近打开的本机仓库">
          {recentLocal.map(item => {
            const isCurrent = currentLocalPath === item.rootPath;
            const available = item.exists !== false;
            return <li key={item.rootPath} className={!available ? 'is-missing' : undefined}>
              <div className="repo-recent-main">
                <div className="repo-recent-title">
                  <strong>{item.fullName || item.repoName}</strong>
                  <span className="repo-fork"><GitBranch size={11} aria-hidden="true" />{item.branch || 'main'}</span>
                  {isCurrent && <span className="repo-current-tag">当前挂载</span>}
                  {!available && <span className="repo-missing-tag">目录不存在</span>}
                </div>
                <code>{item.rootPath}</code>
              </div>
              <div className="repo-recent-actions">
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={!!connecting || !available || isCurrent}
                  onClick={() => void connect({ kind: 'directory', path: item.rootPath })}
                >
                  {connecting?.kind === 'directory' && connecting.path === item.rootPath ? '切换中…' : isCurrent ? '已连接' : '切换'}
                </button>
                <button
                  type="button"
                  className="repo-recent-remove"
                  aria-label={`移除最近记录 ${item.repoName}`}
                  title="从最近记录中移除"
                  disabled={!!connecting}
                  onClick={() => void connect({ kind: 'remove-history', path: item.rootPath })}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            </li>;
          })}
        </ul>
      </div>}
    </div>;
  } else if (tab === 'sample') {
    panel = <div className="repo-sample" aria-busy={!!connecting}>
      <h3>TaskHub（Next.js 全栈任务看板示例）</h3>
      <p>载入后，工作台将切换为内置 TaskHub 示例快照，零配置体验 3D 四层架构沙盘、AST 代码审查与合规体检。</p>
      {currentLocalPath && <p className="repo-sample-note">载入示例将自动断开当前挂载的本机工作树（本机磁盘文件不受任何影响，随时可从「本地工作树 · 最近记录」一键切回）。</p>}
      <button className="button button-primary" type="button" disabled={!!connecting}
        onClick={() => void connect({ kind: 'sample' })}>
        {connecting?.kind === 'sample' ? '正在载入…' : currentLocalPath ? '断开本机目录并载入示例' : '载入内置示例'}<ArrowRight size={15} aria-hidden="true" />
      </button>
    </div>;
  } else if (lookupNeeded) {
    panel = <p className="repo-state" role="status">正在读取 Gitee 账户…</p>;
  } else if (account) {
    panel = <>
      <details className="repo-public-address">
        <summary>粘贴公开地址</summary>
        {addressForm}
      </details>
      <AccountRepositories key={tab + '/' + account.login + '/' + account.canWrite} provider={tab} account={account}
        currentProject={currentProject} connecting={connecting} onConnect={url => void connect({ kind: 'remote', url })} />
    </>;
  } else {
    panel = <>
      {addressForm}
      {tab === 'gitee' && gitee === undefined && giteeLookup?.error && <div className="repo-state" role="alert">
        <p>{giteeLookup.error}</p>
        <button className="button button-secondary" type="button" onClick={() => setGiteeLookup(undefined)}>重新读取</button>
      </div>}
      <div className="repo-access repo-account-prompt">
        <ShieldCheck size={17} aria-hidden="true" />
        {tab === 'gitee'
          ? <p><a href="/settings?section=gitee">绑定 Gitee 私人令牌</a>后可浏览账户仓库。</p>
          : <p><a href="/api/auth/github">使用 GitHub 账户登录</a>后可浏览并选择你有权访问的仓库。</p>}
      </div>
    </>;
  }

  return <div className="repo-chooser">
    {current && <p className="repo-current"><Check size={15} aria-hidden="true" />
      {tab === 'local' ? '当前本机目录' : '当前项目'} <strong>{current}</strong>
    </p>}
    {addressOnly ? addressForm : <>
      <div className="repo-tabs" role="tablist" aria-label="项目连接方式">
        {sources.map((source, index) => <button key={source} type="button" role="tab" id={id + '-tab-' + source}
          aria-selected={tab === source} aria-controls={id + '-panel-' + source} tabIndex={tab === source ? 0 : -1}
          disabled={!!connecting} onClick={() => selectTab(source)} onKeyDown={event => navigateTabs(event, index)}>
          {sourceLabels[source]}
        </button>)}
      </div>
      {sources.map(source => <div key={source} role="tabpanel" id={id + '-panel-' + source}
        aria-labelledby={id + '-tab-' + source} hidden={tab !== source}>
        {tab === source ? panel : null}
      </div>)}
    </>}
  </div>;
}
