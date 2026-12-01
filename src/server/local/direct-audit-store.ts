import { randomUUID } from 'node:crypto';
import {
  nodeDefinitions,
  type AuditAgentActionPlan,
  type AuditNode,
  type AuditReport,
  type AuditRun,
  type CheckResult,
  type Repository,
  type RepoSnapshot,
} from '../../contracts/audit';
import type { LocalEngineeringGateReport } from '../../contracts/local-dev';
import type { LocalWorkspaceState } from '../../contracts/zones';
import { saveSnapshot, workbenchDb, workbenchTransaction } from '../workbench/store';

export interface SaveLocalDirectAuditInput {
  workspace: Omit<LocalWorkspaceState, 'updatedAt' | 'latestAuditRunId'>;
  repoUrl: string;
  snapshot: RepoSnapshot;
  checks: CheckResult[];
  plan?: AuditAgentActionPlan;
  localEngineeringGate?: LocalEngineeringGateReport;
  scopeLabel?: string;
}

export function saveLocalDirectAuditRun(
  owner: string,
  input: SaveLocalDirectAuditInput,
): AuditRun {
  return workbenchTransaction(() => {
    const { workspace, snapshot, checks, repoUrl } = input;
    const id = randomUUID();
    const now = new Date().toISOString();
    // 克隆目录可以改名，仓库标识取自工作区探测到的全名。
    const separator = workspace.fullName.lastIndexOf('/');
    const repository: Repository = {
      ...snapshot.repository,
      sourceKind: 'local',
      owner: separator < 0 ? 'local' : workspace.fullName.slice(0, separator),
      name: separator < 0 ? workspace.repoName : workspace.fullName.slice(separator + 1),
      fullName: workspace.fullName,
      url: repoUrl,
      description: snapshot.repository.description || '本机 Git 工作树直连体检。',
      branch: workspace.branch,
      sha: workspace.headSha,
    };
    const summary = { total: checks.length, pass: 0, needs_attention: 0, unknown: 0 };
    for (const check of checks) summary[check.status]++;
    const warnings = [...snapshot.warnings];
    if (snapshot.treeTruncated) warnings.push('本机文件清单不完整，部分路径未纳入本次体检。');
    const report: AuditReport = {
      runId: id,
      generatedAt: now,
      repository,
      checks,
      summary,
      warnings,
      agentStatus: 'disabled',
      scope: input.scopeLabel?.trim() || '本机直连静态扫描，检查当前 Git 工作树的文件与配置，未执行仓库脚本或测试。',
      ...(input.plan && { agentActionPlan: { ...input.plan, runId: id } }),
      ...(input.localEngineeringGate && { localEngineeringGate: input.localEngineeringGate }),
    };
    const messages: Record<AuditNode['id'], string> = {
      repository: `已直连本机仓库 ${repository.fullName}，分支为 ${repository.branch}。`,
      collect: `本机快照记录了 ${snapshot.files.length} 个文件路径和 ${snapshot.contents.length} 条正文采集记录。`,
      rules: `已对本机工作树完成 ${summary.total} 项静态规则检查。`,
      agent: '本次本机直连扫描未启用模型研判。',
      report: `已生成本机直连体检报告，通过 ${summary.pass} 项，待完善 ${summary.needs_attention} 项，无法判断 ${summary.unknown} 项。`,
    };
    const nodes = nodeDefinitions.map((node): AuditNode => ({
      ...node,
      status: node.id === 'agent' ? 'skipped' : 'succeeded',
      message: messages[node.id],
      startedAt: now,
      finishedAt: now,
    }));
    const run: AuditRun = {
      id,
      repoUrl,
      branch: repository.branch,
      status: 'completed',
      createdAt: now,
      updatedAt: now,
      seq: 1,
      cancelRequested: false,
      nodes,
      repository,
      report,
    };
    workbenchDb().prepare('INSERT INTO audit_runs (id, owner, status, created_at, state) VALUES (?, ?, ?, ?, ?)')
      .run(id, owner, run.status, now, JSON.stringify(run));
    // 报告与扫描证据同事务提交，文件清单、正文及截断状态均保留采集时的值。
    saveSnapshot(id, { ...input.snapshot, repository });
    return run;
  });
}
