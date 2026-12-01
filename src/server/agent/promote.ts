import { createTwoFilesPatch } from 'diff';
import type { MaintenanceTask } from '@/contracts/agent';
import type { Draft } from '@/contracts/workbench';
import { assessVerification, requirementOutcomeLabels, verificationCoverage, verificationDecision } from '@/shared/lib/maintenance-verification';
import { activePolicy } from '../workbench/policy';
import { testPath } from '../workbench/maintenance-verification';
import { createDraft, getDraft, getReproductionJob, updateDraft, workbenchDb, workbenchTransaction } from '../workbench/store';
import { getTask } from './store';
import { repositoryPath } from './repository';

const regressionBlock = '候选补丁在同测试对照中引入回归，已阻断转入交付草稿；请先修订补丁。';

function patchEvidence(owner: string, task: MaintenanceTask, patchId: string) {
  const patch = task.artifacts.find(entry => entry.id === patchId && entry.kind === 'patch' && !entry.superseded);
  if (!patch?.files?.length) throw new Error('当前候选补丁不存在或已被替代。');
  const baseSha = patch.baseSha || task.commitSha;
  if (!baseSha || !/^[a-f0-9]{40}$/i.test(baseSha)) throw new Error('补丁缺少固定基准版本。');
  const history = task.artifacts.filter(entry => entry.patchId === patchId && entry.verification?.patchId === patchId && ['acceptance', 'verification'].includes(entry.kind));
  const records = history.filter(entry => !entry.superseded);
  const artifact = records.filter(entry => entry.kind === 'acceptance').at(-1) || records.at(-1);
  const context = artifact?.verification;
  const load = (ids: string[] = []) => ids.map(id => getReproductionJob(owner, id)).filter(job => job.agentTaskId === task.id && job.repoUrl === task.repoUrl);
  const jobs = load(artifact?.jobIds);
  const outdated = !!context && (!!artifact?.verificationStale || context.baseSha !== baseSha || context.headSha && context.headSha !== task.commitSha || context.policyRevision !== (activePolicy(owner, task.repoUrl)?.revision || 0) || !!context.acceptanceSource && !records.some(parent => parent.kind === 'verification' && parent.verification?.fingerprint === context.acceptanceSource?.parentFingerprint));
  const assessment = context && assessVerification(context, jobs, outdated);
  const coverage = context && verificationCoverage(context, jobs, outdated);
  const decision = context && verificationDecision(context, jobs, outdated);
  const regressions = history.flatMap(entry => verificationCoverage(entry.verification!, entry === artifact ? jobs : load(entry.jobIds)).results.filter(result => result.regressed));
  const verified = Boolean(context && !outdated && decision?.tone === 'success' && !regressions.length);
  const decisionTitle = regressions.length ? '候选引入回归，暂不能交付' : decision?.title || '尚未执行双版同测试对照（待人工审阅草案）';
  const evidenceSummary = `基准 ${baseSha}；${assessment && coverage ? `目标改进 ${assessment.requirements.filter(row => row.outcome === 'improved').length}/${assessment.requirements.length}；${coverage.label}；${coverage.testSource}` : '没有双版执行证据'}`;
  return { patch, baseSha, artifact, context, assessment, coverage, verified, regressions, decisionTitle, evidenceSummary };
}

