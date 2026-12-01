'use client';

import { CheckCircle2, CircleHelp, Download, GitCompareArrows, ShieldAlert } from 'lucide-react';
import type { AgentArtifact, MaintenanceTask } from '@/contracts/agent';
import type { ReproductionJob } from '@/contracts/workbench';
import { assessVerification, executionFailureLabels, requirementOutcomeLabels, verificationCoverage, verificationDecision } from '@/shared/lib/maintenance-verification';
import { MaintenanceAcceptance } from './maintenance-acceptance';
import { planPrerequisites, reportPrerequisites } from '@/shared/lib/execution-readiness';
import './maintenance-verification.css';

function AttemptCell({ job, attemptIndex, command }: { job?: ReproductionJob; attemptIndex: number; command: string }) {
  const attempts = job?.attemptHistory.filter(attempt => attempt.index === attemptIndex) ?? [];
  if (!attempts.length) return <td>第 {attemptIndex} 次 · 尚无执行记录</td>;
  return <td>{attempts.map((attempt, recordIndex) => {
    const step = attempt.steps?.find(step => step.command === command && step.phase === 'verify');
    return <div key={recordIndex}>
      <span>第 {attempt.index} 次 · {step?.code === undefined ? '未完成该命令' : <code>exit {step.code}</code>}{step?.failureKind ? ` · ${executionFailureLabels[step.failureKind]}` : ''}</span>
      <pre tabIndex={0}>{step ? `${step.stdout || ''}\n${step.stderr || ''}`.trim() || '没有输出内容，退出码见上方。' : attempt.summary}</pre>
    </div>;
  })}</td>;
}

