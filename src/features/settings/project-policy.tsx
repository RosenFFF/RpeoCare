'use client';
import { useEffect, useRef, useState } from 'react';
import { Check, FileText, Plus, Save, ShieldCheck, Trash2 } from 'lucide-react';
import type { PolicyDocument, ProjectRule, PolicyKind } from '@/contracts/policy';
import { policyFields, policyKindLabels } from '@/contracts/policy';
import type { IssueCategory } from '@/contracts/workbench';
import { ProjectConnectionState } from '@/features/workbench/project-connection';
import { api, useWorkbench } from '@/features/workbench/client';
import './project-policy.css';
const maxRules = 24;
const maxTitleLength = 100;
const maxValueLength = 1200;
const categories: Record<IssueCategory, string> = { bug: '缺陷', feature: '功能', question: '咨询', documentation: '文档', performance: '性能', compatibility: '兼容', security: '安全', other: '其他' };
const applies = (kind: PolicyKind) => ['required-check', 'test-change'].includes(kind) ? 'pr' as const : ['required-field', 'supported-version', 'label-map'].includes(kind) ? 'issue' as const : 'both' as const;
export function ProjectPolicySettings() {
  const { data, error, refresh } = useWorkbench();
  if (!data?.project) return <ProjectConnectionState loaded={!!data} error={error} retry={refresh} description="先连接仓库，再为这个项目设置 Issue 和 PR 的协作规则。" />;
  return <ConnectedProjectPolicy key={data.project.repoUrl} />;
}
function ConnectedProjectPolicy() {
  const scopeVersion = useRef(0);
  const [document, setDocument] = useState<PolicyDocument | null>(null), [repo, setRepo] = useState(''), [rules, setRules] = useState<ProjectRule[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [confirmed, setConfirmed] = useState(false);
  useEffect(() => {
    const load = () => {
      scopeVersion.current += 1;
      const version = scopeVersion.current;
      setDocument(null);
      setBusy(false);
      setError('');
      setNotice('');
      setConfirmed(false);
      void api<{ repoUrl: string; document: PolicyDocument }>('/api/workbench/policy').then(r => {
        if (version !== scopeVersion.current) return;
        setRepo(r.repoUrl);
        setDocument(r.document);
        setRules(r.document.draft?.rules || r.document.active?.rules || []);
      }).catch(e => {
        if (version === scopeVersion.current) setError(e instanceof Error ? e.message : '规则读取失败。');
      });
    };
    load();
    window.addEventListener('repocare-project-change', load);
    return () => {
      scopeVersion.current += 1;
      window.removeEventListener('repocare-project-change', load);
    };
  }, []);
  const savedRules = document?.draft?.rules || document?.active?.rules || [], dirty = JSON.stringify(rules) !== JSON.stringify(savedRules);
  function update(id: string, change: Partial<ProjectRule>) { setRules(rows => rows.map(r => r.id === id ? { ...r, ...change } : r)); setConfirmed(false); setNotice(''); }
  async function perform(action: 'discover' | 'save' | 'confirm') {
    if (!document) return; const version = scopeVersion.current; setBusy(true); setError(''); setNotice('');
    try {
      if (action === 'discover') { const result = await api<{ rules: ProjectRule[]; warnings: string[] }>('/api/workbench/policy', { action, repoUrl: repo }); if (version !== scopeVersion.current) return; setRules(result.rules); setNotice(result.warnings.join(' ')); }
      else { const result = await api<{ document: PolicyDocument }>('/api/workbench/policy', { action, repoUrl: repo, revision: document.revision, ...(action === 'save' ? { rules } : {}) }); if (version !== scopeVersion.current) return; setDocument(result.document); setRules(result.document.draft?.rules || result.document.active?.rules || []); setNotice(action === 'save' ? '候选已保存。请核对内容并确认启用；当前有效规则继续使用。' : '已启用此版本，后续分析采用新规则；旧结果需重新分析。'); }
      setConfirmed(false);
    } catch (e) { if (version === scopeVersion.current) setError(e instanceof Error ? e.message : '规则操作失败。'); } finally { if (version === scopeVersion.current) setBusy(false); }
  }
  function add() { setRules(rows => [...rows, { id: crypto.randomUUID(), kind: 'required-field', field: 'runtime', title: '运行时版本', value: '', category: 'bug', appliesTo: 'issue', source: { kind: 'manual' } }]); setConfirmed(false); }
  return <section className="project-policy-settings" aria-label="项目专属规则">
    <header><span className="pp-kicker"><ShieldCheck size={17} />项目专属规则</span><h2>让每次维护遵循项目约定</h2><p>从仓库读取候选，或手动添加要求。保存后需明确确认，才会用于 Issue 分诊和 PR 审查。</p></header>
    {document && <><div className="pp-context"><strong>{repo.replace('https://github.com/', '')}</strong><span>{document.active ? `已启用 v${document.active.revision} · ${document.active.rules.length} 条规则` : '尚未启用'}{document.draft ? ' · 有待确认候选' : ''}</span></div>
      <div className="pp-toolbar">
        <button className="button button-secondary" type="button" disabled={busy} onClick={() => void perform('discover')}><FileText size={15} />读取候选并替换编辑区</button>
        <button className="button button-secondary" type="button" disabled={busy || rules.length >= maxRules} onClick={add}><Plus size={15} />添加规则</button>
        <small className="pp-count">{rules.length} / {maxRules} 条</small>
      </div>
      <div className="pp-rules">{rules.map((rule, index) => <article key={rule.id} className="pp-rule"><header><span>{String(index + 1).padStart(2, '0')}</span><strong>{rule.title || '未命名规则'}</strong><button type="button" className="button button-secondary" aria-label={`删除规则 ${index + 1}`} disabled={busy} onClick={() => { setRules(rows => rows.filter(r => r.id !== rule.id)); setConfirmed(false); }}><Trash2 size={15} /></button></header><div className="pp-fields"><label>规则类型<select value={rule.kind} disabled={busy} onChange={e => { const kind = e.target.value as PolicyKind; update(rule.id, { kind, appliesTo: applies(kind), field: kind === 'required-field' ? 'runtime' : undefined, value: '', category: kind === 'required-field' || kind === 'label-map' ? 'bug' : undefined }); }}>{Object.entries(policyKindLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <div className="pp-field">
        <div className="pp-field-heading">
          <label htmlFor={`pp-title-${rule.id}`}>显示名称</label>
          <small className="pp-count" id={`pp-title-count-${rule.id}`}>{rule.title.length} / {maxTitleLength} 字符</small>
        </div>
        <input id={`pp-title-${rule.id}`} aria-describedby={`pp-title-count-${rule.id}`} value={rule.title} maxLength={maxTitleLength} disabled={busy} onChange={e => update(rule.id, { title: e.target.value })} />
      </div>
      {rule.kind === 'required-field' && <label>必须提供<select value={rule.field || 'runtime'} disabled={busy} onChange={e => update(rule.id, { field: e.target.value as ProjectRule['field'] })}>{Object.entries(policyFields).map(([key, value]) => <option value={key} key={key}>{value}</option>)}</select></label>}
      {['required-field','supported-version','label-map'].includes(rule.kind) && <label>{rule.kind === 'label-map' ? '映射到分类' : '适用问题类型'}<select value={rule.category || ''} disabled={busy} onChange={e => update(rule.id, { category: e.target.value ? e.target.value as IssueCategory : undefined })}>{rule.kind !== 'label-map' && <option value="">全部类型</option>}{Object.entries(categories).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>}
      {['command','guidance'].includes(rule.kind) && <label>适用流程<select value={rule.appliesTo} disabled={busy} onChange={e => update(rule.id, { appliesTo: e.target.value as ProjectRule['appliesTo'] })}><option value="both">Issue 和 PR</option><option value="issue">Issue 分诊</option><option value="pr">PR 审查</option></select></label>}
      {!['required-field','test-change'].includes(rule.kind) && <div className="pp-field pp-wide">
        <div className="pp-field-heading">
          <label htmlFor={`pp-value-${rule.id}`}>{rule.kind === 'supported-version' ? '运行时与允许版本前缀，如 Python | 3.10 | 3.11' : rule.kind === 'label-map' ? 'GitHub 标签名称，精确匹配' : rule.kind === 'required-check' ? 'GitHub 检查名称，精确匹配（旧式 Status 含 Status: 前缀）' : rule.kind === 'command' ? '验证命令，仅作为约定，不自动执行' : '维护约定'}</label>
          <small className="pp-count" id={`pp-value-count-${rule.id}`}>{rule.value.length} / {maxValueLength} 字符</small>
        </div>
        <textarea id={`pp-value-${rule.id}`} aria-describedby={`pp-value-count-${rule.id}`} value={rule.value} maxLength={maxValueLength} rows={2} disabled={busy} onChange={e => update(rule.id, { value: e.target.value })} />
      </div>}
      {rule.kind === 'test-change' && <p className="pp-wide">核对是否有测试路径变更，不把文件存在当作覆盖充分或运行通过。</p>}</div><details className="pp-source"><summary>{rule.source.kind === 'repository' ? `来源：${rule.source.path} · ${rule.source.commitSha?.slice(0, 8)}` : '来源：维护者手动约定'}</summary>{rule.source.excerpt && <pre>{rule.source.excerpt}</pre>}<p>仓库线索仅供核对，规则含义与必填性由维护者确认。来源保留固定版本。</p>{rule.source.kind === 'repository' && <button type="button" className="button button-secondary" disabled={busy} onClick={() => update(rule.id, { source: { kind: 'manual' } })}>改为维护者手动约定</button>}</details></article>)}</div>
      {!rules.length && <p className="pp-empty">还没有规则。可先读取项目模板与贡献指南，或添加一条手动约定。确认空规则集可以停用现有约束。</p>}
      <footer className="pp-footer"><button type="button" className="button button-secondary" disabled={busy} onClick={() => void perform('save')}><Save size={15} />{dirty ? '保存候选规则' : '另存为待确认候选'}</button><label><input type="checkbox" checked={confirmed} disabled={busy || dirty || !document.draft} onChange={e => setConfirmed(e.target.checked)} />我已核对规则含义、来源与适用范围</label><button type="button" className="button button-primary" disabled={busy || dirty || !document.draft || !confirmed} onClick={() => void perform('confirm')}><Check size={15} />确认启用此版本</button></footer></>}
    {busy && <p className="pp-feedback" role="status">正在处理，请稍候…</p>}
    {notice && <p className="pp-feedback pp-notice" role="status">{notice}</p>}
    {error && <p className="pp-feedback pp-error" role="alert">{error}</p>}
    {document && <p className="pp-note">规则按当前账户与仓库保存于服务端。启用新版本不会覆盖旧分析；新分析及重试会核对版本。</p>}
  </section>;
}
