import { isUtf8 } from 'node:buffer';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { LocalContributionContract, LocalGateCheckStatus } from '../../contracts/local-dev';
import { currentHead, locateFile, openRepository, workingText } from './git-tree';
import { tryParseLocalTestCommand } from './test-command-policy';

type RepositoryHandle = ReturnType<typeof openRepository>;
const unbornHead = '0'.repeat(40);
const maxSmallDocBytes = 64 * 1024;

function pathInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function readSafeRepoText(root: string, relPath: string, maxBytes = maxSmallDocBytes): string | null {
  try {
    const located = locateFile(root, relPath);
    if (!located || !located.stat.isFile() || located.stat.isSymbolicLink()) return null;
    if (located.stat.size > maxBytes) return null;
    return workingText(located, maxBytes);
  } catch {
    return null;
  }
}

function readHeadText(repo: RepositoryHandle | undefined, relPath: string): string | null {
  if (!repo) return null;
  try {
    if (currentHead(repo) === unbornHead) return null;
    const raw = repo.git(['show', '--no-ext-diff', '--no-textconv', `HEAD:${relPath}`], 1);
    if (!raw.length || raw.includes(0) || !isUtf8(raw)) return null;
    return raw.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * 静态解析 `.github/workflows/*.yml` 与 `.gitee/workflows/*.yml` 中的 `run:` 命令，
 * 仅保留通过受控测试白名单校验的安全命令。
 */
function extractCiWorkflows(root: string): {
  ciWorkflows: LocalContributionContract['ciWorkflows'];
  ciCandidateCommands: LocalContributionContract['ciCandidateCommands'];
} {
  const workflowDirs = ['.github/workflows', '.gitee/workflows'];
  const ciWorkflows: LocalContributionContract['ciWorkflows'] = [];
  const ciCandidateCommands: LocalContributionContract['ciCandidateCommands'] = [];
  const seenCommands = new Set<string>();

  for (const dirRel of workflowDirs) {
    const dirAbs = join(root, ...dirRel.split('/'));
    const stat = lstatSync(dirAbs, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
    try {
      if (!pathInside(root, realpathSync.native(dirAbs))) continue;
    } catch {
      continue;
    }

    let entries: string[];
    try {
      entries = readdirSync(dirAbs)
        .filter(name => /\.ya?ml$/i.test(name))
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 12);
    } catch {
      continue;
    }

    for (const fileName of entries) {
      const relFile = `${dirRel}/${fileName}`;
      const content = readSafeRepoText(root, relFile, 128 * 1024);
      if (!content) continue;

      const rawCommands = extractRunCommandsFromWorkflowYaml(content);
      const safeCommands: string[] = [];
      let skippedCount = 0;

      for (const rawCmd of rawCommands) {
        const cleaned = normalizeCiCommand(rawCmd);
        if (!cleaned) continue;
        const parsed = tryParseLocalTestCommand(cleaned);
        if (!parsed) {
          skippedCount += 1;
          continue;
        }
        if (!safeCommands.includes(parsed.command)) {
          safeCommands.push(parsed.command);
        }
        if (!seenCommands.has(parsed.command)) {
          seenCommands.add(parsed.command);
          ciCandidateCommands.push({
            command: parsed.command,
            workflowFile: relFile,
            ecosystem: parsed.ecosystem,
            framework: parsed.framework,
          });
        }
      }

      if (safeCommands.length > 0 || skippedCount > 0) {
        ciWorkflows.push({ file: relFile, commands: safeCommands, skippedCount });
      }
    }
  }

  return { ciWorkflows, ciCandidateCommands };
}

function normalizeCiCommand(raw: string): string {
  const trimmed = raw
    .replace(/^\s*(?:CI=\S+\s+|NODE_ENV=\S+\s+)+/i, '')
    .replace(/\s+#.*$/, '')
    .trim();
  if (!trimmed || trimmed.startsWith('#')) return '';
  return trimmed;
}

function extractRunCommandsFromWorkflowYaml(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const commands: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = /^(\s*)(?:-\s*)?run\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const baseIndent = match[1].length + (line.trimStart().startsWith('-') ? 2 : 0);
    const value = match[2].trim();
    if (!value) continue;

    if (/^[|>][+-]?\d*$/.test(value)) {
      let blockIndent: number | null = null;
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j];
        if (!nextLine.trim()) continue;
        const nextIndent = nextLine.length - nextLine.trimStart().length;
        if (nextIndent <= baseIndent) {
          i = j - 1;
          break;
        }
        if (blockIndent === null) blockIndent = nextIndent;
        const trimmed = nextLine.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          commands.push(trimmed);
        }
        i = j;
      }
    } else {
      const unquoted = value.replace(/^['"]|['"]$/g, '').trim();
      if (unquoted) commands.push(unquoted);
    }
  }

  return commands;
}

/** 探测并结构化解析上游 PULL_REQUEST_TEMPLATE.md */
function extractPrTemplate(root: string): LocalContributionContract['prTemplate'] {
  const candidates = [
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/pull_request_template.md',
    '.gitee/PULL_REQUEST_TEMPLATE.md',
    'docs/PULL_REQUEST_TEMPLATE.md',
    'PULL_REQUEST_TEMPLATE.md',
  ];

  for (const relPath of candidates) {
    const content = readSafeRepoText(root, relPath, 48 * 1024);
    if (!content) continue;
    const sections = content
      .split(/\r?\n/)
      .map(line => /^#{1,4}\s+(.+)$/.exec(line.trim())?.[1]?.trim())
      .filter((heading): heading is string => Boolean(heading))
      .slice(0, 12);

    return {
      path: relPath,
      sections,
      rawExcerpt: content.trim().slice(0, 2000),
    };
  }
  return undefined;
}

function compileCodeownerPattern(pattern: string): RegExp | null {
  let clean = pattern.trim();
  if (!clean) return null;
  const anchored = clean.startsWith('/');
  if (anchored) clean = clean.slice(1);
  const dirOnly = clean.endsWith('/');
  if (dirOnly) clean = clean.slice(0, -1);

  const escaped = clean
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\*\\\*\//g, '(?:.+/)?')
    .replace(/\\\*\\\*/g, '.*')
    .replace(/\\\*/g, '[^/]*')
    .replace(/\\\?/g, '[^/]');

  const prefix = anchored || clean.includes('/') ? '^' : '(?:^|/)';
  const suffix = dirOnly ? '(?:/.*)?$' : '(?:/.*)?$';
  try {
    return new RegExp(`${prefix}${escaped}${suffix}`);
  } catch {
    return null;
  }
}

/** 解析 CODEOWNERS 并匹配受影响文件路径的负责审阅者（遵循后置规则覆盖原则） */
function extractCodeowners(root: string, targetPaths: string[]): LocalContributionContract['codeowners'] {
  const candidates = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS', '.gitee/CODEOWNERS'];
  for (const relPath of candidates) {
    const content = readSafeRepoText(root, relPath, 64 * 1024);
    if (!content) continue;

    const rules: Array<{ regex: RegExp; owners: string[] }> = [];
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const tokens = line.split(/\s+/).filter(Boolean);
      if (tokens.length < 2) continue;
      const [pattern, ...owners] = tokens;
      const validOwners = owners.filter(o => /^[@A-Za-z0-9._/-]+$/.test(o));
      if (!validOwners.length) continue;
      const regex = compileCodeownerPattern(pattern);
      if (regex) rules.push({ regex, owners: validOwners });
    }

    const ownerToPaths = new Map<string, Set<string>>();
    for (const path of [...new Set(targetPaths)]) {
      const normalized = path.replace(/^\/+/, '');
      let matched: string[] = [];
      for (const rule of rules) {
        if (rule.regex.test(normalized)) {
          matched = rule.owners;
        }
      }
      for (const owner of matched) {
        let set = ownerToPaths.get(owner);
        if (!set) {
          set = new Set<string>();
          ownerToPaths.set(owner, set);
        }
        set.add(normalized);
      }
    }

    const matchedOwners = [...ownerToPaths.entries()]
      .map(([owner, paths]) => ({ owner, paths: [...paths].sort() }))
      .sort((a, b) => b.paths.length - a.paths.length || a.owner.localeCompare(b.owner));

    return {
      path: relPath,
      ruleCount: rules.length,
      matchedOwners,
    };
  }
  return undefined;
}

/** 检测 CONTRIBUTING 文档中的 DCO（Signed-off-by）要求 */
function detectDcoRequirement(root: string): { dcoRequired: boolean; dcoSource?: string } {
  for (const relPath of ['CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md']) {
    const content = readSafeRepoText(root, relPath, 48 * 1024);
    if (!content) continue;
    if (/signed-off-by|\bdco\b|developer\s+certificate\s+of\s+origin|--signoff|git\s+commit\s+-s\b/i.test(content)) {
      return { dcoRequired: true, dcoSource: relPath };
    }
  }
  return { dcoRequired: false };
}

type LicenseCategory = 'permissive' | 'weak-copyleft' | 'strong-copyleft' | 'unknown';

function classifySpdxLicense(raw: string): { spdx: string; category: LicenseCategory } {
  const norm = raw.trim().toUpperCase();
  if (!norm) return { spdx: 'UNKNOWN', category: 'unknown' };
  if (/\bAGPL(?:-[0-9.]+)?/.test(norm) || /AFFERO\s+GENERAL\s+PUBLIC\s+LICENSE/.test(norm)) {
    return { spdx: 'AGPL-3.0', category: 'strong-copyleft' };
  }
  if (/\bLGPL(?:-[0-9.]+)?/.test(norm) || /LESSER\s+GENERAL\s+PUBLIC\s+LICENSE/.test(norm)) {
    return { spdx: 'LGPL-3.0', category: 'weak-copyleft' };
  }
  if (/\bGPL(?:-[0-9.]+)?/.test(norm) || /GNU\s+GENERAL\s+PUBLIC\s+LICENSE/.test(norm)) {
    return { spdx: norm.includes('2') ? 'GPL-2.0' : 'GPL-3.0', category: 'strong-copyleft' };
  }
  if (/\bMPL(?:-[0-9.]+)?/.test(norm) || /MOZILLA\s+PUBLIC\s+LICENSE/.test(norm)) {
    return { spdx: 'MPL-2.0', category: 'weak-copyleft' };
  }
  if (/\bAPACHE(?:-[0-9.]+)?/.test(norm) || /APACHE\s+LICENSE/.test(norm)) {
    return { spdx: 'Apache-2.0', category: 'permissive' };
  }
  if (/\bMIT\b/.test(norm) || /PERMISSION\s+IS\s+HEREBY\s+GRANTED,\s+FREE\s+OF\s+CHARGE/.test(norm)) {
    return { spdx: 'MIT', category: 'permissive' };
  }
  if (/\bISC\b/.test(norm)) {
    return { spdx: 'ISC', category: 'permissive' };
  }
  if (/\bBSD(?:-[0-9]-CLAUSE)?/.test(norm) || /REDISTRIBUTION\s+AND\s+USE\s+IN\s+SOURCE\s+AND\s+BINARY\s+FORMS/.test(norm)) {
    return { spdx: 'BSD-3-Clause', category: 'permissive' };
  }
  return { spdx: raw.trim().slice(0, 40), category: 'unknown' };
}

function detectRepositoryLicense(root: string): LocalContributionContract['repoLicense'] {
  // 1. 优先读根目录 LICENSE 文件
  for (const file of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING']) {
    const content = readSafeRepoText(root, file, 32 * 1024);
    if (!content) continue;
    const classified = classifySpdxLicense(content.slice(0, 1500));
    return { spdx: classified.spdx, file, category: classified.category };
  }
  // 2. 回退读取 package.json 中的 license 字段
  const pkgText = readSafeRepoText(root, 'package.json', 32 * 1024);
  if (pkgText) {
    try {
      const parsed = JSON.parse(pkgText) as { license?: unknown };
      if (typeof parsed.license === 'string' && parsed.license.trim()) {
        const classified = classifySpdxLicense(parsed.license);
        return { spdx: classified.spdx, file: 'package.json', category: classified.category };
      }
    } catch { /* 忽略无法解析的 package.json */ }
  }
  return undefined;
}

function isLicenseCompatible(repoCategory: LicenseCategory, depCategory: LicenseCategory): { compatible: boolean; reason?: string } {
  if (repoCategory === 'unknown' || depCategory === 'unknown' || depCategory === 'permissive') {
    return { compatible: true };
  }
  if (repoCategory === 'permissive' && depCategory === 'strong-copyleft') {
    return {
      compatible: false,
      reason: '主仓库为宽松许可证（如 MIT/Apache/BSD），直接引入强传染 Copyleft（GPL/AGPL）依赖存在开源协议冲突风险。',
    };
  }
  if (repoCategory === 'permissive' && depCategory === 'weak-copyleft') {
    return {
      compatible: false,
      reason: '主仓库为宽松许可证，新增弱传染（LGPL/MPL）依赖需确认动态链接或源码公开边界。',
    };
  }
  return { compatible: true };
}

function readInstalledNodePackageLicense(root: string, depName: string): string | undefined {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(depName)) return undefined;
  const target = join(root, 'node_modules', ...depName.split('/'), 'package.json');
  try {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) return undefined;
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as { license?: unknown };
    if (typeof parsed.license === 'string' && parsed.license.trim()) return parsed.license.trim();
    if (parsed.license && typeof parsed.license === 'object' && typeof (parsed.license as { type?: unknown }).type === 'string') {
      return String((parsed.license as { type: string }).type).trim();
    }
  } catch { /* 依赖未安装或无 license 字段 */ }
  return undefined;
}

