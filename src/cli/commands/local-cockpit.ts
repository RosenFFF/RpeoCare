import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CliCommandContext, CliCommandModule, ParsedCliArgs } from '../../contracts/cli-bridge';
import type { LocalCommitDraftInput } from '../../contracts/local-dev';
import { db } from '../../server/audit/store';
import { countUnpushedCommits } from '../../server/local/commit-history';
import { inspectLocalContributionContract } from '../../server/local/contribution-contract';
import { runLocalEngineeringGate } from '../../server/local/engineering-gate';
import { inspectLocalWorkingTree, probeLocalGitDirectory } from '../../server/local/git-tree';
import { resolveOutputFormat } from '../context';
import { formatCliTable } from '../formatters';

const localUsage = [
  'repocare local [status] [dir] [--format table|json|markdown] [--strict]',
  'repocare local contract [dir] [--format table|json]',
  'repocare local pre-review [dir] [--format table|json] [--strict] [--owner <owner>]',
  'repocare local provenance [dir] [--format markdown|json] [--owner <owner>]',
  'repocare local commit-draft [dir] [--type feat|fix|refactor|docs|test|chore] [--signoff] [--json] [--owner <owner>]',
];

function writeLocalUsage(ctx: Pick<CliCommandContext, 'stdout'>): void {
  ctx.stdout(['用法：', ...localUsage.map(line => `  ${line}`), ''].join('\n'));
}

export function resolveCliDraftOwner(args: ParsedCliArgs): string {
  const flagOwner = typeof args.flags.owner === 'string' ? args.flags.owner.trim() : '';
  if (flagOwner) return flagOwner;

  const environmentOwner = process.env.REPOCARE_CLI_OWNER?.trim();
  if (environmentOwner) return environmentOwner;

  try {
    const rows = db().prepare(`
      SELECT c.owner, c.state, c.secret
      FROM model_defaults d
      JOIN model_connections c ON c.owner = d.owner AND c.id = d.connection_id
    `).all() as Array<{ owner?: unknown; state?: unknown; secret?: unknown }>;

    const candidates = rows.flatMap(row => {
      if (typeof row.owner !== 'string' || !row.owner.trim() || typeof row.state !== 'string') return [];
      let state: { updatedAt?: unknown; hasKey?: unknown; enabled?: unknown; baseUrl?: unknown };
      try {
        state = JSON.parse(row.state) as typeof state;
      } catch {
        return [];
      }

      const baseUrl = typeof state.baseUrl === 'string' ? state.baseUrl.trim() : '';
      const localEndpoint = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::|\/|$)/i.test(baseUrl);
      const hasSecret = typeof row.secret === 'string' && row.secret.trim().length > 0;
      const enabled = state.enabled !== false && (state.enabled === true || state.hasKey === true || hasSecret || localEndpoint);
      if (!enabled) return [];

      const updatedAt = typeof state.updatedAt === 'string' ? Date.parse(state.updatedAt) : Number.NaN;
      return [{ owner: row.owner.trim(), updatedAt: Number.isFinite(updatedAt) ? updatedAt : Number.NEGATIVE_INFINITY }];
    });

    candidates.sort((left, right) => right.updatedAt - left.updatedAt);
    if (candidates[0]) return candidates[0].owner;
  } catch {
    // 本地数据库不可用时继续使用确定性回退所有者。
  }

  return 'cli-local-owner';
}

