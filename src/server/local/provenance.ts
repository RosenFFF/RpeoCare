import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  AiContributionProvenance,
  LocalControlledWriteInput,
  LocalPairedVerificationRecord,
  LocalPrDescriptionDraft,
  LocalPrDescriptionInput,
  LocalWriteAuditEntry,
} from '../../contracts/local-dev';
import { cachedSchema } from '../audit/schema';
import { db } from '../audit/store';
import { selectedConnection } from '../models/run-config';
import { assistant } from '../workbench/assistant';
import { getActiveBridgeTask } from './bridge-service';
import { inspectLocalContributionContract } from './contribution-contract';
import { runLocalEngineeringGate } from './engineering-gate';
import { inspectLocalWorkingTree, openRepository, probeLocalGitDirectory, safePath } from './git-tree';
import {
  computeWorktreeDiffFingerprint,
  getLatestLocalVerification,
  getLocalVerificationById,
  verifyRecordMatchesWorktree,
} from './paired-verification';

/**
 * AI 贡献可信溯源单与受控写盘审计日志：
 * - 持久化记录由 AI 快修 / 测试草案 / 代码台写盘的文件轨迹，区分人工修改与 AI 辅助写盘；
 * - 严格隔离 AI 生成的语义改动说明与服务端基于真实执行记录机械生成的客观验证证据块；
 * - 未经真实执行或指纹已过期的验证绝不标记为已验证通过。
 */