/** 校验工作树相对 HEAD 新增的第三方依赖是否与主仓库开源许可证兼容 */
function inspectDependencyLicenses(
  root: string,
  repo: RepositoryHandle | undefined,
  repoLicense: LocalContributionContract['repoLicense'],
  changedPaths: string[],
): LocalContributionContract['licenseCheck'] {
  const manifestsTouched = changedPaths.filter(p => p === 'package.json' || p === 'Cargo.toml' || p === 'pyproject.toml');
  if (!manifestsTouched.length) {
    return {
      status: 'pass',
      summary: repoLicense
        ? `当前变更未新增依赖清单条目（主仓库协议：${repoLicense.spdx}）。`
        : '当前未提交变更未涉及依赖清单改动。',
      addedDependencies: [],
    };
  }

  const addedDependencies: LocalContributionContract['licenseCheck']['addedDependencies'] = [];
  const repoCat: LicenseCategory = repoLicense?.category ?? 'unknown';

  if (manifestsTouched.includes('package.json')) {
    const currentPkgText = readSafeRepoText(root, 'package.json', 128 * 1024);
    const headPkgText = readHeadText(repo, 'package.json');
    try {
      const currentPkg = currentPkgText ? (JSON.parse(currentPkgText) as Record<string, unknown>) : {};
      const headPkg = headPkgText ? (JSON.parse(headPkgText) as Record<string, unknown>) : {};
      const collectDeps = (pkg: Record<string, unknown>) => {
        const names = new Set<string>();
        for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
          const obj = pkg[section];
          if (obj && typeof obj === 'object') {
            for (const key of Object.keys(obj as Record<string, unknown>)) names.add(key);
          }
        }
        return names;
      };
      const headDeps = collectDeps(headPkg);
      const currentDeps = collectDeps(currentPkg);
      for (const name of currentDeps) {
        if (headDeps.has(name)) continue;
        const depLicenseRaw = readInstalledNodePackageLicense(root, name);
        const classified = depLicenseRaw ? classifySpdxLicense(depLicenseRaw) : { spdx: '未安装/未知', category: 'unknown' as const };
        const check = isLicenseCompatible(repoCat, classified.category);
        addedDependencies.push({
          name,
          manifest: 'package.json',
          license: depLicenseRaw || undefined,
          compatible: check.compatible,
          ...(check.reason ? { reason: check.reason } : {}),
        });
      }
    } catch {
      return {
        status: 'needs_attention',
        summary: 'package.json 无法解析，暂无法核验新增依赖的开源许可证兼容性。',
        addedDependencies: [],
      };
    }
  }

  if (!addedDependencies.length) {
    return {
      status: 'pass',
      summary: repoLicense
        ? `依赖清单虽有改动但未新增运行时依赖（主仓库协议：${repoLicense.spdx}）。`
        : '依赖清单改动未新增运行时依赖。',
      addedDependencies: [],
    };
  }

  const incompatible = addedDependencies.filter(item => !item.compatible);
  const strongConflict = incompatible.some(item => item.license && classifySpdxLicense(item.license).category === 'strong-copyleft');

  if (strongConflict) {
    return {
      status: 'blocker',
      summary: `检测到新增强传染许可证依赖（${incompatible.map(i => `${i.name}:${i.license}`).join('、')}）与主仓库 ${repoLicense?.spdx ?? ''} 存在开源协议冲突。`,
      addedDependencies,
    };
  }
  if (incompatible.length > 0) {
    return {
      status: 'needs_attention',
      summary: `检测到新增弱传染许可证依赖（${incompatible.map(i => `${i.name}:${i.license}`).join('、')}），请人工复核主仓库 ${repoLicense?.spdx ?? ''} 兼容要求。`,
      addedDependencies,
    };
  }

  const status: LocalGateCheckStatus = 'pass';
  return {
    status,
    summary: `新增 ${addedDependencies.length} 项依赖均未发现与主仓库（${repoLicense?.spdx ?? '未识别'}）冲突的许可证。`,
    addedDependencies,
  };
}