async function runLocalStatus(args: ParsedCliArgs, ctx: CliCommandContext, targetDir: string): Promise<number> {
  const format = resolveOutputFormat(args.flags, 'table');
  const strict = args.flags.strict === true;
  const probed = probeLocalGitDirectory(targetDir);
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() });
  const contract = inspectLocalContributionContract(probed.rootPath, {
    changedPaths: tree.files.map(f => f.path),
  });
  const gate = runLocalEngineeringGate(probed.rootPath, {
    changedFiles: tree.files,
    contributionContract: contract,
  });
  const unpushed = countUnpushedCommits(probed.rootPath);

  const stagedCount = tree.files.filter(f => f.staged).length;
  const unstagedCount = tree.files.filter(f => f.unstaged || f.kind === 'untracked').length;

  if (format === 'json') {
    ctx.stdout(
      JSON.stringify(
        {
          workspace: tree.workspace,
          clean: tree.clean,
          ahead: tree.ahead,
          behind: tree.behind,
          unpushed,
          stagedCount,
          unstagedCount,
          files: tree.files,
          contributionContract: contract,
          engineeringGate: gate,
        },
        null,
        2,
      ),
    );
    return strict && gate.blockerCount > 0 ? 1 : 0;
  }

  if (format === 'markdown') {
    const lines = [
      `## 本地开发态势 · ${tree.workspace.fullName}`,
      `- **目录**：\`${tree.workspace.rootPath}\``,
      `- **分支 / HEAD**：\`${tree.workspace.branch}\` (\`${tree.workspace.headSha.slice(0, 8)}\`) · 待推送提交：${unpushed}`,
      `- **工作树变更**：共 ${tree.files.length} 个文件（已暂存 ${stagedCount}，未暂存/未跟踪 ${unstagedCount}）`,
      `- **提交前门禁**：${gate.readyForPr ? '通过' : `存在 ${gate.blockerCount} 项阻断`}（通过 ${gate.passCount}/${gate.items.length}，关注 ${gate.attentionCount}）`,
      ...(contract.repoLicense ? [`- **开源准入**：主协议 \`${contract.repoLicense.spdx}\`${contract.dcoRequired ? ' · 要求 DCO Signed-off-by' : ''} · CI 白名单测试 ${contract.ciCandidateCommands.length} 条`] : []),
      '',
      `### ${gate.items.length} 项工程安全门禁`,
      ...gate.items.map(item => `- [${item.status.toUpperCase()}] **${item.title}**：${item.summary}`),
    ];
    ctx.stdout(lines.join('\n'));
    return strict && gate.blockerCount > 0 ? 1 : 0;
  }

  ctx.stdout(`本地开发主控台 · ${tree.workspace.fullName}`);
  ctx.stdout(`目录: ${tree.workspace.rootPath}`);
  ctx.stdout(
    `分支: ${tree.workspace.branch} @ ${tree.workspace.headSha.slice(0, 8)} | 领先: ${tree.ahead} | 落后: ${tree.behind} | 待推送: ${unpushed}`,
  );
  ctx.stdout(
    `变更: 共 ${tree.files.length} 个文件（已暂存 ${stagedCount}，未暂存 ${unstagedCount}）`,
  );
  if (contract.repoLicense || contract.dcoRequired || contract.ciCandidateCommands.length > 0) {
    ctx.stdout(
      `开源准入: 协议=${contract.repoLicense?.spdx || '未识别'} | DCO=${contract.dcoRequired ? '要求 Signed-off-by' : '可选'} | CI 测试命令=${contract.ciCandidateCommands.length} | PR 模板=${contract.prTemplate?.path || '无'}`,
    );
  }
  ctx.stdout('');

  if (tree.files.length > 0) {
    ctx.stdout(
      formatCliTable(
        ['状态', '暂存', '路径', '增量风险'],
        tree.files.slice(0, 20).map(file => [
          file.kind,
          file.staged && file.unstaged ? '部分暂存' : file.staged ? '已暂存' : '未暂存',
          file.path,
          file.riskSummary?.diffNewCount ? `+${file.riskSummary.diffNewCount} (${file.riskSummary.highestDiffSeverity})` : '0',
        ]),
      ),
    );
    ctx.stdout('');
  }

  ctx.stdout(`提交前 ${gate.items.length} 项工程安全门禁：`);
  ctx.stdout(
    formatCliTable(
      ['门禁项', '状态', '说明'],
      gate.items.map(item => [
        item.title,
        item.status === 'blocker' ? '阻断' : item.status === 'needs_attention' ? '关注' : item.status === 'pass' ? '通过' : '待定',
        item.summary,
      ]),
    ),
  );

  return strict && gate.blockerCount > 0 ? 1 : 0;
}

async function runLocalContract(args: ParsedCliArgs, ctx: CliCommandContext, targetDir: string): Promise<number> {
  const format = resolveOutputFormat(args.flags, 'table');
  const probed = probeLocalGitDirectory(targetDir);
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() });
  const contract = inspectLocalContributionContract(probed.rootPath, {
    changedPaths: tree.files.map(f => f.path),
  });

  if (format === 'json' || args.flags.json === true) {
    ctx.stdout(JSON.stringify(contract, null, 2));
    return 0;
  }

  ctx.stdout(`开源社区准入合同 · ${probed.fullName}`);
  ctx.stdout(
    formatCliTable(
      ['检查项', '结果'],
      [
        ['主仓库许可证', contract.repoLicense ? `${contract.repoLicense.spdx} (${contract.repoLicense.file})` : '未识别'],
        ['新增依赖许可兼容', `[${contract.licenseCheck.status}] ${contract.licenseCheck.summary}`],
        ['DCO 签章要求', contract.dcoRequired ? `要求 Signed-off-by (${contract.dcoSource || 'CONTRIBUTING.md'})` : '未检测到强制 DCO'],
        ['上游 PR 模板', contract.prTemplate ? `${contract.prTemplate.path} (${contract.prTemplate.sections.join(' / ') || '通用模板'})` : '未检测到'],
        ['匹配 CODEOWNERS', contract.codeowners?.matchedOwners.length ? contract.codeowners.matchedOwners.map(o => o.owner).join('、') : '无匹配'],
        ['CI 白名单测试命令', contract.ciCandidateCommands.length ? contract.ciCandidateCommands.map(c => c.command).join(' ; ') : '无'],
      ],
    ),
  );
  return 0;
}

