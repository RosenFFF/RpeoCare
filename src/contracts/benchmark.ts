import type {
  RequirementOutcome,
  VerificationEcosystem,
  VerificationFramework,
} from './maintenance-verification';
import type { EvidenceContext, EvidenceJob } from '@/shared/lib/maintenance-verification';

/** 单条跨仓库双版同测试对照基准记录 */
export interface BenchmarkCaseRecord {
  id: string;
  repository: string;
  repoUrl: string;
  issueUrl: string;
  issueTitle: string;
  ref: string;
  ecosystem: VerificationEcosystem;
  framework: VerificationFramework;
  date: string;
  /** archived-docker-run 表示历史隔离容器归档；local-fixture-replay 表示基于固定提交最小复现夹具的实机多轮对照记录 */
  provenance: 'archived-docker-run' | 'local-fixture-replay';
  sourceIndex: string;
  sourceSha256: string;
  recordedState: RequirementOutcome;
  expectedDecisionTone: 'success' | 'danger' | 'warning' | 'unknown';
  regressed: boolean;
  summaryZh: string;
  patchDiff: string;
  sharedTestCode: string;
  metrics: {
    attemptsPerVersion: number;
    baselineDurationMs: number;
    patchedDurationMs: number;
    changedFiles: number;
    diffLines: number;
  };
  context: EvidenceContext;
  jobs: EvidenceJob[];
}

/** 40 个跨语言公开仓库（Python/JS/Go/Rust 各 10 个）治理体检与草稿复检汇总 */
export interface GovernanceBenchmarkSummary {
  totalRepositories: number;
  languages: Record<string, number>;
  totalChecks: number;
  passed: number;
  needsAttention: number;
  undetermined: number;
  repeatConsistency: string;
  draftedFiles: number;
  draftReauditPassed: number;
  categories: {
    label: string;
    detected: number;
    needsAttention: number;
    undetermined: number;
    total: number;
  }[];
}

/** 公开离线复核基准总索引（对应 /evidence/benchmark-index.json） */
export interface MiniBenchmarkIndex {
  schemaVersion: 1;
  generatedAt: string;
  title: string;
  scopeNote: string;
  totals: {
    cases: number;
    pythonCases: number;
    nodeCases: number;
    verifiedPass: number;
    regressionsCaught: number;
    stillFailing: number;
    blocked: number;
    totalPairedAttempts: number;
  };
  governanceCohort: GovernanceBenchmarkSummary;
  cases: BenchmarkCaseRecord[];
}