const provenanceDb = cachedSchema(db, database => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS local_write_audit (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      root_path TEXT NOT NULL,
      file_path TEXT NOT NULL,
      source TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS local_write_audit_owner_root_time
      ON local_write_audit(owner, root_path, created_at DESC);
  `);
});

function canonicalRoot(rootPath: string): string {
  try {
    return realpathSync.native(resolve(rootPath));
  } catch {
    return resolve(rootPath);
  }
}

/** 记录一次受控写盘行为，供可信溯源单区分人工修改与 AI 辅助写盘来源。 */
export function recordLocalWriteAudit(
  owner: string,
  rootPath: string,
  entry: {
    filePath: string;
    source: LocalControlledWriteInput['source'];
    sha256: string;
    createdAt?: string;
  },
): LocalWriteAuditEntry {
  const id = randomUUID();
  const createdAt = entry.createdAt ?? new Date().toISOString();
  const root = canonicalRoot(rootPath);
  const filePath = safePath(entry.filePath);
  provenanceDb()
    .prepare(
      'INSERT INTO local_write_audit (id, owner, root_path, file_path, source, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(id, owner, root, filePath, entry.source, entry.sha256, createdAt);
  return { id, filePath, source: entry.source, sha256: entry.sha256, createdAt };
}

/** 查询当前仓库近期受控写盘审计记录。 */
export function listLocalWriteAudits(
  owner: string,
  rootPath: string,
  limit = 60,
): LocalWriteAuditEntry[] {
  if (!owner || !rootPath) return [];
  const root = canonicalRoot(rootPath);
  const clamped = Math.max(1, Math.min(200, Math.trunc(limit) || 60));
  const rows = provenanceDb()
    .prepare(
      `SELECT id, file_path AS filePath, source, sha256, created_at AS createdAt
       FROM local_write_audit
       WHERE owner = ? AND root_path IN (?, ?)
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(owner, root, resolve(rootPath), clamped) as Array<{
      id: string;
      filePath: string;
      source: LocalControlledWriteInput['source'];
      sha256: string;
      createdAt: string;
    }>;
  return rows;
}

function buildVerifiedMarkdownEvidenceBlock(provenance: Omit<AiContributionProvenance, 'markdownEvidenceBlock'>): string {
  const lines: string[] = [
    '<!-- RepoCare Verified Evidence (Server-Generated, Do Not Fabricate) -->',
    '### RepoCare 可信交付证据与 AI 贡献溯源单',
    '',
    `- **基准提交**：\`${provenance.branch}@${provenance.headSha.slice(0, 10)}\``,
    `- **工作树差异指纹（SHA-256）**：\`${provenance.diffFingerprint.slice(0, 16)}\``,
    `- **涉及变更文件**：共 ${provenance.includedPaths.length} 个（AI 受控辅助写盘 ${provenance.aiAssistedWrites.length} 次 / 其余为人工工作树修改 ${provenance.humanModifiedPaths.length} 个）`,
    `- **提交前工程门禁**：${provenance.engineeringGate.passCount}/${provenance.engineeringGate.totalCount} 通过，${provenance.engineeringGate.attentionCount} 项关注，${provenance.engineeringGate.blockerCount} 项阻断（${provenance.engineeringGate.readyForPr ? '无阻断' : `存在阻断：${provenance.engineeringGate.blockers.join('、')}`}）`,
  ];

  if (provenance.contributionCompliance.repoLicense) {
    lines.push(
      `- **开源合规核对**：主仓库许可证 \`${provenance.contributionCompliance.repoLicense}\`（依赖兼容性：${provenance.contributionCompliance.licenseStatus}）${provenance.contributionCompliance.dcoRequired ? ' · 要求 DCO Signed-off-by' : ''}`,
    );
  }
  if (provenance.contributionCompliance.matchedCodeowners.length > 0) {
    lines.push(
      `- **匹配 CODEOWNERS 审阅人**：${provenance.contributionCompliance.matchedCodeowners.join('、')}`,
    );
  }

  if (provenance.pairedVerification) {
    const pv = provenance.pairedVerification;
    const isolationLabel = pv.executionIsolation === 'docker-offline' ? '本机 Docker 断网容器' : '本机宿主机临时 Git 工作树';
    const matchLabel = pv.matchesCurrentWorktree ? '指纹与当前工作树严格匹配' : '警告：验证后代码已变动，指纹已过期';
    lines.push(
      `- **双版同测试对照记录**（ID \`${pv.id.slice(0, 8)}\`）：**${pv.verdictTitle}**（\`${pv.verdict}\` · ${isolationLabel} · ${matchLabel}）`,
    );
    for (const cmd of pv.commands) {
      lines.push(
        `  - \`${cmd.command}\`（${cmd.role === 'target' ? '目标验证' : '回归保护'}）：HEAD 退出码 \`${cmd.baselineExitCode ?? 'N/A'}\` → 候选版退出码 \`${cmd.candidateExitCode ?? 'N/A'}\``,
      );
    }
  } else {
    lines.push('- **双版同测试对照记录**：当前尚未关联与工作树指纹匹配的真实双版测试记录（未声明已验证通过）。');
  }

  if (provenance.aiAssistedWrites.length > 0) {
    lines.push('');
    lines.push('#### AI 受控辅助写盘轨迹');
    for (const write of provenance.aiAssistedWrites.slice(0, 12)) {
      lines.push(`- \`${write.filePath}\` · 来源 \`${write.source}\` · 内容摘要 \`${write.sha256.slice(0, 12)}\``);
    }
  }

  lines.push('');
  lines.push(`> 客观声明：${provenance.attestationStatement}`);
  return lines.join('\n');
}

/**
 * 服务端机械汇总当前工作树的 AI 贡献可信溯源单（严禁 AI 伪造测试通过记录）。
 */
export function buildAiContributionProvenance(
  owner: string,
  rootPath: string,
  options?: {
    paths?: string[];
    localVerificationId?: string;
  },
): AiContributionProvenance {
  const probed = probeLocalGitDirectory(rootPath, { allowSubdirectory: false });
  const repo = openRepository(probed.rootPath);
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() }, { repo });

  const requestedPaths = options?.paths?.length ? [...new Set(options.paths.map(safePath))] : null;
  const includedPaths = requestedPaths
    ? tree.files.filter(f => requestedPaths.includes(f.path)).map(f => f.path)
    : tree.files.map(f => f.path);

  const fp = computeWorktreeDiffFingerprint(probed.rootPath, includedPaths.length ? includedPaths : undefined);
  const diffFingerprint = fp?.diffFingerprint ?? 'clean-worktree';

  const gate = runLocalEngineeringGate(probed.rootPath, { changedFiles: tree.files, repository: repo });
  const contract = inspectLocalContributionContract(probed.rootPath, {
    changedPaths: includedPaths,
    repository: repo,
  });

  // 仅关联属于本次变更文件集合的受控写盘审计日志
  const includedSet = new Set(includedPaths);
  const allAudits = listLocalWriteAudits(owner, probed.rootPath, 100);
  const aiAssistedWrites = allAudits.filter(entry => includedSet.has(entry.filePath));
  const aiWrittenPaths = new Set(aiAssistedWrites.map(entry => entry.filePath));
  const humanModifiedPaths = includedPaths.filter(path => !aiWrittenPaths.has(path));

  // 查找并严格校验双版对照验证记录
  let verifyRecord: LocalPairedVerificationRecord | null = null;
  if (options?.localVerificationId) {
    verifyRecord = getLocalVerificationById(owner, options.localVerificationId);
  } else {
    verifyRecord = getLatestLocalVerification(owner, probed.rootPath);
  }

  let pairedVerification: AiContributionProvenance['pairedVerification'];
  if (verifyRecord) {
    const match = verifyRecordMatchesWorktree(
      verifyRecord,
      probed.rootPath,
      includedPaths.length ? includedPaths : undefined,
    );
    const commands = verifyRecord.baselineSteps.map((baseStep, idx) => {
      const candStep = verifyRecord.candidateSteps[idx];
      return {
        command: baseStep.command,
        role: baseStep.role,
        baselineExitCode: baseStep.exitCode,
        candidateExitCode: candStep?.exitCode ?? null,
        ok: Boolean(candStep?.ok),
      };
    });
    pairedVerification = {
      id: verifyRecord.id,
      verdict: verifyRecord.verdict,
      verdictTitle: verifyRecord.verdictTitle,
      mode: verifyRecord.mode,
      executionIsolation: verifyRecord.executionIsolation ?? 'host-worktree',
      diffFingerprint: verifyRecord.diffFingerprint,
      matchesCurrentWorktree: match.matched,
      commands,
      finishedAt: verifyRecord.finishedAt,
    };
  }

  const matchedCodeowners = contract.codeowners?.matchedOwners.map(item => item.owner) ?? [];
  const attestationStatement = pairedVerification?.matchesCurrentWorktree &&
    (pairedVerification.verdict === 'improved' || pairedVerification.verdict === 'regression-clean')
    ? '本溯源单中的门禁状态、文件差异指纹与双版同测试退出码均由 RepoCare 服务端基于本机真实执行记录机械生成，未由 AI 杜撰。'
    : '本溯源单如实反映当前工作树静态检查与写盘轨迹；尚未包含与当前工作树指纹严格匹配的通过态双版验证记录，请维护者按需复核测试。';

  const base: Omit<AiContributionProvenance, 'markdownEvidenceBlock'> = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    repoName: probed.repoName,
    branch: probed.branch,
    headSha: probed.headSha,
    ...(probed.detectedRemoteUrl ? { remoteRepoUrl: probed.detectedRemoteUrl } : {}),
    diffFingerprint,
    includedPaths,
    humanModifiedPaths,
    aiAssistedWrites,
    engineeringGate: {
      readyForPr: gate.readyForPr,
      passCount: gate.passCount,
      attentionCount: gate.attentionCount,
      blockerCount: gate.blockerCount,
      totalCount: gate.items.length,
      blockers: gate.items.filter(i => i.status === 'blocker').map(i => i.title),
    },
    ...(pairedVerification ? { pairedVerification } : {}),
    contributionCompliance: {
      dcoRequired: contract.dcoRequired,
      ...(contract.prTemplate ? { prTemplatePath: contract.prTemplate.path } : {}),
      ...(contract.repoLicense ? { repoLicense: contract.repoLicense.spdx } : {}),
      licenseStatus: contract.licenseCheck.status,
      matchedCodeowners,
    },
    attestationStatement,
  };

  return {
    ...base,
    markdownEvidenceBlock: buildVerifiedMarkdownEvidenceBlock(base),
  };
}