async function runLocalPreReview(args: ParsedCliArgs, ctx: CliCommandContext, targetDir: string): Promise<number> {
  const format = resolveOutputFormat(args.flags, 'table');
  const strict = args.flags.strict === true;
  const probed = probeLocalGitDirectory(targetDir);
  const { runLocalMaintainerPreReview } = await import('../../server/local/maintainer-review');
  const report = await runLocalMaintainerPreReview(resolveCliDraftOwner(args), probed.rootPath);

  if (format === 'json' || args.flags.json === true) {
    ctx.stdout(JSON.stringify(report, null, 2));
    return strict && report.blockerCount > 0 ? 1 : 0;
  }

  ctx.stdout(`模拟上游维护者本地 Pre-Review · ${probed.fullName}`);
  ctx.stdout(report.summary);
  if (report.findings.length > 0) {
    ctx.stdout('');
    ctx.stdout(
      formatCliTable(
        ['级别', '分类', '路径', '意见'],
        report.findings.map(item => [
          item.severity,
          item.category,
          item.line ? `${item.path}:${item.line}` : item.path,
          item.title,
        ]),
      ),
    );
  }
  return strict && report.blockerCount > 0 ? 1 : 0;
}

async function runLocalProvenance(args: ParsedCliArgs, ctx: CliCommandContext, targetDir: string): Promise<number> {
  const format = resolveOutputFormat(args.flags, 'markdown');
  const probed = probeLocalGitDirectory(targetDir);
  const { buildAiContributionProvenance } = await import('../../server/local/provenance');
  const provenance = buildAiContributionProvenance(resolveCliDraftOwner(args), probed.rootPath);

  if (format === 'json' || args.flags.json === true) {
    ctx.stdout(JSON.stringify(provenance, null, 2));
    return 0;
  }

  ctx.stdout(provenance.markdownEvidenceBlock);
  return 0;
}

async function runCommitDraft(args: ParsedCliArgs, ctx: CliCommandContext, targetDir: string): Promise<number> {
  const probed = probeLocalGitDirectory(targetDir);
  const rawType = typeof args.flags.type === 'string' ? args.flags.type.trim() : 'auto';
  const allowedTypes = new Set(['auto', 'feat', 'fix', 'refactor', 'docs', 'test', 'chore', 'perf']);
  const preferredType = (allowedTypes.has(rawType) ? rawType : 'auto') as NonNullable<
    LocalCommitDraftInput['preferredType']
  >;
  const signoff = args.flags.signoff === true || args.flags.s === true ? true : undefined;

  const { composeLocalCommitDraft } = await import('../../server/local/ai-composer');
  const draft = await composeLocalCommitDraft(resolveCliDraftOwner(args), probed.rootPath, {
    preferredType,
    attachIssue: false,
    ...(signoff ? { signoff: true } : {}),
  });

  if (args.flags.json === true || args.flags.format === 'json') {
    ctx.stdout(JSON.stringify(draft, null, 2));
    return 0;
  }

  ctx.stdout(draft.fullMessage);
  return 0;
}

export const localCockpitCommand: CliCommandModule = {
  name: 'local',
  summary: '检视本机工作树、7 项工程门禁、开源准入合同、模拟维护者 Pre-Review、可信溯源单与规范 Commit 起草',
  usage: localUsage,
  async run(args: ParsedCliArgs, ctx: CliCommandContext): Promise<number> {
    const sub = args.subcommand || 'status';

    if (sub === 'help' || sub === '--help' || sub === '-h' || args.flags.help === true || args.flags['-h'] === true) {
      writeLocalUsage(ctx);
      return 0;
    }

    if (sub === 'status' || sub === 'commit-draft' || sub === 'contract' || sub === 'pre-review' || sub === 'provenance') {
      const targetDir = resolve(ctx.cwd, args.positionals[0] || '.');
      if (sub === 'commit-draft') return runCommitDraft(args, ctx, targetDir);
      if (sub === 'contract') return runLocalContract(args, ctx, targetDir);
      if (sub === 'pre-review') return runLocalPreReview(args, ctx, targetDir);
      if (sub === 'provenance') return runLocalProvenance(args, ctx, targetDir);
      return runLocalStatus(args, ctx, targetDir);
    }

    const looksLikePath = sub === '.'
      || sub === '..'
      || sub.includes('/')
      || sub.includes('\\')
      || /^[a-z]:/i.test(sub)
      || existsSync(resolve(ctx.cwd, sub));
    if (looksLikePath) return runLocalStatus(args, ctx, resolve(ctx.cwd, sub));

    ctx.stderr([
      `未知的 local 子命令或不存在的目录：${sub}`,
      '用法：',
      ...localUsage.map(line => `  ${line}`),
    ].join('\n'));
    return 2;
  },
};
