'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  Check,
  Copy,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  Workflow,
} from 'lucide-react';
import type {
  CliBridgeOverview,
  CliSyncKind,
  CliTokenCreatedResponse,
  CliTokenScope,
} from '@/contracts/cli-bridge';
import type { DesktopRuntimeStatus } from '@/contracts/desktop';
import './cli-settings.css';

const KIND_LABELS: Record<CliSyncKind, string> = {
  'audit-sync': '治理体检同步',
  'receipt-sync': '双版对照回执',
  'scan-sync': 'AST 安全扫描',
  'draft-push': 'CLI 推送草稿',
  'draft-pull': '拉取 Web 草稿',
  'task-pull': '拉取调查任务',
  'agent-chat': '终端 Agent 会话',
  'local-import': '本机仓库导入',
  'bridge-promote': '跨区桥接推送草稿',
};

type RecipeId = 'login' | 'audit' | 'pair' | 'scan' | 'drafts' | 'bridge';

async function copyText(value: string): Promise<boolean> {
  if (window.repocareDesktop?.copyText) {
    try {
      if (await window.repocareDesktop.copyText(value)) return true;
    } catch {
      // 原生剪贴板调用失败时，继续尝试浏览器剪贴板。
    }
  }
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * CLI 生态与本地终端双向联动控制台（对应 /settings?section=cli）。
 * 仅导入 src/contracts 共享契约，通过 /api/cli 管理访问令牌并展示实时联动事件。
 */
export function CliSettings({ onNotify }: { onNotify?: (message: string) => void }) {
  const [data, setData] = useState<CliBridgeOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [overviewError, setOverviewError] = useState('');
  const overviewRequest = useRef<AbortController | null>(null);
  const [error, setError] = useState('');
  const [origin, setOrigin] = useState('http://127.0.0.1:3000');

  // 令牌签发表单状态
  const [label, setLabel] = useState('本地开发终端');
  const [scopeMode, setScopeMode] = useState<'full' | 'readonly'>('full');
  const [expiresDays, setExpiresDays] = useState('90');
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState('');
  const [freshToken, setFreshToken] = useState<CliTokenCreatedResponse | null>(null);
  const [copiedKey, setCopiedKey] = useState('');
  const [desktopStatus, setDesktopStatus] = useState<DesktopRuntimeStatus | null>(null);

  // 交互式命令生成器场景选择
  const [activeRecipe, setActiveRecipe] = useState<RecipeId>('login');

  const loadOverview = useCallback(async (background = false) => {
    if (background && overviewRequest.current) return;
    overviewRequest.current?.abort();
    const controller = new AbortController();
    overviewRequest.current = controller;
    if (!background) {
      setLoading(true);
      setError('');
    }
    try {
      const response = await fetch('/api/cli', { cache: 'no-store', signal: controller.signal });
      const payload = (await response.json()) as CliBridgeOverview & { error?: string };
      if (!response.ok) throw new Error(payload.error || '无法读取 CLI 联动状态。');
      if (!controller.signal.aborted) {
        setData(payload);
        setOverviewError('');
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setOverviewError(cause instanceof Error ? cause.message : '无法读取 CLI 联动状态。');
      }
    } finally {
      if (overviewRequest.current === controller) {
        overviewRequest.current = null;
        if (!background) setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      setOrigin(window.location.origin);
      if (window.repocareDesktop?.isDesktop) {
        void window.repocareDesktop.getStatus().then(setDesktopStatus).catch(() => null);
      }
    }
    void loadOverview();
    const refreshVisible = () => {
      if (!document.hidden) void loadOverview(true);
    };
    const timer = window.setInterval(refreshVisible, 10000);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      overviewRequest.current?.abort();
      overviewRequest.current = null;
    };
  }, [loadOverview]);

  async function handleCopy(key: string, text: string, tip: string) {
    setError('');
    const ok = await copyText(text);
    if (!ok) {
      setCopiedKey('');
      setError('自动复制失败，请选中内容手动复制。');
      return;
    }
    setCopiedKey(key);
    onNotify?.(tip);
    window.setTimeout(() => {
      setCopiedKey(current => (current === key ? '' : current));
    }, 1800);
  }

  async function handleCreateToken(event: React.FormEvent) {
    event.preventDefault();
    if (!label.trim() || creating) return;
    setCreating(true);
    setError('');
    try {
      const scopes: CliTokenScope[] = scopeMode === 'full' ? ['read', 'sync'] : ['read'];
      const days = Number(expiresDays);
      const response = await fetch('/api/cli', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'issue-token',
          label: label.trim(),
          scopes,
          ...(days > 0 ? { expiresInDays: days } : {}),
        }),
      });
      const payload = (await response.json()) as CliTokenCreatedResponse & { error?: string };
      if (!response.ok) throw new Error(payload.error || '签发 CLI 令牌失败。');
      setFreshToken(payload);
      onNotify?.('已签发 CLI 访问令牌，请立即复制保存。');
      await loadOverview();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '签发 CLI 令牌失败。');
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(tokenId: string) {
    if (revokingId) return;
    setRevokingId(tokenId);
    setError('');
    try {
      const response = await fetch('/api/cli', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'revoke-token', tokenId }),
      });
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(payload.error || '吊销令牌失败。');
      if (freshToken?.token.id === tokenId) setFreshToken(null);
      onNotify?.('已吊销该 CLI 访问令牌。');
      await loadOverview();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '吊销令牌失败。');
    } finally {
      setRevokingId('');
    }
  }

  const activeTokens = useMemo(
    () => (data?.tokens || []).filter(item => !item.revokedAt),
    [data?.tokens],
  );

  const repoUrl = data?.project?.repoUrl || 'https://github.com/theskumar/python-dotenv';
  const { localProject, remoteProject, activeBridge } = data ?? {};
  const issueIdent = activeBridge?.externalIssueIdent ?? activeBridge?.issueNumber;
  const tokenPlaceholder = freshToken?.plainToken || '<粘贴上方签发的 rc_cli_ 令牌>';

  const recipes: Record<RecipeId, { label: string; hint: string; code: string }> = {
    login: {
      label: '1. 交互式终端与免密配对',
      hint: '同机运行 RepoCare Desktop 时终端零配置自动秒连；连接远端 Web 服务时支持 Bearer Token 登录。',
      code: `# 直接进入类 Claude Code 交互式终端智能体 REPL（支持 /audit /scan /open 等斜杠命令）
npx tsx scripts/repocare-cli.ts

# 单次非交互提问或从终端直接唤醒桌面端对应页面
npx tsx scripts/repocare-cli.ts ask "梳理当前仓库的 API 路由与潜在安全风险"
npx tsx scripts/repocare-cli.ts open studio

# 若连接远端 Web 服务器（本机 Desktop 已通过 ~/.repocare/desktop-bridge.json 免密直连）
npm run repocare -- login --web-url ${origin} --token ${tokenPlaceholder}
npm run repocare -- doctor --probe-web`,
    },
    audit: {
      label: '2. 治理体检同步与起草',
      hint: '在本地扫描 8 项开源治理规则、生成 P0–P2 优先级整改计划，并一键同步到 Web 项目概览与体检页。',
      code: `# 扫描本地仓库并同步至 Web 工作台（自动更新体检报告与整改路线图）
npm run repocare -- sync project . --repo-url ${repoUrl}
npm run repocare -- audit . --plan --push

# 离线输出缺失的 README / CONTRIBUTING / Issue & PR 模板草案文件
npm run repocare -- audit . --plan --draft-out .repocare/drafts`,
    },
    pair: {
      label: '3. 本地双版对照与回执推送',
      hint: '无需启动重型容器，在隔离临时目录执行 Python 或 Node/TS 原版 vs 候选 3 轮同测试对照并回传 Web 草稿箱。',
      code: `# 运行本地双版同测试对照并生成标准回执（回归补丁服务端硬性阻断转草稿）
npm run repocare -- run-pair --baseline src/old.ts --patched src/new.ts --test-file tests/shared.test.ts \\
  --target-file src/index.ts --framework node-test \\
  --cmd "npx tsx --test --test-name-pattern=target tests/shared.test.ts" \\
  --regression-cmd "npx tsx --test --test-name-pattern=normal tests/shared.test.ts" \\
  --signal "EXPECTED_ASSERTION" --out .repocare/receipt.json --push --create-draft`,
    },
    scan: {
      label: '4. AST 安全护栏与 SARIF',
      hint: '执行 TypeScript AST 安全补丁预览，或导出 OASIS SARIF 2.1.0 接入 GitHub Code Scanning。',
      code: `# 静态扫描密钥泄露、SQL 拼接、DOM XSS 与分页风险，预览 AST 参数化补丁 Diff
npm run repocare -- scan . --diff --push

# 导出标准 SARIF 2.1.0 报告或复核双版对照基准索引
npm run repocare -- scan . --format sarif > repocare-security.sarif
npm run repocare -- verify public/evidence/benchmark-index.json --format github`,
    },
    drafts: {
      label: '5. 草稿互通与 CI 脚手架',
      hint: '拉取 Web 草稿箱中审阅好的模板/补丁到本地安全应用，或一键初始化仓库 CI 门禁与 Git 钩子。',
      code: `# 列出 Web 工作台待审草稿，预览差异后安全写入本地相对路径
npm run repocare -- drafts list
npm run repocare -- drafts pull <draft-id>
npm run repocare -- drafts pull <draft-id> --apply

# 一键初始化 .repocare.json、GitHub Actions 门禁与 Git pre-push 钩子（先 dry-run 预览）
npm run repocare -- init --ci github --hooks pre-push --config --dry-run`,
    },
    bridge: {
      label: '6. 双域工作树桥接',
      hint: '在本机 Git 仓库中逐步执行。先在工作台挂起 GitHub 或 Gitee Issue，检出建议分支并完成修改后，再推送待审草稿。',
      code: `# 将当前 Git 仓库同步至工作台的本地开发分区
repocare sync local .

# 查看远端挂起的 Issue 任务，在本机检出建议分支
repocare bridge status
repocare bridge checkout --apply

# 完成修改后，执行本机 AST 安全自检并将变更推送至远端草稿箱
repocare bridge push

# 在 Desktop 或浏览器中打开本地工作树安检舱
repocare open local`,
    },
  };

  const currentRecipe = recipes[activeRecipe];

  return (
    <section className="cli-panel" aria-label="CLI 生态与终端联动">
      <div className="cli-hero">
        <div className="cli-hero-top">
          <div className="cli-hero-title">
            <h2>
              <Terminal size={20} aria-hidden="true" />
              RepoCare CLI 生态与 Web 双向联动中心
            </h2>
            <p>
              在终端承接 GitHub 或 Gitee 的 Issue，在本地工作树完成修改与检查，再到 Web 或 Desktop 工作台审阅草稿和验证回执。
            </p>
          </div>
          <div className="cli-badges">
            <span className="cli-pill" data-tone="success">
              <ShieldCheck size={13} aria-hidden="true" /> SHA-256 令牌鉴权
            </span>
            <span className="cli-pill">
              <Workflow size={13} aria-hidden="true" /> SARIF 2.1.0 / GitHub Actions
            </span>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => void loadOverview()}
              disabled={loading}
            >
              <RefreshCw size={14} aria-hidden="true" /> 刷新状态
            </button>
          </div>
        </div>

        <div className="cli-stats-grid" role="list" aria-label="CLI 联动核心指标">
          <div className="cli-stat-box" role="listitem">
            <strong>{activeTokens.length}</strong>
            <span>有效 CLI 令牌</span>
            <small>服务端仅存 SHA-256 摘要</small>
          </div>
          <div className="cli-stat-box" role="listitem">
            <strong>{data?.events.length ?? 0}</strong>
            <span>最近联动事件</span>
            <small>体检 · 回执 · 扫描 · 草稿</small>
          </div>
          <div className="cli-stat-box" role="listitem">
            <strong>{data?.draftSummary.cliSyncedCount ?? 0}</strong>
            <span>CLI 同步草稿</span>
            <small>回归候选服务端硬阻断</small>
          </div>
          <div className="cli-stat-box" role="listitem">
            <strong>{data?.project?.fullName || '待连接'}</strong>
            <span>当前联动仓库</span>
            <small>{data?.project?.branch ? `分支 ${data.project.branch}` : '支持终端推送自动绑定'}</small>
          </div>
        </div>
        {(localProject || remoteProject || activeBridge) && (
          <section className="cli-event-row" aria-label="双域绑定摘要">
            {localProject && (
              <div className="cli-event-main">
                <div className="cli-event-top"><strong>本地工作树</strong></div>
                <p>{localProject.fullName} · {localProject.branch}</p>
                <p>{localProject.rootPath}</p>
              </div>
            )}
            {remoteProject && (
              <div className="cli-event-main">
                <div className="cli-event-top"><strong>远端仓库</strong></div>
                <p>{remoteProject.fullName}{remoteProject.branch && ` · ${remoteProject.branch}`}</p>
                <p>{remoteProject.repoUrl}</p>
              </div>
            )}
            {activeBridge && (
              <div className="cli-event-main">
                <div className="cli-event-top">
                  <strong>桥接任务</strong>
                  <span className="cli-pill">{activeBridge.status === 'promoted' ? '已转入草稿' : '进行中'}</span>
                </div>
                <p>
                  {activeBridge.direction === 'remote-to-local' ? '远端 → 本地' : '本地 → 远端'}
                  {' · '}{activeBridge.remoteFullName}{issueIdent != null && ` #${issueIdent}`}
                  {activeBridge.issueTitle && ` · ${activeBridge.issueTitle}`}
                </p>
                <p>建议分支 <code>{activeBridge.suggestedBranch}</code></p>
              </div>
            )}
          </section>
        )}
      </div>

      {(error || overviewError) && (
        <p className="sv-error" role="alert">
          {error || overviewError}
        </p>
      )}

      {desktopStatus && (
        <div className="cli-secret-banner" role="region" aria-label="RepoCare Desktop 本机免密桥接状态">
          <strong>
            ● RepoCare Desktop 原生守护已激活（<code>PID {desktopStatus.pid}</code> · 全局快捷键 {desktopStatus.shortcut} · 协议 {desktopStatus.protocol}）
          </strong>
          <p>
            本机终端已通过 <code>{desktopStatus.bridgePath}</code>（前缀 <code>{desktopStatus.tokenPrefix}</code>）实现零配置免密自动发现。执行一次 <code>npm link</code> 后在任意仓库目录输入 <code>repocare</code>（或在项目目录运行 <code>npm run repocare</code>）即可直接连入当前桌面工作区。
          </p>
        </div>
      )}

      {/* 1. 访问令牌签发与管理 */}
      <div className="cli-card">
        <div className="cli-card-head">
          <div>
            <h3>
              <KeyRound size={17} aria-hidden="true" />
              终端访问令牌（Bearer Token）
            </h3>
            <p>令牌绑定当前工作区会话，明文仅在签发时展示一次，可随时吊销。</p>
          </div>
        </div>

        <form className="cli-token-form" onSubmit={event => void handleCreateToken(event)}>
          <div className="cli-field">
            <label htmlFor="cli-token-label">终端标识名称</label>
            <input
              id="cli-token-label"
              type="text"
              maxLength={60}
              required
              value={label}
              onChange={event => setLabel(event.target.value)}
              placeholder="例如：个人开发机 / PR 门禁流水线"
            />
          </div>
          <div className="cli-field">
            <label htmlFor="cli-token-scope">权限范围</label>
            <select
              id="cli-token-scope"
              value={scopeMode}
              onChange={event => setScopeMode(event.target.value as 'full' | 'readonly')}
            >
              <option value="full">双向同步（read + sync）</option>
              <option value="readonly">只读查询与拉取（read）</option>
            </select>
          </div>
          <div className="cli-field">
            <label htmlFor="cli-token-exp">有效期</label>
            <select
              id="cli-token-exp"
              value={expiresDays}
              onChange={event => setExpiresDays(event.target.value)}
            >
              <option value="30">30 天</option>
              <option value="90">90 天</option>
              <option value="365">365 天</option>
            </select>
          </div>
          <button type="submit" className="button button-primary" disabled={creating || !label.trim()}>
            {creating ? '签发中…' : '签发 CLI 令牌'}
          </button>
        </form>

        {freshToken && (
          <div className="cli-secret-banner" role="status" aria-live="polite">
            <div className="cli-pre-wrap">
              <div className="cli-pre-head">
                <strong>已签发新令牌（请立即复制，刷新后不再显示明文）：</strong>
                <div className="cli-copy-actions">
                  <button
                    type="button"
                    className="button button-secondary"
                    onClick={() => void handleCopy('token', freshToken.plainToken, '已复制 CLI 访问令牌。')}
                  >
                    {copiedKey === 'token' ? <Check size={14} /> : <Copy size={14} />}
                    {copiedKey === 'token' ? '已复制' : '复制令牌'}
                  </button>
                  <button
                    type="button"
                    className="button button-primary"
                    onClick={() =>
                      void handleCopy(
                        'login-cmd',
                        `npm run repocare -- login --web-url ${origin} --token ${freshToken.plainToken}`,
                        '已复制终端一键登录命令。',
                      )
                    }
                  >
                    {copiedKey === 'login-cmd' ? <Check size={14} /> : <Terminal size={14} />}
                    复制登录命令
                  </button>
                </div>
              </div>
              <pre className="cli-pre cli-token-value"><code>{freshToken.plainToken}</code></pre>
            </div>
            <p>服务端数据库仅保存该令牌的 SHA-256 哈希值与前缀掩码，不会存储明文凭据。</p>
          </div>
        )}

        {activeTokens.length > 0 ? (
          <div className="cli-token-list" role="list" aria-label="已签发 CLI 令牌列表">
            {activeTokens.map(item => (
              <div className="cli-token-item" role="listitem" key={item.id}>
                <div className="cli-token-meta">
                  <strong>{item.label}</strong>
                  <code>{item.tokenPrefix}</code>
                  <span className="cli-pill">{item.scopes.join(' + ')}</span>
                  <small>
                    创建于 <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleDateString('zh-CN')}</time>
                    {item.lastUsedAt ? <> · 最近活跃 <time dateTime={item.lastUsedAt}>{new Date(item.lastUsedAt).toLocaleTimeString('zh-CN')}</time></> : ' · 尚未调用'}
                  </small>
                </div>
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={revokingId === item.id}
                  onClick={() => void handleRevoke(item.id)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {revokingId === item.id ? '正在吊销…' : '吊销'}
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="cli-empty">当前尚未签发 CLI 令牌。点击上方「签发 CLI 令牌」即可在本地终端连接本工作区。</p>
        )}
      </div>

      {/* 2. 交互式全生态命令生成器 */}
      <div className="cli-card">
        <div className="cli-card-head">
          <div>
            <h3>交互式命令与 CI 集成向导</h3>
            <p>{currentRecipe.hint}</p>
          </div>
        </div>

        <div className="cli-tabs" role="tablist" aria-label="CLI 常用联动场景">
          {(Object.keys(recipes) as RecipeId[]).map(id => (
            <button
              key={id}
              type="button"
              role="tab"
              className="cli-tab"
              aria-selected={activeRecipe === id}
              onClick={() => setActiveRecipe(id)}
            >
              {recipes[id].label}
            </button>
          ))}
        </div>

        <div className="cli-pre-wrap">
          <div className="cli-pre-head">
            <span>PowerShell / Bash 通用命令（支持全局 bin 或 npm run repocare）</span>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => void handleCopy(`recipe-${activeRecipe}`, currentRecipe.code, '已复制命令片段。')}
            >
              {copiedKey === `recipe-${activeRecipe}` ? <Check size={13} /> : <Copy size={13} />}
              {copiedKey === `recipe-${activeRecipe}` ? '已复制' : '复制命令'}
            </button>
          </div>
          <pre className="cli-pre">
            <code>{currentRecipe.code}</code>
          </pre>
        </div>
      </div>

      {/* 3. 实时同步动态流 */}
      <div className="cli-card">
        <div className="cli-card-head">
          <div>
            <h3>终端 ⇄ Web 实时联动记录</h3>
            <p>查看治理体检、双版同测试回执、AST 扫描和跨区草稿的同步记录。终端生成的回执仍需工作台复核。</p>
          </div>
          {data?.draftSummary.cliSyncedCount ? (
            <Link className="button button-secondary" href="/improvements">
              前往草稿与交付（{data.draftSummary.cliSyncedCount}） <ArrowRight size={14} />
            </Link>
          ) : null}
        </div>

        {data?.events && data.events.length > 0 ? (
          <div className="cli-events" role="list" aria-label="CLI 同步事件列表">
            {data.events.map(ev => (
              <div className="cli-event-row" role="listitem" key={ev.id}>
                <div className="cli-event-main">
                  <div className="cli-event-top">
                    <span className="cli-pill" data-tone={ev.tone === 'neutral' ? undefined : ev.tone}>
                      {KIND_LABELS[ev.kind] || ev.kind}
                    </span>
                    <strong>{ev.title}</strong>
                    {ev.commitSha && <code>{ev.commitSha.slice(0, 10)}</code>}
                    {ev.tokenLabel && <small>来自令牌：{ev.tokenLabel}</small>}
                  </div>
                  <p>{ev.summary}</p>
                </div>
                <div className="cli-event-actions">
                  {ev.auditRunId && (
                    <Link className="button button-secondary" href={`/audit?run=${encodeURIComponent(ev.auditRunId)}&tab=report`}>
                      查看体检报告 <ArrowRight size={13} />
                    </Link>
                  )}
                  {ev.draftIds && ev.draftIds.length > 0 && (
                    <Link className="button button-primary" href={`/improvements?draft=${encodeURIComponent(ev.draftIds[0])}`}>
                      审阅草稿（{ev.draftIds.length}） <ArrowRight size={13} />
                    </Link>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="cli-empty">
            暂无终端同步记录。签发令牌后运行 <code>npm run repocare -- audit . --push</code> 或 <code>run-pair --push</code>，结果将在此实时呈现。
          </p>
        )}
      </div>
    </section>
  );
}