function buildHeuristicPrSemanticBody(params: {
  templateSections: string[];
  files: Array<{ path: string; kind: string; additions?: number; deletions?: number }>;
  issueRef?: string;
  issueTitle?: string;
  customHint?: string;
}): string {
  const { templateSections, files, issueRef, issueTitle, customHint } = params;
  const fileBullets = files
    .slice(0, 12)
    .map(file => `- \`${file.path}\`（${file.kind}，+${file.additions ?? 0}/-${file.deletions ?? 0}）`)
    .join('\n');

  if (templateSections.length > 0) {
    return templateSections
      .map(section => {
        const lower = section.toLowerCase();
        if (/summary|what|change|背景|摘要|改动|说明|描述/.test(lower)) {
          return `## ${section}\n\n${customHint?.trim() || (issueTitle ? `针对 ${issueRef ?? ''}「${issueTitle}」完成本地工作树改动。` : `更新 ${files.length} 个仓库文件。`)}\n\n${fileBullets}`;
        }
        if (/issue|related|关联|链接/.test(lower)) {
          return `## ${section}\n\n${issueRef ? `关联任务：${issueRef}${issueTitle ? ` — ${issueTitle}` : ''}` : '无显式关联 Issue，按本地开发变更提交。'}`;
        }
        if (/test|verify|测试|验证/.test(lower)) {
          return `## ${section}\n\n客观测试执行结果请直接参见下方由服务端锁定的「RepoCare 可信交付证据」附录（不在此处手工编造验证状态）。`;
        }
        return `## ${section}\n\n- 请结合本次改动补充该章节所需上下文。`;
      })
      .join('\n\n');
  }

  return [
    '## 改动摘要',
    '',
    customHint?.trim() || (issueTitle ? `处理 ${issueRef ?? ''}「${issueTitle}」并收敛受影响模块。` : `完成 ${files.length} 个工作树文件的更新。`),
    '',
    '## 主要变更文件',
    '',
    fileBullets,
    ...(issueRef ? ['', `## 关联 Issue`, '', issueRef] : []),
  ].join('\n');
}

