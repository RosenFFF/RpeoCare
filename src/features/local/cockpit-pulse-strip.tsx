'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronUp,
  CircleHelp,
  FlaskConical,
  GitBranch,
  Network,
  Plus,
  RefreshCw,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Users,
  Workflow,
} from 'lucide-react';
import type {
  LocalCockpitPulse,
  LocalGitActionInput,
  LocalGitOverview,
} from '@/contracts/zones';

const gateItemBadges = {
  blocker: { tone: 'error', label: '阻断' },
  needs_attention: { tone: 'warning', label: '关注' },
  pass: { tone: 'success', label: '通过' },
  unknown: { tone: 'neutral', label: '待定' },
};

export function BranchStashToolbar({
  overview,
  hasDirtyChanges,
  busy,
  onGitAction,
}: {
  overview: LocalGitOverview | null;
  hasDirtyChanges: boolean;
  busy: boolean;
  onGitAction: (input: LocalGitActionInput) => Promise<boolean>;
}) {
  const [branchOpen, setBranchOpen] = useState(false);
  const [stashOpen, setStashOpen] = useState(false);
  const [newBranch, setNewBranch] = useState('');
  const [stashNote, setStashNote] = useState('');
  const branchTriggerRef = useRef<HTMLButtonElement>(null);
  const stashTriggerRef = useRef<HTMLButtonElement>(null);
  const branchWrapRef = useRef<HTMLDivElement>(null);
  const stashWrapRef = useRef<HTMLDivElement>(null);
  const openDialogRef = useRef<HTMLDivElement>(null);
  const branchMenuId = useId();
  const stashMenuId = useId();

  useEffect(() => {
    if (!branchOpen && !stashOpen) return;
    const focusFrame = requestAnimationFrame(() => {
      openDialogRef.current?.querySelector<HTMLElement>('input:enabled, button:enabled')?.focus();
    });
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (branchOpen) {
        setBranchOpen(false);
        branchTriggerRef.current?.focus();
      } else if (stashOpen) {
        setStashOpen(false);
        stashTriggerRef.current?.focus();
      }
    }
    function handlePointerDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (branchOpen && target && !branchWrapRef.current?.contains(target)) {
        setBranchOpen(false);
      }
      if (stashOpen && target && !stashWrapRef.current?.contains(target)) {
        setStashOpen(false);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('mousedown', handlePointerDown);
    return () => {
      cancelAnimationFrame(focusFrame);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('mousedown', handlePointerDown);
    };
  }, [branchOpen, stashOpen]);

  if (!overview) return null;

  const stashes = overview.stashes;

  async function handleCreateBranch(event: React.FormEvent) {
    event.preventDefault();
    const clean = newBranch.trim();
    if (!clean || busy) return;
    const ok = await onGitAction({ action: 'create-branch', branch: clean, checkout: true });
    if (ok) {
      setNewBranch('');
      setBranchOpen(false);
      branchTriggerRef.current?.focus();
    }
  }

  async function handleSwitchBranch(name: string) {
    if (busy || name === overview?.currentBranch) return;
    const ok = await onGitAction({ action: 'switch-branch', branch: name });
    if (ok) {
      setBranchOpen(false);
      branchTriggerRef.current?.focus();
    }
  }

  async function handlePushStash(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !hasDirtyChanges) return;
    const ok = await onGitAction({
      action: 'stash-push',
      message: stashNote.trim() || undefined,
      includeUntracked: true,
    });
    if (ok) {
      setStashNote('');
      setStashOpen(false);
      stashTriggerRef.current?.focus();
    }
  }

  async function handlePopStash(index: number) {
    if (busy) return;
    const ok = await onGitAction({ action: 'stash-pop', index });
    if (ok) {
      setStashOpen(false);
      stashTriggerRef.current?.focus();
    }
  }

  return (
    <div className="lcw-git-bar" role="toolbar" aria-label="受控分支与贮藏敏捷栏">
      <div className="lcw-popover-anchor" ref={branchWrapRef}>
        <button
          ref={branchTriggerRef}
          type="button"
          className="lcw-btn lcw-small lcw-branch-trigger"
          aria-expanded={branchOpen}
          aria-controls={branchOpen ? branchMenuId : undefined}
          disabled={busy}
          onClick={() => {
            setStashOpen(false);
            setBranchOpen(prev => !prev);
          }}
        >
          <GitBranch size={13} aria-hidden="true" />
          <span>分支：<strong>{overview.currentBranch || 'HEAD'}</strong></span>
          <span className="lcw-pill-num">{overview.branches.length}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>

        {branchOpen && (
          <div id={branchMenuId} ref={openDialogRef} className="lcw-popover" role="dialog" aria-label="本地分支切换与新建">
            <form className="lcw-popover-form" onSubmit={handleCreateBranch}>
              <input
                value={newBranch}
                onChange={e => setNewBranch(e.target.value)}
                placeholder="新建并切换分支，如 feat/local-cockpit"
                aria-label="新分支名称"
                maxLength={100}
                disabled={busy}
              />
              <button type="submit" className="lcw-btn lcw-small lcw-primary" disabled={busy || !newBranch.trim()}>
                <Plus size={13} aria-hidden="true" />新建切换
              </button>
            </form>
            <ul className="lcw-branch-list" aria-label="本地分支列表">
              {overview.branches.map(item => (
                <li key={item.name}>
                  <button
                    type="button"
                    className="lcw-branch-item"
                    data-current={item.current}
                    disabled={busy || item.current}
                    onClick={() => void handleSwitchBranch(item.name)}
                  >
                    <span className="lcw-branch-item-top">
                      <strong>{item.name}</strong>
                      {item.current ? (
                        <span className="lcw-badge" data-tone="success"><Check size={11} aria-hidden="true" />当前</span>
                      ) : (
                        <span className="lcw-branch-sha">{item.shortSha}</span>
                      )}
                    </span>
                    {item.subject && <small>{item.subject}</small>}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="lcw-popover-anchor" ref={stashWrapRef}>
        <button
          ref={stashTriggerRef}
          type="button"
          className="lcw-btn lcw-small"
          aria-expanded={stashOpen}
          aria-controls={stashOpen ? stashMenuId : undefined}
          disabled={busy || (!hasDirtyChanges && stashes.length === 0)}
          title={!hasDirtyChanges && stashes.length === 0 ? '当前无未提交修改且贮藏栈为空' : '临时贮藏未提交改动或恢复已有贮藏'}
          onClick={() => {
            setBranchOpen(false);
            setStashOpen(prev => !prev);
          }}
        >
          <Archive size={13} aria-hidden="true" />
          <span>临时贮藏 (Stash)</span>
          {stashes.length > 0 && <span className="lcw-pill-num">{stashes.length}</span>}
          <ChevronDown size={13} aria-hidden="true" />
        </button>

        {stashOpen && (
          <div id={stashMenuId} ref={openDialogRef} className="lcw-popover" data-align="end" role="dialog" aria-label="本地 Git Stash 贮藏管理">
            {hasDirtyChanges && (
              <form className="lcw-popover-form" onSubmit={handlePushStash}>
                <input
                  value={stashNote}
                  onChange={e => setStashNote(e.target.value)}
                  placeholder="贮藏备注（选填，含未跟踪文件）"
                  aria-label="贮藏备注"
                  maxLength={100}
                  disabled={busy}
                />
                <button type="submit" className="lcw-btn lcw-small lcw-primary" disabled={busy}>
                  <Archive size={13} aria-hidden="true" />一键贮藏
                </button>
              </form>
            )}
            {stashes.length === 0 ? (
              <p className="lcw-popover-empty">当前贮藏栈为空。切分支前若有未完成修改可在此一键贮藏。</p>
            ) : (
              <ul className="lcw-branch-list" aria-label="已保存的贮藏条目">
                {stashes.map(entry => (
                  <li key={entry.ref} className="lcw-stash-row">
                    <div className="lcw-stash-meta">
                      <strong>{entry.ref}{entry.branch ? ` · ${entry.branch}` : ''}</strong>
                      <small>{entry.message}</small>
                    </div>
                    <button
                      type="button"
                      className="lcw-btn lcw-small"
                      disabled={busy}
                      onClick={() => void handlePopStash(entry.index)}
                    >
                      <ArchiveRestore size={13} aria-hidden="true" />弹出恢复
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {!overview.identity.configured && (
        <span className="lcw-badge" data-tone="warning" title="执行本地 Commit 前需配置 git config user.name 与 user.email">
          Git 提交身份待配置
        </span>
      )}
    </div>
  );
}

export function CockpitPulseStrip({
  pulse,
  pulseFailed,
  pulseLoading,
  onRetryPulse,
  resyncing,
  onResyncIndex,
  onFocusFile,
  onApplyRecommendedTests,
  onApplyCiCommands,
}: {
  pulse: LocalCockpitPulse | null;
  pulseFailed?: boolean;
  pulseLoading?: boolean;
  onRetryPulse?: () => void;
  resyncing: boolean;
  onResyncIndex: () => void;
  onFocusFile: (path: string) => void;
  onApplyRecommendedTests?: (testFiles: string[]) => void;
  onApplyCiCommands?: (commands: string[]) => void;
}) {
  const gate = pulse?.engineeringGate;
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();

  if (!pulse || !gate) {
    if (pulseFailed) {
      return (
        <div className="lcw-notice" data-tone="error" role="alert">
          <ShieldAlert size={14} aria-hidden="true" />
          提交前工程门禁状态读取失败（门禁未知），已暂停本地提交
          <button type="button" className="lcw-btn lcw-small" disabled={pulseLoading || !onRetryPulse} onClick={onRetryPulse}>
            重试读取门禁
          </button>
        </div>
      );
    }
    return pulseLoading ? <div className="lcw-notice" role="status">正在读取提交前工程门禁…</div> : null;
  }

  const blast = pulse.blastRadius;
  const detailsOpen = expanded || gate.blockerCount > 0;
  const unknownCount = gate.items.filter(item => item.status === 'unknown').length;
  const allPassed = gate.readyForPr && gate.blockerCount === 0 && gate.attentionCount === 0
    && unknownCount === 0 && gate.passCount === gate.items.length;
  const tone = gate.blockerCount > 0 ? 'error' : gate.attentionCount > 0 ? 'warning' : allPassed ? 'success' : 'neutral';

  return (
    <section className="lcw-card lcw-pulse-strip" data-tone={tone} aria-label="提交前工程门禁与改动影响面脉冲">
      <div className="lcw-pulse-main">
        <div className="lcw-pulse-status">
          <span className="lcw-badge" data-tone={tone}>
            {gate.blockerCount > 0 ? (
              <><ShieldAlert size={13} aria-hidden="true" />{gate.blockerCount} 项门禁阻断</>
            ) : gate.attentionCount > 0 ? (
              <><AlertTriangle size={13} aria-hidden="true" />{gate.attentionCount} 项工程关注</>
            ) : allPassed ? (
              <><ShieldCheck size={13} aria-hidden="true" />{gate.passCount}/{gate.items.length} 提交前门禁通过</>
            ) : (
              <><CircleHelp size={13} aria-hidden="true" />{unknownCount > 0 ? `${unknownCount} 项门禁待定` : '提交前门禁待定'}</>
            )}
          </span>
          <span className="lcw-pulse-summary">
            通过 {gate.passCount} / {gate.items.length} 项（含冲突标记、硬编码密钥、敏感文件、锁文件、大体积与开源许可证兼容守卫）
          </span>
        </div>

        {pulse.contributionContract && (
          <div className="lcw-contract-pills" aria-label="开源社区准入合同摘要">
            {pulse.contributionContract.repoLicense && (
              <span className="lcw-badge" title={`检测自 ${pulse.contributionContract.repoLicense.file}`}>
                <Scale size={11} aria-hidden="true" />
                {pulse.contributionContract.repoLicense.spdx}
              </span>
            )}
            {pulse.contributionContract.dcoRequired && (
              <span className="lcw-badge" data-tone="warning" title={`要求 Signed-off-by（来源：${pulse.contributionContract.dcoSource || 'CONTRIBUTING.md'}）`}>
                需 DCO 签章
              </span>
            )}
            {pulse.contributionContract.codeowners && pulse.contributionContract.codeowners.matchedOwners.length > 0 && (
              <span
                className="lcw-badge"
                title={`匹配自 ${pulse.contributionContract.codeowners.path}`}
              >
                <Users size={11} aria-hidden="true" />
                审阅人：{pulse.contributionContract.codeowners.matchedOwners.slice(0, 3).map(o => o.owner).join(' ')}
              </span>
            )}
            {pulse.contributionContract.ciCandidateCommands.length > 0 && onApplyCiCommands && (
              <button
                type="button"
                className="lcw-btn lcw-small"
                onClick={() => onApplyCiCommands(pulse.contributionContract!.ciCandidateCommands.map(c => c.command))}
                title={`已从 ${pulse.contributionContract.ciWorkflows.map(w => w.file).join(', ')} 抽取白名单测试命令`}
              >
                <Workflow size={12} aria-hidden="true" />
                填入 {pulse.contributionContract.ciCandidateCommands.length} 条 CI 同款测试
              </button>
            )}
          </div>
        )}

        {blast && (
          <div className="lcw-pulse-blast">
            <span className="lcw-badge" data-tone={blast.riskLevel === 'critical' ? 'error' : blast.riskLevel === 'moderate' ? 'warning' : 'success'}>
              <Network size={12} aria-hidden="true" />
              波及 {blast.directDependents.length + blast.transitiveDependents.length} 模块
              {blast.affectedEndpoints.length > 0 ? ` · ${blast.affectedEndpoints.length} 接口` : ''}
            </span>
            {blast.recommendedTestFiles.length > 0 && onApplyRecommendedTests && (
              <button
                type="button"
                className="lcw-btn lcw-small"
                onClick={() => onApplyRecommendedTests(blast.recommendedTestFiles)}
                title={`推荐回归测试：${blast.recommendedTestFiles.join(', ')}`}
              >
                <FlaskConical size={12} aria-hidden="true" />
                填入 {blast.recommendedTestFiles.length} 个关联测试
              </button>
            )}
          </div>
        )}

        <div className="lcw-pulse-actions">
          {pulse.indexFreshness.stale && (
            <button
              type="button"
              className="lcw-btn lcw-small"
              disabled={resyncing}
              onClick={onResyncIndex}
              title="当前工作树或提交较上次代码台快照已有更新，点击重新同步最新磁盘源码至 RAG 与架构引擎"
            >
              <RefreshCw size={12} aria-hidden="true" />
              {resyncing ? '正在同步索引…' : '同步代码台索引'}
            </button>
          )}
          <button
            type="button"
            className="lcw-btn lcw-small lcw-plain"
            aria-expanded={detailsOpen}
            aria-controls={panelId}
            onClick={() => setExpanded(prev => !prev)}
          >
            {detailsOpen ? <><ChevronUp size={13} aria-hidden="true" />收起门禁明细</> : <><ChevronDown size={13} aria-hidden="true" />查看 {gate.items.length} 项门禁</>}
          </button>
        </div>
      </div>

      {detailsOpen && (
        <div id={panelId} className="lcw-pulse-grid">
          {gate.items.map(item => {
            const badge = gateItemBadges[item.status] ?? gateItemBadges.unknown;
            return (
              <div key={item.id} className="lcw-gate-cell" data-status={item.status}>
                <div className="lcw-gate-cell-head">
                  <strong>{item.title}</strong>
                  <span className="lcw-badge" data-tone={badge.tone}>{badge.label}</span>
                </div>
                <p>{item.summary}</p>
                {item.suggestion && <small className="lcw-gate-tip">建议：{item.suggestion}</small>}
                {item.affectedPaths.length > 0 && (
                  <div className="lcw-gate-paths">
                    {item.affectedPaths.slice(0, 4).map(filePath => (
                      <button
                        key={filePath}
                        type="button"
                        className="lcw-path-chip"
                        onClick={() => onFocusFile(filePath)}
                      >
                        <code>{filePath}</code>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          <div className="lcw-pulse-foot">
            <span>完整 8 项开源社区文档与治理规则可前往本地合规体检生成文件草稿。</span>
            <Link href="/audit?zone=local" className="lcw-link-btn">打开完整本地合规体检 →</Link>
          </div>
        </div>
      )}
    </section>
  );
}
