import first from '../../../public/evidence/dotenv-first.json';
import revised from '../../../public/evidence/dotenv-revised.json';
import blocked from '../../../public/evidence/dotenv-blocked.json';
import benchmarkRaw from '../../../public/evidence/benchmark-index.json';
import {
  assessVerification,
  requirementOutcomeLabels,
  verificationCoverage,
  type EvidenceContext,
  type EvidenceJob,
} from '../../shared/lib/maintenance-verification';
import type { RequirementOutcome, VerificationFramework } from '../../contracts/maintenance-verification';
import type { BenchmarkCaseRecord, MiniBenchmarkIndex } from '../../contracts/benchmark';

interface ArchivedRun {
  date: string;
  issue: string;
  ref: string;
  sourceIndex: string;
  sourceSha256: string;
  recordedState: RequirementOutcome;
  context: EvidenceContext;
  jobs: EvidenceJob[];
}

export const evidenceCases = [
  { id: 'first', label: '首版候选', record: first as ArchivedRun },
  { id: 'revised', label: '反馈后修订', record: revised as ArchivedRun },
  { id: 'blocked', label: '另一组测试的环境记录', record: blocked as ArchivedRun },
];

export const benchmarkIndex = benchmarkRaw as MiniBenchmarkIndex;

export const frameworkLabels: Record<VerificationFramework, string> = {
  pytest: 'Python · pytest',
  unittest: 'Python · unittest',
  'node-test': 'Node.js · node --test',
  'tsx-test': 'TypeScript · tsx --test',
  vitest: 'TypeScript · vitest',
};

const commandNames: Record<string, string> = {
  test_override_true: '重新加载时，插值应使用当前文件的值',
  test_normal: '普通变量仍能正常读取',
  test_override_false: '关闭覆盖时，应保留已有环境值',
  test_issue_256_override_interpolates_with_current_file_values: '重新加载时，插值应使用当前文件的值',
  test_issue_256_no_override_keeps_existing_interpolated_value: '关闭覆盖时，应保留已有环境值',
  test_target: '报告的目标缺陷行为检查',
};

function describeCommand(command: string, isTarget: boolean) {
  const tail = command.split('::').pop()?.split(' ')[0] ?? '';
  if (tail in commandNames) {
    if (tail === 'test_normal' && !command.includes('test_repocare_independent.py')) {
      return '正常行为与边界回归检查';
    }
    return commandNames[tail];
  }
  if (command.includes('.test_target') || command.includes('--test-name-pattern=target')) {
    return '报告的目标缺陷行为检查';
  }
  if (command.includes('.test_normal') || command.includes('--test-name-pattern=normal')) {
    return '正常行为与边界回归检查';
  }
  return isTarget ? `目标检查（${command}）` : command;
}

function outcomes(job: EvidenceJob | undefined, command: string) {
  return (job?.attemptHistory ?? []).map(attempt => {
    const step = attempt.steps?.find(entry => entry.phase === 'verify' && entry.command === command);
    if (!step || step.code === undefined) return '无记录';
    if (step.failureKind === 'dependencies' || step.failureKind === 'collection') return '受阻';
    if (step.ok && step.code === 0) return '通过';
    return step.failureKind === 'assertion' ? '断言失败' : '未通过';
  });
}

export function replayEvidence({ context, jobs }: Pick<ArchivedRun, 'context' | 'jobs'>) {
  const assessment = assessVerification(context, jobs);
  const coverage = verificationCoverage(context, jobs);
  const regressed = coverage.results.some(result => result.regressed);
  const verified = assessment.state === 'improved' && coverage.state === 'passed';
  const targets = context.requirements.map(requirement => requirement.command);
  const paired = (role: EvidenceJob['verificationRole']) =>
    jobs.find(job => job.verificationRole === role && job.verification?.pairId === context.pairId);
  const rows = [...new Set([...targets, ...context.regressionCommands])].map(command => {
    const isTarget = targets.includes(command);
    return {
      command,
      label: describeCommand(command, isTarget),
      kind: isTarget ? '目标' : '正常行为',
      baseline: outcomes(paired('baseline'), command),
      candidate: outcomes(paired('patched'), command),
    };
  });
  return {
    assessment,
    coverage,
    rows,
    regressed,
    verified,
    title: regressed ? '候选引入回归' : verified ? '所列检查通过' : requirementOutcomeLabels[assessment.state],
    reason: regressed ? coverage.detail : assessment.reason,
    tone: regressed || assessment.state === 'still-failing' ? 'danger' : verified ? 'success' : 'neutral',
  };
}

export function replayBenchmarkCase(item: BenchmarkCaseRecord) {
  return replayEvidence({ context: item.context, jobs: item.jobs });
}
