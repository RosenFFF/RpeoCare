'use client';

import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Download,
  FileCheck2,
  FileText,
  Lock,
  X,
} from 'lucide-react';
import type { AiContributionProvenance, LocalPrDescriptionDraft } from '@/contracts/zones';
import { api } from '@/features/workbench/client';
import { downloadTextFile } from './lib/diff';

const AI_API = '/api/workbench/local/ai';
const PROVENANCE_API = '/api/workbench/local/provenance';

export interface ProvenanceDrawerProps {
  open: boolean;
  repoName: string;
  selectedPaths: string[];
  localVerificationId?: string;
  onClose: () => void;
  onCopy: (value: string, label: string) => void;
  onNotify: (message: string, tone?: 'success' | 'error') => void;
}

/**
 * AI 贡献可信溯源单 + 按上游 PR 模板起草 PR 描述抽屉：
 * 语义描述段与服务端机械生成的客观验证证据块物理分离，严禁伪造未执行的通过结论。
 */
export function ProvenanceDrawer({
  open,
  repoName,
  selectedPaths,
  localVerificationId,
  onClose,
  onCopy,
  onNotify,
}: ProvenanceDrawerProps) {
  const [tab, setTab] = useState<'provenance' | 'pr-draft'>('provenance');
  const [loadingProv, setLoadingProv] = useState(false);
  const [provenance, setProvenance] = useState<AiContributionProvenance | null>(null);
  const [loadingPr, setLoadingPr] = useState(false);
  const [prDraft, setPrDraft] = useState<LocalPrDescriptionDraft | null>(null);
  const [editableSemantic, setEditableSemantic] = useState('');
  const [customHint, setCustomHint] = useState('');
  const [error, setError] = useState('');
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => closeBtnRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoadingProv(true);
    setError('');
    void api<{ provenance: AiContributionProvenance }>(PROVENANCE_API, {
      ...(selectedPaths.length > 0 ? { paths: selectedPaths } : {}),
      ...(localVerificationId ? { localVerificationId } : {}),
    })
      .then(res => {
        if (!active) return;
        setProvenance(res.provenance);
      })
      .catch(cause => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : '加载 AI 贡献溯源单失败。');
      })
      .finally(() => {
        if (active) setLoadingProv(false);
      });
    return () => { active = false; };
  }, [open, selectedPaths, localVerificationId]);

  if (!open) return null;

  async function handleComposePrDraft() {
    if (loadingPr) return;
    setLoadingPr(true);
    setError('');
    try {
      const { prDraft: next } = await api<{ prDraft: LocalPrDescriptionDraft }>(AI_API, {
        action: 'draft-pr-description',
        ...(selectedPaths.length > 0 ? { paths: selectedPaths } : {}),
        ...(localVerificationId ? { localVerificationId } : {}),
        includeProvenance: true,
        ...(customHint.trim() ? { customHint: customHint.trim() } : {}),
      });
      setPrDraft(next);
      setEditableSemantic(next.semanticBody);
      setProvenance(next.provenance);
      setTab('pr-draft');
      onNotify(
        next.templatePath
          ? `已按上游模板 ${next.templatePath} 起草 PR 描述，并在底部锁定了客观验证证据。`
          : '已起草标准 PR 描述并锁定服务端客观验证证据。',
        'success',
      );
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '起草 PR 描述失败。';
      setError(msg);
      onNotify(msg, 'error');
    } finally {
      setLoadingPr(false);
    }
  }

  const combinedPrMarkdown = prDraft
    ? prDraft.verifiedEvidenceBlock
      ? `${editableSemantic.trim()}\n\n---\n\n${prDraft.verifiedEvidenceBlock}`
      : editableSemantic.trim()
    : '';

  const safeSlug = (repoName || 'repo').replace(/[^A-Za-z0-9_.-]/g, '-');

  return (
    <div className="lcw-modal-backdrop" role="presentation" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="lcw-modal lcw-provenance-modal" role="dialog" aria-modal="true" aria-label="AI 贡献可信溯源单与 PR 描述起草">
        <header className="lcw-modal-head">
          <div>
            <h2><FileCheck2 size={17} aria-hidden="true" />AI 贡献可信溯源单 · 上游 PR 模板起草</h2>
            <p>向开源社区透明披露人工与 AI 协作边界，客观验证证据由服务端机械锁定。</p>
          </div>
          <button ref={closeBtnRef} type="button" className="lcw-icon-op" aria-label="关闭溯源单抽屉" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="lcw-tabs" role="tablist" aria-label="溯源与 PR 起草视图">
          <button type="button" role="tab" aria-selected={tab === 'provenance'} onClick={() => setTab('provenance')}>
            <FileCheck2 size={14} aria-hidden="true" />可信溯源单 (Provenance)
          </button>
          <button type="button" role="tab" aria-selected={tab === 'pr-draft'} onClick={() => setTab('pr-draft')}>
            <FileText size={14} aria-hidden="true" />上游 PR 模板描述
          </button>
        </div>

        {error && <p className="lcw-notice" data-tone="error" role="alert">{error}</p>}

        {tab === 'provenance' ? (
          <div className="lcw-modal-body">
            {loadingProv ? (
              <div className="lcw-placeholder" role="status"><strong>正在汇总真实门禁、写盘轨迹与双版测试指纹…</strong></div>
            ) : provenance ? (
              <>
                <dl className="lcw-metrics">
                  <div>
                    <dt>基准提交与指纹</dt>
                    <dd><code>{provenance.branch}@{provenance.headSha.slice(0, 8)}</code> · <code>{provenance.diffFingerprint.slice(0, 10)}</code></dd>
                  </div>
                  <div>
                    <dt>人机协作分布</dt>
                    <dd>共 {provenance.includedPaths.length} 文件 · 人工修改 {provenance.humanModifiedPaths.length} · AI 受控写盘 {provenance.aiAssistedWrites.length} 次</dd>
                  </div>
                  <div>
                    <dt>提交前工程门禁</dt>
                    <dd>{provenance.engineeringGate.passCount}/{provenance.engineeringGate.totalCount} 通过 · {provenance.engineeringGate.blockerCount} 阻断</dd>
                  </div>
                  <div>
                    <dt>双版对照证据</dt>
                    <dd>
                      {provenance.pairedVerification ? (
                        <>
                          {provenance.pairedVerification.verdictTitle}（
                          {provenance.pairedVerification.matchesCurrentWorktree ? '指纹匹配' : '指纹已过期'}）
                        </>
                      ) : '尚未关联通过记录'}
                    </dd>
                  </div>
                </dl>

                {provenance.contributionCompliance.matchedCodeowners.length > 0 && (
                  <p className="lcw-notice">
                    匹配上游 CODEOWNERS 审阅人：<strong>{provenance.contributionCompliance.matchedCodeowners.join('、')}</strong>
                  </p>
                )}

                <div className="lcw-locked-evidence">
                  <div className="lcw-locked-head">
                    <strong><Lock size={13} aria-hidden="true" />服务端锁定 Markdown 证据附录</strong>
                    <span className="lcw-badge" data-tone="success"><CheckCircle2 size={11} aria-hidden="true" />客观实测 · 不可篡改</span>
                  </div>
                  <pre><code>{provenance.markdownEvidenceBlock}</code></pre>
                </div>

                <div className="lcw-modal-foot">
                  <button
                    type="button"
                    className="lcw-btn lcw-small"
                    onClick={() => onCopy(provenance.markdownEvidenceBlock, 'Markdown 溯源证据块')}
                  >
                    <Copy size={13} aria-hidden="true" />复制 Markdown 证据块
                  </button>
                  <button
                    type="button"
                    className="lcw-btn lcw-small"
                    onClick={() => {
                      downloadTextFile(`${safeSlug}-provenance.json`, JSON.stringify(provenance, null, 2));
                      onNotify('已导出结构化 AI 贡献溯源单 (.json)。', 'success');
                    }}
                  >
                    <Download size={13} aria-hidden="true" />导出 JSON 证据包
                  </button>
                  <button
                    type="button"
                    className="lcw-btn lcw-small lcw-primary"
                    disabled={loadingPr}
                    onClick={() => void handleComposePrDraft()}
                  >
                    <FileText size={13} aria-hidden="true" />
                    {loadingPr ? '正在按模板起草 PR…' : '按上游模板生成完整 PR 描述'}
                  </button>
                </div>
              </>
            ) : null}
          </div>
        ) : (
          <div className="lcw-modal-body">
            <div className="lcw-pr-hint-row">
              <input
                value={customHint}
                onChange={e => setCustomHint(e.target.value)}
                placeholder="补充本次 PR 核心动机或破坏性说明（选填），重新生成语义描述…"
                maxLength={400}
                disabled={loadingPr}
              />
              <button
                type="button"
                className="lcw-btn lcw-small lcw-primary"
                disabled={loadingPr}
                onClick={() => void handleComposePrDraft()}
              >
                <FileText size={13} aria-hidden="true" />
                {loadingPr ? '起草中…' : prDraft ? '重新起草' : '生成 PR 描述'}
              </button>
            </div>

            {prDraft ? (
              <>
                <div className="lcw-pr-meta">
                  <strong>推荐标题：<code>{prDraft.title}</code></strong>
                  {prDraft.templatePath && <span className="lcw-badge">已匹配模板：{prDraft.templatePath}</span>}
                  <span className="lcw-badge">{prDraft.engineMode === 'ai-model' ? prDraft.modelLabel || 'AI 模型起草' : '模板确定性合成'}</span>
                </div>
                <label className="lcw-field">
                  <span>语义变更说明（可自由润色，不涵盖客观验证数字）</span>
                  <textarea
                    className="lcw-verify-textarea"
                    rows={8}
                    value={editableSemantic}
                    onChange={e => setEditableSemantic(e.target.value)}
                  />
                </label>
                {prDraft.verifiedEvidenceBlock && (
                  <div className="lcw-locked-evidence">
                    <div className="lcw-locked-head">
                      <strong><Lock size={13} aria-hidden="true" />服务端强制拼接的客观验证证据（只读锁定）</strong>
                    </div>
                    <pre><code>{prDraft.verifiedEvidenceBlock}</code></pre>
                  </div>
                )}
                <div className="lcw-modal-foot">
                  <button
                    type="button"
                    className="lcw-btn lcw-small"
                    onClick={() => onCopy(prDraft.title, 'PR 标题')}
                  >
                    <Copy size={13} aria-hidden="true" />复制标题
                  </button>
                  <button
                    type="button"
                    className="lcw-btn lcw-small lcw-primary"
                    onClick={() => onCopy(combinedPrMarkdown, '完整 PR 描述（含可信溯源单）')}
                  >
                    <Copy size={13} aria-hidden="true" />复制完整 PR Markdown
                  </button>
                  <button
                    type="button"
                    className="lcw-btn lcw-small"
                    onClick={() => {
                      downloadTextFile(`${safeSlug}-pr-description.md`, `# ${prDraft.title}\n\n${combinedPrMarkdown}\n`);
                      onNotify('已导出完整 PR 描述 (.md)。', 'success');
                    }}
                  >
                    <Download size={13} aria-hidden="true" />下载 .md
                  </button>
                </div>
              </>
            ) : (
              <div className="lcw-placeholder">
                <FileText size={20} aria-hidden="true" />
                <strong>尚未生成 PR 描述</strong>
                <p>点击上方「生成 PR 描述」，自动按仓库 PULL_REQUEST_TEMPLATE.md 填充改动摘要，并在底部锁定服务端客观证据。</p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
