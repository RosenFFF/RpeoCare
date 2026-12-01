'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  Copy,
  Cpu,
  Download,
  FileCheck2,
  GitCommitHorizontal,
  GitPullRequest,
  Layers,
  ShieldAlert,
  Wand2,
} from 'lucide-react';
import { BRIDGE_MAX_FILES } from '@/contracts/cli-bridge';
import type {
  LocalCommitDraftInput,
  LocalCommitDraftResult,
  LocalCommitSplitGroup,
  LocalCommitSplitPlan,
  LocalContributionContract,
  LocalGitActionInput,
  LocalGitIdentityStatus,
  LocalPairedVerificationRecord,
  LocalWorkingTreeSnapshot,
  PromoteLocalChangesInput,
  WorkspaceBridgeTask,
} from '@/contracts/zones';
import { api } from '@/features/workbench/client';

const AI_API = '/api/workbench/local/ai';
const REMOTE_BATCH_LIMIT = 8;

const commitTypes: Array<{ value: NonNullable<LocalCommitDraftInput['preferredType']>; label: string }> = [
  { value: 'auto', label: '自动推断' },
  { value: 'feat', label: 'feat 新特性' },
  { value: 'fix', label: 'fix 缺陷修复' },
  { value: 'refactor', label: 'refactor 重构' },
  { value: 'docs', label: 'docs 文档' },
  { value: 'test', label: 'test 测试' },
  { value: 'chore', label: 'chore 工程' },
];