/**
 * 零联网静态抽取本地仓库的开源社区准入合同：
 * CI Workflow 白名单命令、PR 模板章节、CODEOWNERS 匹配负责人、DCO 签章要求及依赖许可证兼容性。
 */
export function inspectLocalContributionContract(
  rootPath: string,
  options?: {
    changedPaths?: string[];
    impactedPaths?: string[];
    repository?: RepositoryHandle;
  },
): LocalContributionContract {
  let root = resolve(rootPath);
  try {
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (stat?.isDirectory() && !stat.isSymbolicLink()) root = realpathSync.native(root);
  } catch { /* 保留解析路径 */ }

  let repo = options?.repository;
  if (!repo) {
    try {
      repo = openRepository(root);
    } catch { /* 非 Git 目录仍可执行静态文件检查 */ }
  }

  const changedPaths = options?.changedPaths ?? [];
  const allTargetPaths = [...new Set([...changedPaths, ...(options?.impactedPaths ?? [])])];

  const { ciWorkflows, ciCandidateCommands } = extractCiWorkflows(root);
  const prTemplate = extractPrTemplate(root);
  const codeowners = extractCodeowners(root, allTargetPaths);
  const { dcoRequired, dcoSource } = detectDcoRequirement(root);
  const repoLicense = detectRepositoryLicense(root);
  const licenseCheck = inspectDependencyLicenses(root, repo, repoLicense, changedPaths);

  return {
    inspectedAt: new Date().toISOString(),
    ciWorkflows,
    ciCandidateCommands,
    ...(prTemplate ? { prTemplate } : {}),
    ...(codeowners ? { codeowners } : {}),
    dcoRequired,
    ...(dcoSource ? { dcoSource } : {}),
    ...(repoLicense ? { repoLicense } : {}),
    licenseCheck,
  };
}