export function promotePatch(owner: string, taskId: string, patchId: string, includeSharedTests = true) {
  return workbenchTransaction(() => {
    const task = getTask(owner, taskId);
    if (!task || ['queued', 'running', 'cancelled'].includes(task.status)) throw new Error('请先结束调查并核对当前补丁。');
    const { patch, baseSha, artifact, context, verified, regressions, decisionTitle, evidenceSummary } = patchEvidence(owner, task, patchId);
    if (regressions.length) throw new Error(regressionBlock);
    const files = patch.files!.filter(file => includeSharedTests || !testPath(file.path) && !context?.sharedTestPaths.includes(file.path));
    if (!files.length) throw new Error('未选择可交付的生产文件。');
    const source = { type: 'maintenance-patch' as const, taskId, patchId, verificationArtifactId: artifact?.id, verificationPairId: context?.pairId, verified, decisionTitle, evidenceSummary,
      ...(task.kind === 'issue' ? { issueNumber: task.number } : task.kind === 'pr' ? { prNumber: task.number } : {}), includeSharedTests };
    const database = workbenchDb();
    const find = database.prepare(`SELECT id FROM drafts WHERE owner=? AND json_extract(state,'$.repoUrl')=? AND json_extract(state,'$.source.patchId')=? AND json_extract(state,'$.source.type')='maintenance-patch' AND json_extract(state,'$.kind')='file' AND json_extract(state,'$.path')=? AND json_extract(state,'$.status')='draft' AND NOT coalesce(json_extract(state,'$.archived'),0)`);
    const drafts = files.map(file => {
      repositoryPath(file.path);
      const row = find.get(owner, task.repoUrl, patchId, file.path);
      if (row) {
        const draft = getDraft(owner, String(row.id));
        return draft.content === file.after && JSON.stringify(draft.source) === JSON.stringify(source) ? draft : updateDraft(owner, draft.id, draft.revision, { content: file.after, source });
      }
      return createDraft(owner, { kind: 'file', repoUrl: task.repoUrl, branch: task.branch, number: task.number, baseSha, path: file.path, before: file.before, content: file.after,
        title: patch.files!.length === 1 ? patch.title : `${patch.title} (${file.path})`.slice(0, 180), source });
    });
    patch.promotedDraftIds = drafts.map(draft => draft.id); patch.draftId = drafts[0].id;
    task.updatedAt = new Date().toISOString();
    task.events = [...task.events, { at: task.updatedAt, message: `已转入 ${drafts.length} 个本地交付草稿；${decisionTitle}。尚未发布。` }].slice(-120);
    database.prepare('UPDATE maintenance_tasks SET state=? WHERE owner=? AND id=?').run(JSON.stringify(task), owner, task.id);
    return { task, drafts };
  });
}

export function reviewPatchPublication(owner: string, drafts: Draft[]) {
  const source = drafts.find(draft => draft.source?.type === 'maintenance-patch')?.source;
  if (source?.type !== 'maintenance-patch') return drafts;
  const task = getTask(owner, source.taskId);
  if (!task || task.repoUrl !== drafts[0].repoUrl) throw new Error('候选来源不可用。');
  const evidence = patchEvidence(owner, task, source.patchId);
  if (evidence.regressions.length) throw new Error(regressionBlock);
  const exact = evidence.patch.files!.every(file => drafts.some(draft => draft.path === file.path && draft.content === file.after)) && drafts.length === evidence.patch.files!.length;
  return drafts.map(draft => draft.source?.type !== 'maintenance-patch' ? draft : { ...draft, source: { ...draft.source, verified: exact && evidence.verified, decisionTitle: evidence.decisionTitle, evidenceSummary: evidence.evidenceSummary } });
}

export function patchBundle(owner: string, task: MaintenanceTask, patchId: string) {
  const { patch, baseSha, verified, regressions, decisionTitle, evidenceSummary, assessment, coverage } = patchEvidence(owner, task, patchId);
  const cell = (value: string) => value.replaceAll('|', '\\|').replace(/\s+/g, ' ');
  const diff = patch.diff || patch.files!.map(file => createTwoFilesPatch(file.created ? '/dev/null' : `a/${file.path}`, `b/${file.path}`, file.before, file.after)).join('\n');
  const fence = '`'.repeat(Math.max(3, ...Array.from(diff.matchAll(/^`+/gm), match => match[0].length + 1)));
  const lines = [`# ${cell(patch.title)}`, '', `仓库：${task.repoUrl} · 分支：${task.branch} · 固定基准：${baseSha}`, task.number ? `关联 ${task.kind === 'pr' ? 'PR' : 'Issue'} #${task.number}` : '', '',
    `> ${regressions.length ? '[阻断警告]' : verified ? '[已核验]' : '[待人工核验草案]'} ${decisionTitle}`, evidenceSummary];
  if (assessment && coverage) lines.push('', '| 要求 | 原文 | 测试命令 | 结果 |', '|---|---|---|---|', ...assessment.requirements.map(({ requirement, outcome }) => `| ${cell(requirement.text)} | ${cell(requirement.quote)} | ${cell(requirement.command)} | ${requirementOutcomeLabels[outcome]} |`), '', `回归：${coverage.label}`, ...coverage.results.map(result => `- ${cell(result.command)}：${result.state}`));
  lines.push(...regressions.map(result => `- 已记录回归：${cell(result.command)}`), '', '## 维护者核对', '- [ ] 核对基准、需求原文和完整差异。', '- [ ] 审阅未覆盖行为；人工决定是否 Ready for Review 或合并。', '', '范围限制：仅限固定版本与所列检查；导出不运行测试，也不查询最新提交。', ...(task.report?.scopeLimitations || []).map(value => '- ' + cell(value)), '', '## 完整补丁', fence + 'diff', diff.replace(/\n$/, ''), fence, '');
  return new Response(lines.join('\n'), { headers: { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="repocare-pr-bundle-${patch.id.slice(0, 8)}.md"`, 'cache-control': 'no-store' } });
}