/**
 * 结合上游 PULL_REQUEST_TEMPLATE.md + 本地真实 Diff 起草 PR 描述，
 * 并由服务端强制拼接锁定后的客观验证证据与 AI 贡献溯源单（语义段与客观证据段物理隔离）。
 */
export async function composePrDescriptionWithTemplate(
  owner: string,
  rootPath: string,
  input: LocalPrDescriptionInput = {},
  signal?: AbortSignal,
): Promise<LocalPrDescriptionDraft> {
  const probed = probeLocalGitDirectory(rootPath, { allowSubdirectory: false });
  const repo = openRepository(probed.rootPath);
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() }, { repo });
  if (tree.clean || tree.files.length === 0) {
    throw new Error('当前工作树没有未提交变更，无法起草 PR 描述。');
  }

  const requestedSet = input.paths?.length ? new Set(input.paths.map(safePath)) : null;
  const targetFiles = requestedSet
    ? tree.files.filter(f => requestedSet.has(f.path))
    : tree.files;
  if (!targetFiles.length) {
    throw new Error('所选路径在当前工作树中没有改动。');
  }

  const provenance = buildAiContributionProvenance(owner, probed.rootPath, {
    paths: targetFiles.map(f => f.path),
    localVerificationId: input.localVerificationId,
  });
  const contract = inspectLocalContributionContract(probed.rootPath, {
    changedPaths: targetFiles.map(f => f.path),
    repository: repo,
  });
  const activeBridge = getActiveBridgeTask(owner);
  const issueIdent = activeBridge?.status === 'active'
    ? (activeBridge.externalIssueIdent || activeBridge.issueNumber)
    : undefined;
  const issueRef = issueIdent ? `#${issueIdent}` : undefined;

  const defaultTitle = activeBridge?.status === 'active' && activeBridge.issueTitle
    ? `fix: ${activeBridge.issueTitle.slice(0, 56)} (${issueRef ?? ''})`.trim()
    : `chore(${probed.repoName}): 更新 ${targetFiles.length} 个本地工作树文件`;

  let title = defaultTitle;
  let semanticBody = buildHeuristicPrSemanticBody({
    templateSections: contract.prTemplate?.sections ?? [],
    files: targetFiles,
    issueRef,
    issueTitle: activeBridge?.issueTitle,
    customHint: input.customHint,
  });
  let engineMode: LocalPrDescriptionDraft['engineMode'] = 'template-heuristic';
  let modelLabel: string | undefined;

  const connection = selectedConnection(owner);
  if (connection) {
    try {
      const timeoutSignal = AbortSignal.timeout(18_000);
      const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const instruction = [
        '请仅依据提供的受限 Diff 摘要和上游 PR 模板章节，起草清晰专业的中文 Pull Request 语义说明。',
        '第一行以 `TITLE: <不超过 70 字的 PR 标题>` 开头，空一行后输出 Markdown 正文。',
        '严格禁止在正文中编造测试通过结论、退出码或覆盖率数字（客观测试证据将由系统在底部单独附加）。',
      ].join(' ');
      const raw = await assistant(
        owner,
        'local-pr-description',
        instruction,
        {
          templatePath: contract.prTemplate?.path,
          templateSections: contract.prTemplate?.sections ?? [],
          templateExcerpt: contract.prTemplate?.rawExcerpt?.slice(0, 1200),
          issueRef,
          issueTitle: activeBridge?.issueTitle,
          customHint: input.customHint,
          files: targetFiles.map(f => ({ path: f.path, kind: f.kind, additions: f.additions, deletions: f.deletions })),
          diffExcerpt: tree.diffPreview.slice(0, 6000),
        },
        [],
        mergedSignal,
      );
      const cleaned = raw.replace(/^```(?:markdown|md)?\r?\n/i, '').replace(/\r?\n```\s*$/, '').trim();
      if (cleaned) {
        const lines = cleaned.split(/\r?\n/);
        if (/^TITLE:\s*/i.test(lines[0])) {
          const parsedTitle = lines[0].replace(/^TITLE:\s*/i, '').trim().slice(0, 80);
          if (parsedTitle) title = parsedTitle;
          const bodyCandidate = lines.slice(1).join('\n').trim();
          if (bodyCandidate) semanticBody = bodyCandidate;
        } else {
          semanticBody = cleaned;
        }
        engineMode = 'ai-model';
        modelLabel = connection.modelId;
      }
    } catch {
      // 模型不可达时无缝回退至确定性模板合成
    }
  }

  const verifiedEvidenceBlock = input.includeProvenance === false ? '' : provenance.markdownEvidenceBlock;
  const fullMarkdown = verifiedEvidenceBlock
    ? `${semanticBody}\n\n---\n\n${verifiedEvidenceBlock}`
    : semanticBody;

  return {
    title,
    semanticBody,
    verifiedEvidenceBlock,
    fullMarkdown,
    ...(contract.prTemplate ? { templatePath: contract.prTemplate.path } : {}),
    matchedCodeowners: provenance.contributionCompliance.matchedCodeowners,
    engineMode,
    ...(modelLabel ? { modelLabel } : {}),
    provenance,
  };
}