export function MaintenanceVerification({ artifact, task, jobs, stale, busy, action }: { artifact: AgentArtifact; task: MaintenanceTask; jobs: ReproductionJob[]; stale?: boolean; busy?: boolean; action?: (body: unknown) => Promise<boolean> }) {
  const context = artifact.verification;
  if (!context) return <p>历史方案未包含逐条需求和共享测试依据，请重新准备。</p>;
  const outdated = stale || artifact.verificationStale;
  const assessment = assessVerification(context, jobs, outdated);
  const coverage = verificationCoverage(context, jobs, outdated);
  const decision = verificationDecision(context, jobs, outdated);
  const improved = assessment.requirements.filter(requirement => requirement.outcome === 'improved').length;
  const pair = jobs.filter(job => artifact.jobIds?.includes(job.id) && job.verification?.pairId === context.pairId);
  const baseline = pair.find(job => job.verificationRole === 'baseline');
  const patched = pair.find(job => job.verificationRole === 'patched');
  const patchArtifact = task.artifacts.find(item => item.id === (artifact.patchId || context.patchId) && !item.superseded);
  const hasRegression = coverage.results.some(result => result.regressed);
  const promotedIds = patchArtifact?.promotedDraftIds || (patchArtifact?.draftId ? [patchArtifact.draftId] : []);
  const downloadMarkdown = () => {
    const scopeNotes = [...new Set([...(task.report?.scopeLimitations || []), ...reportPrerequisites(task).scope.map(entry => `${entry.text}（人工复核：${entry.reason}）`), ...pair.flatMap(job => [...(job.plan.scopeLimitations || []), ...planPrerequisites(job).scope.map(entry => `${entry.text}（人工复核：${entry.reason}）`)])])];
    const blockers = [...new Set([...reportPrerequisites(task).blockers, ...pair.flatMap(job => planPrerequisites(job).blockers)])];
    const lines = ['# RepoCare 需求对照记录', '', `仓库：${task.repoUrl}`, `任务：${task.kind} #${task.number}`, `原始提交：${context.baseSha}`, `PR head：${context.headSha || '本地候选补丁'}`, `计划指纹：${context.fingerprint}`, `规则版本：${context.policyRevision}`, `目标要求：${requirementOutcomeLabels[assessment.state]}`, `额外回归：${coverage.label}（${coverage.passed}/${coverage.total} 条命令）`, `测试来源：${coverage.testSource}`, `独立验收：${coverage.independent}`, '', ...assessment.requirements.flatMap(({ requirement, outcome, reason }) => [`## ${requirement.id} ${requirement.text}`, `状态：${requirementOutcomeLabels[outcome]}`, `原文来源：${requirement.source}`, `原文：${requirement.quote}`, `生产改动：${requirement.changedPaths.join('、')}`, `测试命令：${requirement.command}`, `预期故障信号：${requirement.failureSignal}`, `说明：${reason}`, '']), '## 额外回归命令', ...coverage.results.map(result => `- ${result.command}：${result.state}`), '', '## 执行前置条件', ...blockers.map(text => `- ${text}`), '', '## 本次明确的范围限制', ...scopeNotes.map(note => `- ${note}`), '', '## 结论范围', ...assessment.limitations.map(text => `- ${text}`), `- ${coverage.independentDetail}`, '- 记录属于固定版本；导出不自动查询最新 GitHub 内容。'];
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `repocare-verification-${context.pairId.slice(0, 8)}.md`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const targetIcon = assessment.state === 'improved' ? <CheckCircle2 size={16} aria-hidden="true" /> : <CircleHelp size={16} aria-hidden="true" />;
  const jobLabel = (job: ReproductionJob | undefined) => !job ? '暂无记录' : ({ 'awaiting-confirmation': '待审阅确认', queued: '排队中', running: '执行中', reproduced: '计划命令通过', 'not-reproduced': '存在未通过命令', blocked: '环境受阻', failed: '执行失败', cancelled: '已取消', unsafe: '计划被阻止', draft: '准备中' })[job.status];
  const versions = [
    { label: '原始版本', job: baseline, status: assessment.state === 'improved' ? '命中约定目标故障' : jobLabel(baseline), revision: context.baseSha.slice(0, 10) },
    { label: '候选版本', job: patched, status: jobLabel(patched), revision: context.headSha ? context.headSha.slice(0, 10) : '应用当前候选补丁' },
  ];
  const attemptIndices = [...new Set(versions.flatMap(({ job }) => job?.attemptHistory.map(attempt => attempt.index) ?? []))].sort((a, b) => a - b);
  return <section className="mv-panel" aria-label="需求与改动验证">
    <header className="mv-heading"><div><GitCompareArrows size={18} aria-hidden="true" /><h4>{context.acceptanceSource ? '人工验收对照' : '需求对照'}</h4><small>第 {artifact.revision || 1} 版</small></div><span className={`mv-state mv-${assessment.state}`}>{targetIcon}{requirementOutcomeLabels[assessment.state]}</span></header>
    <div className={`mv-decision is-${decision.tone}`} role="status"><strong>{decision.title}</strong><p>{decision.detail}</p></div>
    <div className="mv-coverage mv-outcomes" aria-label="本次验证覆盖">
      <div className="mv-coverage-item"><span>目标有没有改善？</span><strong>{improved} / {context.requirements.length} 项要求观察到改进</strong><p>{assessment.reason}</p></div>
      <div className={`mv-coverage-item is-${coverage.state}`}><span>其他行为验证到哪里？</span><strong>{coverage.label}</strong><p>{coverage.total ? `${coverage.passed} / ${coverage.total} 条额外命令在两版全部尝试中通过。` : coverage.detail}</p></div>
    </div>
    <details className="mv-provenance"><summary>测试与验收来源 · {coverage.independent}</summary><div className="mv-coverage">
      <div className="mv-coverage-item"><span>测试来源</span><strong>{coverage.testSource}</strong><p>{context.sharedTestPaths.length ? `${context.sharedTestPaths.length} 个测试文件在两组中保持相同。` : '当前计划没有新增共享测试改动。'}测试语义仍需人工核对。</p></div>
      <div className="mv-coverage-item is-unknown"><span>验收来源</span><strong>{coverage.independent}</strong><p>{coverage.independentDetail}</p></div>
    </div></details>
    <div className="mv-version-pair" role="group" aria-label="双版本执行状态">
      {versions.map(({ label, job, status, revision }, index) => <div className="mv-version" key={label}>
        <span className="mv-version-label">0{index + 1} · {label}</span>
        <strong>{outdated ? '历史记录' : status}</strong>
        <code>{revision}</code>
        {job && <span className="mv-version-count">已记录 <b>{job.attemptHistory.length}{job.totalAttempts !== undefined && `/${job.totalAttempts}`}</b> 次尝试</span>}
      </div>)}
    </div>
    <div className="mv-requirements">{assessment.requirements.map(({ requirement, outcome, reason }, index) => <article className={`mv-requirement mv-${outcome}`} key={requirement.id}>
      <div className="mv-requirement-title"><span className="mv-number">{String(index + 1).padStart(2, '0')}</span><h5>{requirement.text}</h5><span className="mv-state">{outcome === 'improved' ? <CheckCircle2 size={14} aria-hidden="true" /> : outcome === 'blocked' || outcome === 'still-failing' ? <ShieldAlert size={14} aria-hidden="true" /> : <CircleHelp size={14} aria-hidden="true" />}{requirementOutcomeLabels[outcome]}</span></div>
      <p>{reason}</p><details className="mv-requirement-detail"><summary>查看原文、改动与测试</summary><div className="mv-evidence-grid"><div><span>原始要求 · {requirement.source}</span><blockquote>{requirement.quote}</blockquote></div><div><span>对应生产改动</span>{requirement.changedPaths.map(path => <code key={path}>{path}</code>)}</div><div><span>同一目标测试</span><code>{requirement.command}</code><small>原版预期断言：{requirement.failureSignal}</small></div></div>
      <details><summary>查看逐次执行依据</summary>
        <table className="mv-attempt-table" aria-label={`逐次执行依据 · ${requirement.text}`}>
          <thead><tr>{versions.map(version => <th scope="col" key={version.label}>{version.label}</th>)}</tr></thead>
          <tbody>
            {attemptIndices.length === 0 && <tr><td colSpan={2}>尚无执行记录</td></tr>}
            {attemptIndices.map(attemptIndex => <tr key={attemptIndex}>
              {versions.map(({ label, job }) =>
                <AttemptCell key={label} job={job} attemptIndex={attemptIndex} command={requirement.command} />)}
            </tr>)}
          </tbody>
        </table>
      </details></details>
    </article>)}</div>
    {coverage.total > 0 && <details className="mv-regressions"><summary>额外回归命令与结果 · {coverage.total} 条</summary>{coverage.results.map(result => <div key={result.command}><code>{result.command}</code><span className={`mv-state is-${result.state}`}>{({ passed: '两版全部通过', failed: '存在失败', pending: '待执行', blocked: '环境受阻', unknown: '依据不足', 'not-planned': '未安排', stale: '记录已过期' })[result.state]}</span></div>)}</details>}
    {context.acceptanceSource && <details className="mv-regressions"><summary>来源声明与测试指纹</summary><p>{context.acceptanceSource.note}</p><p>记录时间：{new Date(context.acceptanceSource.recordedAt).toLocaleString('zh-CN')}</p><code>{context.acceptanceSource.contentHash}</code><p>该测试与原方案分开保存；提供者声明不等于系统证明独立性。</p></details>}
    <div className="mv-boundary"><ShieldAlert size={15} aria-hidden="true" /><p>结论仅限所列要求和测试。额外回归通过不代表完整测试集通过，测试独立性仍需核对来源条件。</p></div>
    {artifact.kind === 'verification' && !artifact.superseded && action && <MaintenanceAcceptance key={artifact.id} artifact={artifact} task={task} disabled={!!busy || !!outdated || ['queued', 'running', 'cancelled'].includes(task.status)} action={action} />}
    <footer className="mv-footer"><details className="mv-scope"><summary>版本指纹与范围限制</summary><dl><dt>生产改动</dt><dd><code>{context.productionHash}</code></dd><dt>共享测试</dt><dd><code>{context.sharedTestsHash}</code></dd><dt>两组计划</dt><dd><code>{context.planHash}</code><code>{context.patchedPlanHash}</code></dd><dt>项目规则</dt><dd>r{context.policyRevision}</dd></dl><ul>{assessment.limitations.map(text => <li key={text}>{text}</li>)}</ul></details><div>{patchArtifact && !outdated && action && (promotedIds.length > 0 ? <a className="button button-primary" href={`/improvements?draft=${encodeURIComponent(promotedIds[0])}`}>前往草稿中心创建 PR（{promotedIds.length} 个文件）</a> : <button type="button" className="button button-primary" disabled={!!busy || hasRegression || ['queued', 'running', 'cancelled'].includes(task.status)} title={hasRegression ? '候选补丁引入回归，已阻断转入交付草稿' : '将候选补丁与对照证据摘要转入草稿中心审阅并创建受控 Draft PR'} onClick={() => void action({ action: 'promote-patch', id: task.id, patchId: patchArtifact.id, includeSharedTests: true })}>{hasRegression ? '存在回归 · 已阻断交付' : '转入草稿中心准备交付'}</button>)}{patchArtifact && <a className="button button-secondary" href={`/api/workbench/agent?id=${task.id}&bundle=${patchArtifact.id}`}><Download size={14} aria-hidden="true" />PR 证据包</a>}<button type="button" className="button button-secondary" onClick={downloadMarkdown}><Download size={14} aria-hidden="true" />导出说明</button><a className="button button-secondary" href={`/api/workbench/agent?id=${task.id}&export=${artifact.id}`}><Download size={14} aria-hidden="true" />JSON 与证据</a></div></footer>
  </section>;
}