export function DeliveryCockpit({
  tree,
  selectedPaths,
  task,
  contributionContract,
  matchingVerify,
  verifyFingerprintMatched = matchingVerify?.matchesCurrentWorktree,
  blockingRegressedVerify,
  gateBlocked,
  gateUnknown,
  identity,
  reviewHref,
  busy,
  loading,
  error,
  copy,
  onSelectPaths,
  onOpenProvenance,
  onGitAction,
  onPromote,
  onExportPatch,
  onNotify,
  onCommittedSwitchTimeline,
}: {
  tree: LocalWorkingTreeSnapshot;
  selectedPaths: string[];
  task?: WorkspaceBridgeTask;
  contributionContract?: LocalContributionContract;
  matchingVerify: LocalPairedVerificationRecord | null;
  verifyFingerprintMatched?: boolean;
  blockingRegressedVerify?: LocalPairedVerificationRecord | null;
  gateBlocked: boolean;
  gateUnknown?: boolean;
  identity?: LocalGitIdentityStatus;
  reviewHref?: string;
  busy: boolean;
  loading: boolean;
  error: string;
  copy: (value: string, label: string) => void;
  onSelectPaths?: (paths: string[]) => void;
  onOpenProvenance?: () => void;
  onGitAction: (input: LocalGitActionInput) => Promise<boolean>;
  onPromote: (input: PromoteLocalChangesInput) => Promise<boolean>;
  onExportPatch: (paths?: string[]) => void;
  onNotify: (message: string, tone?: 'success' | 'error') => void;
  onCommittedSwitchTimeline?: () => void;
}) {
  const tabBaseId = useId();
  const [mode, setMode] = useState<'commit' | 'bridge'>('commit');
  const commitTabRef = useRef<HTMLButtonElement>(null);
  const bridgeTabRef = useRef<HTMLButtonElement>(null);

  // 轨道 A：本地智能 Git Commit 状态
  const [preferredType, setPreferredType] = useState<NonNullable<LocalCommitDraftInput['preferredType']>>('auto');
  const [messageInput, setMessageInput] = useState('');
  const [draftMeta, setDraftMeta] = useState<(LocalCommitDraftResult & { verificationId?: string }) | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [attachIssue, setAttachIssue] = useState(true);
  const [attachVerify, setAttachVerify] = useState(true);
  const [signoff, setSignoff] = useState(Boolean(contributionContract?.dcoRequired));
  const [splitting, setSplitting] = useState(false);
  const [splitPlan, setSplitPlan] = useState<LocalCommitSplitPlan | null>(null);

  useEffect(() => {
    if (contributionContract?.dcoRequired) {
      setSignoff(true);
    }
  }, [contributionContract?.dcoRequired]);

  // 轨道 B：远端桥接草稿状态
  const [titlePrefix, setTitlePrefix] = useState('');
  const [targetInput, setTargetInput] = useState('');

  const stagedFiles = tree.files.filter(f => f.staged);
  const commitScopePaths = selectedPaths.length > 0 ? selectedPaths : undefined;
  const commitReadyCount = selectedPaths.length > 0 ? selectedPaths.length : stagedFiles.length;

  const target = tree.workspace.detectedRemoteUrl || targetInput.trim();
  const activeRegressedVerify = blockingRegressedVerify ?? (matchingVerify?.regressed ? matchingVerify : null);
  const verifyRegressed = Boolean(activeRegressedVerify);
  const commitBlocked = gateBlocked || Boolean(gateUnknown) || verifyRegressed;
  const verifyEligibleForAttach = Boolean(
    matchingVerify && !matchingVerify.regressed && verifyFingerprintMatched !== false &&
    (matchingVerify.verdict === 'improved' || matchingVerify.verdict === 'regression-clean'),
  );
  const localVerificationId = verifyEligibleForAttach && attachVerify ? matchingVerify?.id : undefined;
  const attachmentHint = verifyFingerprintMatched === false
    ? '（工作树代码已在验证后变动，指纹已过期，无法附带回执）'
    : !verifyEligibleForAttach ? '（仅改善或无回归的验证回执可附带）' : '';
  // 回执失效或取消勾选后，同时移除草稿自动生成的验证尾注，保留其余手写说明。
  const generatedTrailer = draftMeta?.attachedVerificationSummary;
  const commitMessage = generatedTrailer && (!localVerificationId || localVerificationId !== draftMeta?.verificationId)
    ? messageInput.split(/\r?\n/).filter(line => line.trim() !== generatedTrailer).join('\n')
    : messageInput;
  const identityConfigured = identity?.configured !== false;

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    let nextMode: typeof mode;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        nextMode = event.target === commitTabRef.current ? 'bridge' : 'commit';
        break;
      case 'Home':
        nextMode = 'commit';
        break;
      case 'End':
        nextMode = 'bridge';
        break;
      default:
        return;
    }
    event.preventDefault();
    setMode(nextMode);
    (nextMode === 'commit' ? commitTabRef : bridgeTabRef).current?.focus();
  }

  async function handleComposeCommitDraft() {
    if (drafting || tree.clean) return;
    setDrafting(true);
    try {
      const payload: LocalCommitDraftInput = {
        paths: selectedPaths.length > 0 ? selectedPaths : undefined,
        preferredType,
        attachIssue,
        localVerificationId,
        signoff,
      };
      const { draft } = await api<{ draft: LocalCommitDraftResult }>(AI_API, {
        action: 'draft-commit',
        ...payload,
      });
      setDraftMeta({ ...draft, verificationId: localVerificationId });
      setMessageInput(draft.fullMessage);
      onNotify(
        `已结合仓库开源规范生成提交说明（${draft.engineMode === 'ai-model' ? draft.modelLabel || 'AI 模型' : '确定性规则启发式合成'}）。${draft.verificationSkippedReason ?? ''}`,
        'success',
      );
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : '生成提交说明失败。', 'error');
    } finally {
      setDrafting(false);
    }
  }

  async function handlePlanCommitSplits() {
    if (splitting || tree.clean) return;
    setSplitting(true);
    try {
      const { splitPlan: plan } = await api<{ splitPlan: LocalCommitSplitPlan }>(AI_API, {
        action: 'plan-commit-splits',
      });
      setSplitPlan(plan);
      onNotify(
        `已将 ${plan.totalFiles} 个改动文件规划为 ${plan.groups.length} 个原子提交组（${plan.engineMode === 'ai-model' ? plan.modelLabel || 'AI 聚类' : '依赖与模块边界聚类'}）。`,
        'success',
      );
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : '规划原子提交拆分失败。', 'error');
    } finally {
      setSplitting(false);
    }
  }

  function handleLoadSplitGroup(group: LocalCommitSplitGroup) {
    onSelectPaths?.(group.paths);
    setMessageInput(group.suggestedMessage);
    setDraftMeta(null);
    onNotify(`已勾选「${group.title}」对应的 ${group.paths.length} 个文件并载入推荐提交说明。`, 'success');
  }

  async function handleLocalCommit(event: React.FormEvent) {
    event.preventDefault();
    const cleanMsg = commitMessage.trim();
    if (busy || loading || !cleanMsg || commitBlocked || !identityConfigured) return;
    if (commitReadyCount === 0) {
      onNotify('请先在上方暂存要提交的文件，或在左侧勾选本次要一并暂存提交的文件。', 'error');
      return;
    }
    const ok = await onGitAction({
      action: 'commit',
      message: cleanMsg,
      paths: commitScopePaths,
      localVerificationId,
      signoff,
    });
    if (ok) {
      setMessageInput('');
      setDraftMeta(null);
      setSplitPlan(null);
      onCommittedSwitchTimeline?.();
    }
  }

  async function handleRemotePromote(event: React.FormEvent) {
    event.preventDefault();
    if (busy || loading || !!error || !selectedPaths.length || !target || verifyRegressed) return;
    await onPromote({
      paths: selectedPaths,
      targetRepoUrl: target,
      titlePrefix: titlePrefix.trim() || undefined,
      bridgeTaskId: task?.id,
      localVerificationId,
    });
  }

  const batchCount = selectedPaths.length > 0 ? Math.ceil(selectedPaths.length / REMOTE_BATCH_LIMIT) : 0;

  return (
    <section className="lcw-card lcw-delivery lcw-delivery-cockpit" aria-label="双轨收尾交付舱">
      <div className="lcw-tabs lcw-delivery-tabs" role="tablist" aria-label="收尾交付方式" onKeyDown={handleTabKeyDown}>
        <button
          type="button"
          role="tab"
          id={`${tabBaseId}-commit`}
          aria-controls={`${tabBaseId}-panel-commit`}
          aria-selected={mode === 'commit'}
          ref={commitTabRef}
          tabIndex={mode === 'commit' ? 0 : -1}
          onClick={() => setMode('commit')}
        >
          <GitCommitHorizontal size={15} aria-hidden="true" />
          <span>轨道 A · 本地受控 Git Commit</span>
          {commitReadyCount > 0 && <span className="lcw-pill-num">{commitReadyCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          id={`${tabBaseId}-bridge`}
          aria-controls={`${tabBaseId}-panel-bridge`}
          aria-selected={mode === 'bridge'}
          ref={bridgeTabRef}
          tabIndex={mode === 'bridge' ? 0 : -1}
          onClick={() => setMode('bridge')}
        >
          <GitPullRequest size={15} aria-hidden="true" />
          <span>轨道 B · 原子批次转远端 PR 草稿 / 导出 .patch</span>
          {selectedPaths.length > 0 && <span className="lcw-pill-num">{selectedPaths.length}</span>}
        </button>
      </div>

      {verifyRegressed && (
        <p className="lcw-notice" data-tone="error" role="alert">
          <ShieldAlert size={14} aria-hidden="true" />
          当前工作树的双版同测试对照发现回归，已阻断本地提交和远端推送。
        </p>
      )}

      <div id={`${tabBaseId}-panel-commit`} role="tabpanel" aria-labelledby={`${tabBaseId}-commit`} hidden={mode !== 'commit'}>
        <form
          className="lcw-commit-composer"
          onSubmit={handleLocalCommit}
        >
          <div className="lcw-composer-toolbar">
            <div className="lcw-composer-types" role="group" aria-label="Conventional Commit 类型偏好">
              {commitTypes.map(item => (
                <button
                  key={item.value}
                  type="button"
                  className="lcw-type-chip"
                  aria-pressed={preferredType === item.value}
                  disabled={drafting || busy || tree.clean}
                  onClick={() => setPreferredType(item.value)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <div className="lcw-composer-btn-group">
              {tree.files.filter(f => f.bridgeable).length >= 2 && (
                <button
                  type="button"
                  className="lcw-btn lcw-small"
                  disabled={splitting || busy || tree.clean}
                  onClick={() => void handlePlanCommitSplits()}
                >
                  <Layers size={13} aria-hidden="true" />
                  {splitting ? '正在拆分原子提交…' : '智能拆分原子提交'}
                </button>
              )}
              {onOpenProvenance && !tree.clean && (
                <button
                  type="button"
                  className="lcw-btn lcw-small"
                  disabled={busy}
                  onClick={onOpenProvenance}
                >
                  <FileCheck2 size={13} aria-hidden="true" />
                  PR 模板 &amp; 溯源单
                </button>
              )}
              <button
                type="button"
                className="lcw-btn lcw-small"
                disabled={drafting || busy || tree.clean}
                onClick={() => void handleComposeCommitDraft()}
              >
                <Wand2 size={13} aria-hidden="true" />
                {drafting ? '正在提取仓库规范并起草…' : '智能 / 规则起草规范 Commit'}
              </button>
            </div>
          </div>

          {splitPlan && splitPlan.groups.length > 0 && (
            <div className="lcw-split-plan" role="region" aria-label="原子提交拆分建议">
              <div className="lcw-split-plan-head">
                <strong><Layers size={13} aria-hidden="true" />建议拆分为 {splitPlan.groups.length} 个原子提交（共 {splitPlan.totalFiles} 个文件）</strong>
                <button type="button" className="lcw-link-btn" onClick={() => setSplitPlan(null)}>收起拆分建议</button>
              </div>
              <ul className="lcw-split-groups">
                {splitPlan.groups.map(group => (
                  <li key={group.id} className="lcw-split-group">
                    <div className="lcw-split-group-top">
                      <span className="lcw-badge">{group.commitType}({group.scope})</span>
                      <strong>{group.title}</strong>
                      <small>{group.paths.length} 个文件</small>
                      <button
                        type="button"
                        className="lcw-btn lcw-small lcw-primary"
                        onClick={() => handleLoadSplitGroup(group)}
                      >
                        载入此组文件与说明
                      </button>
                    </div>
                    <p>{group.rationale}</p>
                    <div className="lcw-split-paths">
                      {group.paths.map(p => <code key={p}>{p}</code>)}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {draftMeta && draftMeta.detectedConventions.length > 0 && (
            <div className="lcw-conventions-bar" aria-label="已识别的仓库开源提交规范">
              <span className="lcw-badge">
                <Cpu size={11} aria-hidden="true" />
                {draftMeta.engineMode === 'ai-model' ? draftMeta.modelLabel || '模型生成' : '仓库约定启发式合成'}
              </span>
              {draftMeta.detectedConventions.map((conv, idx) => (
                <span key={idx} className="lcw-convention-tag">{conv}</span>
              ))}
            </div>
          )}

          <label className="lcw-field">
            <span>
              提交说明（遵循 Conventional Commits；
              {selectedPaths.length > 0
                ? `将提交左侧已勾选的 ${selectedPaths.length} 个文件`
                : stagedFiles.length > 0
                  ? `将提交当前已暂存的 ${stagedFiles.length} 个文件`
                  : '请先暂存或在左侧勾选要提交的文件'}
              ）
            </span>
            <textarea
              className="lcw-verify-textarea lcw-commit-textarea"
              rows={4}
              value={commitMessage}
              onChange={e => setMessageInput(e.target.value)}
              placeholder={tree.clean ? '当前工作树干净，产生改动后可一键生成规范提交说明…' : '例如 fix(local): 修复未跟踪文件还原时的边界校验\n\n- 补充符号链接阻断检查\n- Refs #42'}
              disabled={busy || tree.clean}
            />
          </label>

          <div className="lcw-composer-checks">
            <label className="lcw-inline-check">
              <input
                type="checkbox"
                checked={signoff}
                onChange={e => setSignoff(e.target.checked)}
                disabled={busy}
              />
              <span>
                附带 DCO 签章（<code>Signed-off-by</code>）
                {contributionContract?.dcoRequired ? ' · 仓库要求' : ''}
              </span>
            </label>
            {task && (
              <label className="lcw-inline-check">
                <input
                  type="checkbox"
                  checked={attachIssue}
                  onChange={e => setAttachIssue(e.target.checked)}
                  disabled={busy}
                />
                <span>起草时自动关联挂起 Issue（#{task.externalIssueIdent || task.issueNumber}）</span>
              </label>
            )}
            {matchingVerify && (
              <label className="lcw-inline-check">
                <input
                  type="checkbox"
                  checked={verifyEligibleForAttach && attachVerify}
                  onChange={e => setAttachVerify(e.target.checked)}
                  disabled={busy || !verifyEligibleForAttach}
                />
                <span>
                  附带真实双版测试回执（{matchingVerify.verdictTitle}）
                  {attachmentHint}
                </span>
              </label>
            )}
          </div>

          {!identityConfigured && (
            <div className="lcw-notice" data-tone="warning">
              <span>本机 Git 尚未配置提交者身份（<code>user.name</code> / <code>user.email</code>），无法直接创建 Commit。</span>
              <button
                type="button"
                className="lcw-btn lcw-small"
                onClick={() => copy('git config --global user.name "Your Name" && git config --global user.email "you@example.com"', 'Git 身份配置命令')}
              >
                <Copy size={12} aria-hidden="true" />复制配置命令
              </button>
            </div>
          )}

          {gateBlocked && (
            <p className="lcw-notice" data-tone="error" role="alert">
              <ShieldAlert size={14} aria-hidden="true" />
              上方「提交前工程门禁」检出高危阻断项（如合并冲突标记、敏感文件或密钥泄露），请先处理后再提交！
            </p>
          )}

          {gateUnknown && (
            <p className="lcw-notice" data-tone="error" role="alert">
              <ShieldAlert size={14} aria-hidden="true" />
              提交前工程门禁状态未知（读取失败），请刷新门禁后再提交。
            </p>
          )}

          <div className="lcw-deliver-foot">
            <p>
              {identity?.configured
                ? `提交身份：${identity.userName} <${identity.userEmail}> · 强制旁路仓库不可信 Hooks (--no-verify)`
                : '全程使用受控无 Shell 执行器，强制隔离不可信 Git Hooks。'}
            </p>
            {commitMessage.trim() && (
              <button
                type="button"
                className="lcw-btn"
                onClick={() => copy(`git commit -m ${JSON.stringify(commitMessage.trim())}`, 'git commit 命令')}
              >
                <Copy size={14} aria-hidden="true" />复制 Commit 命令
              </button>
            )}
            <button
              type="submit"
              className="lcw-btn lcw-primary"
              disabled={
                busy ||
                loading ||
                tree.clean ||
                !commitMessage.trim() ||
                commitReadyCount === 0 ||
                commitBlocked ||
                !identityConfigured
              }
            >
              <Check size={15} aria-hidden="true" />
              {commitBlocked ? '门禁或回归阻断中' : `安全提交至本地分支 (${tree.workspace.branch || 'HEAD'})`}
            </button>
          </div>
        </form>
      </div>
      <div id={`${tabBaseId}-panel-bridge`} role="tabpanel" aria-labelledby={`${tabBaseId}-bridge`} hidden={mode !== 'bridge'}>
        <form
          className="lcw-bridge-composer"
          onSubmit={handleRemotePromote}
        >
          <div className="lcw-section-head">
            <div>
              <h3>跨区桥接至远端草稿箱（支持整批联合创建单个 Draft PR）</h3>
              <span className="lcw-count" aria-live="polite">已选 {selectedPaths.length} / {BRIDGE_MAX_FILES} 文件</span>
              {batchCount > 1 && (
                <span className="lcw-badge" data-tone="warning">将自动拆为 {batchCount} 个原子 PR 批次（每批 ≤8 文件）</span>
              )}
            </div>
          </div>

          <div className="lcw-fields">
            <label className="lcw-field">
              <span>原子批次草稿标题前缀（选填）</span>
              <input
                value={titlePrefix}
                onChange={event => setTitlePrefix(event.target.value)}
                placeholder={task?.issueNumber ? `fix: Issue #${task.externalIssueIdent || task.issueNumber}` : '本地变更'}
                disabled={busy}
              />
            </label>
            {tree.workspace.detectedRemoteUrl ? (
              <div className="lcw-field">
                <span>目标远端仓库</span>
                <code className="lcw-target">{target}</code>
              </div>
            ) : (
              <label className="lcw-field">
                <span>目标 GitHub / Gitee 仓库 URL（仅推送远端草稿时必填，纯离线可直接导出 .patch）</span>
                <input
                  type="url"
                  value={targetInput}
                  onChange={event => setTargetInput(event.target.value)}
                  required
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://github.com/owner/repo 或 https://gitee.com/owner/repo"
                  disabled={busy}
                />
              </label>
            )}
          </div>

          {matchingVerify && (
            <label className="lcw-attach-verify">
              <input
                type="checkbox"
                checked={verifyEligibleForAttach && attachVerify}
                onChange={e => setAttachVerify(e.target.checked)}
                disabled={busy || !verifyEligibleForAttach}
              />
              <span>
                附带最近一次本机双版同测试对照回执（结论：<strong>{matchingVerify.verdictTitle}</strong>）
                {attachmentHint}
              </span>
            </label>
          )}

          <div className="lcw-deliver-foot">
            <p>
              {selectedPaths.length > 0 && selectedPaths.length <= REMOTE_BATCH_LIMIT
                ? `所选 ${selectedPaths.length} 个文件将绑定同一原子批次 ID，前往草稿箱可一键联合发布为单个 Draft PR。`
                : '作为带本地增量静态安检评分的受控草稿转入远端，未经真实执行绝不伪造验证通过状态。'}
            </p>
            {onOpenProvenance && !tree.clean && (
              <button
                type="button"
                className="lcw-btn"
                disabled={busy || loading}
                onClick={onOpenProvenance}
              >
                <FileCheck2 size={15} aria-hidden="true" />
                PR 模板描述 &amp; AI 可信溯源单
              </button>
            )}
            {!tree.clean && (
              <button
                type="button"
                className="lcw-btn"
                disabled={busy || loading}
                onClick={() => onExportPatch(selectedPaths.length ? selectedPaths : undefined)}
              >
                <Download size={15} aria-hidden="true" />
                {selectedPaths.length ? `导出所选 ${selectedPaths.length} 文件 .patch` : '导出全工作树 .patch'}
              </button>
            )}
            <button
              type="submit"
              className="lcw-btn lcw-primary"
              disabled={busy || loading || !!error || !selectedPaths.length || !target || verifyRegressed}
            >
              {verifyRegressed ? '存在回归已阻断交付' : '推送原子批次至远端草稿箱'}
              <ArrowRight size={15} aria-hidden="true" />
            </button>
            {reviewHref && (
              <Link className="lcw-btn" href={reviewHref}>
                去远端草稿箱整批审阅<ArrowUpRight size={15} aria-hidden="true" />
              </Link>
            )}
          </div>
        </form>
      </div>
    </section>
  );
}
