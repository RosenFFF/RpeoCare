import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { ensureSameOrigin, errorResponse, jsonResponse, session, smallJson } from '@/server/audit/http';
import { getRun } from '@/server/audit/store';
import { allowsLocalWorkspaceRequest } from '@/server/local/access-guard';
import { getActiveBridgeTask, getLocalWorkspace } from '@/server/local/bridge-service';
import { writeControlledLocalFile } from '@/server/local/controlled-write';
import { buildLocalWorkspaceRepoUrl, inspectLocalWorkingTree } from '@/server/local/git-tree';
import { getOverview } from '@/server/workbench/overview';
import {
  createDraft,
  getAvailableStudioProjects,
  getStudioProject,
  previousDraft,
  saveProject,
  workbenchTransaction,
} from '@/server/workbench/store';
import { selectedConnection } from '@/server/models/run-config';
import { buildOrGetRagIndex, searchChunksHybrid } from '@/server/rag/engine';
import {
  analyzeModuleArchitecture,
  computeBlastRadius,
  computeDiffBlastRadius,
  extractApiEndpoints,
  summarizeFileRisks,
} from '@/server/studio/analyzers';
import {
  applyPatchToProjectFile,
  findSampleProjectById,
  inferLanguageFromPath,
  readSingleProjectFileLive,
  resolveProjectFiles,
  saveLocalWorkspaceFiles,
} from '@/server/studio/sample-projects';
import { runSandboxTestsForFile, simulateApiEndpoint } from '@/server/studio/sandbox-runner';
import { buildSecurityPatchedFile, runSecurityAndHallucinationGuard } from '@/server/studio/security-guard';
import type {
  StudioApplyPatchResponse,
  StudioContextResponse,
  StudioProjectFile,
} from '@/contracts/studio';
import type { LocalControlledWriteResult } from '@/contracts/local-dev';
import type { Project } from '@/contracts/workbench';
import { isCliSnapshotWorkspace, type LocalWorkspaceState, type WorkspaceZone } from '@/contracts/zones';

export const runtime = 'nodejs';

function parseRequestedZone(value: unknown): WorkspaceZone | undefined {
  return value === 'local' || value === 'remote' ? value : undefined;
}

function allowsDiskWrite(request: NextRequest) {
  return allowsLocalWorkspaceRequest(request);
}

function isMountedWorkspace(workspace: LocalWorkspaceState | null, project: Project): workspace is LocalWorkspaceState {
  return Boolean(workspace?.rootPath && project.sourceKind === 'local' && project.localPath === workspace.rootPath &&
    !isCliSnapshotWorkspace(workspace));
}

/**
 * GET /api/workbench/studio
 * 获取已连接项目的源码、路由及索引摘要（支持 ?zone=local|remote 双域切换）。
 */
export async function GET(request: NextRequest) {
  try {
    const owner = session(request);
    const requestedZone = parseRequestedZone(request.nextUrl.searchParams.get('zone'));
    const project = owner ? getStudioProject(owner, requestedZone) : null;
    const availableProjects = owner ? getAvailableStudioProjects(owner) : { local: null, remote: null };
    const connection = owner ? selectedConnection(owner) : null;
    const localWorkspace = owner ? getLocalWorkspace(owner) : null;
    const bridge = owner ? getActiveBridgeTask(owner) : null;
    const activeBridge = bridge?.status === 'active' ? bridge : null;

    if (!owner || !project) {
      const overview = owner ? getOverview(owner) : null;
      const verifying = overview?.project && !overview.project.sourceKind && overview.latestRun && ['queued', 'running'].includes(overview.latestRun.status);
      const emptyZone = requestedZone ?? (availableProjects.local ? 'local' : availableProjects.remote ? 'remote' : undefined);
      const empty: StudioContextResponse = {
        ...(emptyZone ? { activeZone: emptyZone } : {}),
        availableProjects,
        project: null,
        ...(verifying ? { verifyingProject: overview.project!.fullName } : {}),
        files: [],
        ragIndex: null,
        modelConfigured: Boolean(connection),
        modelName: connection ? `${connection.name} (${connection.modelId})` : undefined,
        endpointsPreview: [],
        architectureGraph: { nodes: [], edges: [], reverseEdgeCount: 0, cyclePaths: [] },
        fileRisks: [],
        localWorkingTree: null,
        activeBridge,
      };
      return jsonResponse(empty);
    }

    const activeZone: WorkspaceZone =
      requestedZone === 'remote' && !project.localPath
        ? 'remote'
        : project.sourceKind === 'local'
          ? 'local'
          : 'remote';
    const resolved = await resolveProjectFiles(owner, project.repoUrl, project.branch || 'main', request.signal, activeZone);
    const { summary } = resolved.files.length > 0
      ? buildOrGetRagIndex({
          owner,
          repoUrl: project.repoUrl,
          fullName: project.fullName,
          commitSha: resolved.commitSha,
          files: resolved.files,
        })
      : { summary: null };
    const endpoints = extractApiEndpoints(resolved.files);
    const arch = analyzeModuleArchitecture(resolved.files, project.fullName, endpoints);
    const fileRisks = summarizeFileRisks(resolved.files);
    const overview = getOverview(owner);
    const latestReport = project.sourceKind === 'local' && localWorkspace?.latestAuditRunId
      ? getRun(localWorkspace.latestAuditRunId, owner)?.report
      : overview.report?.repository.url === project.repoUrl ? overview.report : null;
    const auditSummary = latestReport
      ? {
          runId: latestReport.runId,
          passRate:
            latestReport.checks.length > 0
              ? Math.round(
                  (latestReport.checks.filter((c) => c.status === 'pass').length /
                    latestReport.checks.length) *
                    100,
                )
              : 0,
          pendingCount: latestReport.checks.filter((c) => c.status === 'needs_attention').length,
          pendingChecks: latestReport.checks
            .filter((c) => c.status === 'needs_attention')
            .map((c) => ({ id: c.id, title: c.title, category: c.category })),
        }
      : null;

    let localWorkingTree: StudioContextResponse['localWorkingTree'] = null;
    if (isMountedWorkspace(localWorkspace, project)) {
      try {
        const tree = inspectLocalWorkingTree(localWorkspace);
        const changedPaths = tree.files.map(file => file.path);
        localWorkingTree = {
          rootPath: tree.workspace.rootPath,
          branch: tree.workspace.branch,
          headSha: tree.workspace.headSha,
          clean: tree.clean,
          changedCount: tree.files.length,
          stagedCount: tree.files.filter(file => file.staged).length,
          unstagedCount: tree.files.filter(file => file.unstaged).length,
          untrackedCount: tree.files.filter(file => file.kind === 'untracked').length,
          changedPaths,
          diffBlastRadius: null,
        };
        localWorkingTree.diffBlastRadius = computeDiffBlastRadius(resolved.files, changedPaths, endpoints);
      } catch {
        // 工作树暂时不可读时仍提供工程快照，影响面计算失败时保留已取得的 Git 统计。
      }
    }

    const response: StudioContextResponse = {
      activeZone,
      availableProjects,
      project: {
        repoUrl: project.repoUrl,
        fullName: project.fullName,
        branch: resolved.branch,
        sha: resolved.commitSha,
        sourceKind: project.sourceKind || resolved.sourceKind,
      },
      files: resolved.files.map((f) => ({ path: f.path, language: f.language, size: f.size })),
      ragIndex: summary,
      modelConfigured: Boolean(connection),
      modelName: connection ? `${connection.name} (${connection.modelId})` : undefined,
      endpointsPreview: endpoints,
      architectureGraph: {
        nodes: arch.nodes,
        edges: arch.edges.map(edge => ({ ...edge, kind: edge.kind, isReverseLayer: edge.isReverseLayer ?? false })),
        reverseEdgeCount: arch.reverseEdgeCount,
        cyclePaths: arch.cyclePaths,
      },
      fileRisks,
      auditSummary,
      localWorkingTree,
      activeBridge,
      draftCount: overview.draftCount || 0,
    };
    return jsonResponse(response);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '无法加载代码辅助上下文。', 500);
  }
}

/**
 * POST /api/workbench/studio
 * 处理已连接项目的源码导入、检索、审查与草稿保存（支持 zone: 'local' | 'remote'）。
 */
export async function POST(request: NextRequest) {
  const diskWrites: Pick<LocalControlledWriteResult, 'path' | 'diff'>[] = [];
  const diskPatchedFiles: StudioProjectFile[] = [];
  try {
    ensureSameOrigin(request);
    const body = await smallJson(request, 1_200_000) as Record<string, unknown>;
    const owner = session(request);
    const action = typeof body?.action === 'string' ? body.action : '';
    const requestedZone = parseRequestedZone(body?.zone) ?? parseRequestedZone(request.nextUrl.searchParams.get('zone'));
    const project = owner ? getStudioProject(owner, requestedZone) : null;
    if (!owner || !project) return errorResponse('请先连接项目。', 409);
    const effectiveZone: WorkspaceZone = project.sourceKind === 'local' ? 'local' : 'remote';

    if (action === 'import-local') {
      const parsed = z.object({
        projectName: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_.\-/]+$/),
        files: z.array(z.object({
          path: z.string().trim().min(1).max(160),
          content: z.string().min(1).max(50_000),
        })).min(1).max(20),
      }).safeParse(body);
      if (!parsed.success) return errorResponse('本地代码包格式无效（最多 20 个文件，单文件不超过 50KB）。');

      const cleanSlug = parsed.data.projectName.replace(/[^A-Za-z0-9_.-]/g, '-');
      const repoUrl = buildLocalWorkspaceRepoUrl(cleanSlug);
      const fullName = `local/${cleanSlug}`;
      const normalizedFiles: StudioProjectFile[] = parsed.data.files.map((item) => {
        const cleanPath = item.path.replace(/\\/g, '/').replace(/^\/+/, '');
        return {
          path: cleanPath,
          language: inferLanguageFromPath(cleanPath),
          size: item.content.length,
          content: item.content,
        };
      });
      const commitSha = createHash('sha1').update(JSON.stringify(normalizedFiles)).digest('hex');
      saveLocalWorkspaceFiles(owner, repoUrl, commitSha, normalizedFiles, 'local', 'local');
      const localProject = saveProject(owner, { repoUrl, fullName, branch: 'local', sourceKind: 'local', connectedRepoUrl: project.connectedRepoUrl || project.repoUrl });
      const { summary } = buildOrGetRagIndex({
        owner,
        repoUrl,
        fullName,
        commitSha,
        files: normalizedFiles,
        forceRebuild: true,
      });
      return jsonResponse({ project: localProject, ragIndex: summary }, 200, owner, request);
    }

    if (action === 'read-file') {
      const filePath = z.string().min(1).max(400).parse(body.path);
      const resolved = await resolveProjectFiles(owner, project.repoUrl, project.branch || 'main', request.signal, effectiveZone);
      const file = resolved.files.find((item) => item.path === filePath) ??
        await readSingleProjectFileLive(owner, project.repoUrl, project.branch || 'main', filePath, request.signal, effectiveZone);
      if (!file) return errorResponse('未在当前工程中找到可读取的目标文件。', 404);
      return jsonResponse({ file }, 200, owner, request);
    }

    if (action === 'rag-search') {
      const parsed = z.object({
        query: z.string().trim().min(1).max(500),
        topK: z.number().int().min(1).max(12).optional(),
        rebuild: z.boolean().optional(),
      }).safeParse(body);
      if (!parsed.success) return errorResponse('请输入有效的代码检索词。');
      const resolved = await resolveProjectFiles(owner, project.repoUrl, project.branch || 'main', request.signal, effectiveZone);
      if (!resolved.files.length) return errorResponse('未读取到源码。', 409);
      const { summary, chunks } = buildOrGetRagIndex({
        owner,
        repoUrl: project.repoUrl,
        fullName: project.fullName,
        commitSha: resolved.commitSha,
        files: resolved.files,
        forceRebuild: parsed.data.rebuild,
      });
      const trace = searchChunksHybrid(chunks, parsed.data.query, parsed.data.topK || 6);
      return jsonResponse({ summary, trace, chunks: chunks.map((c) => ({ id: c.id, filePath: c.filePath, symbolName: c.symbolName, startLine: c.startLine, endLine: c.endLine, vector: c.vector })) }, 200, owner, request);
    }

    if (action === 'save-draft') {
      const parsed = z.object({
        title: z.string().trim().min(1).max(120),
        targetPath: z.string().trim().min(1).max(200),
        content: z.string().min(1).max(30_000),
        mode: z.string().trim().min(1).max(40),
      }).safeParse(body);
      if (!parsed.success) return errorResponse('草稿内容不合法或超过 30,000 字符存储上限。');
      const resolved = await resolveProjectFiles(owner, project.repoUrl, project.branch || 'main', request.signal, effectiveZone);
      const existingFile = resolved.files.find((item) => item.path === parsed.data.targetPath);
      const draft = createDraft(owner, {
        kind: 'file',
        repoUrl: project.repoUrl,
        branch: resolved.branch,
        baseSha: resolved.commitSha,
        path: parsed.data.targetPath,
        before: existingFile?.content || '',
        content: parsed.data.content,
        title: parsed.data.title,
        previousDraftId: previousDraft(owner, project.repoUrl, 'file', parsed.data.targetPath, undefined, resolved.branch)?.id,
        source: { type: 'studio-assistant', mode: parsed.data.mode, title: parsed.data.title },
      });
      return jsonResponse({ draft }, 200, owner, request);
    }

    if (action === 'apply-patch') {
      const parsed = z.object({
        targetPath: z.string().trim().min(1).max(200).optional(),
        content: z.string().min(1).max(60_000).optional(),
        fixAll: z.boolean().optional(),
        writeToDisk: z.boolean().optional(),
        expectedBeforeSha256: z.string().regex(/^[a-f\d]{64}$/i).optional(),
      }).safeParse(body);
      if (!parsed.success || (!parsed.data.targetPath && !parsed.data.fixAll)) {
        return errorResponse('热修复目标文件路径或代码内容无效。');
      }

      const { targetPath, content, fixAll, writeToDisk, expectedBeforeSha256 } = parsed.data;
      if (writeToDisk && !allowsDiskWrite(request)) {
        return errorResponse('仅允许来自本机回环的同源请求写回本机工作树。', 403);
      }
      if (writeToDisk && !isMountedWorkspace(getLocalWorkspace(owner), project)) {
        return errorResponse('请先连接真实的本机 Git 工作树再写回磁盘。', 409);
      }

      const branch = project.branch || 'main';
      const currentResolved = await resolveProjectFiles(owner, project.repoUrl, branch, request.signal, effectiveZone);
      if (!currentResolved.files.length && !(writeToDisk && targetPath && !fixAll)) {
        return errorResponse('未读取到源码。', 409);
      }
      const patches: Array<{ path: string; nextContent: string; before?: string }> = [];
      if (fixAll) {
        for (const file of currentResolved.files) {
          const fix = buildSecurityPatchedFile(file);
          if (fix.fixedRules.length && fix.patchedContent !== file.content) {
            patches.push({ path: file.path, nextContent: fix.patchedContent, before: file.content });
          }
        }
      } else if (targetPath && content !== undefined) {
        patches.push({ path: targetPath, nextContent: content });
      } else if (targetPath) {
        const file = currentResolved.files.find(item => item.path === targetPath) ??
          (writeToDisk ? await readSingleProjectFileLive(owner, project.repoUrl, branch, targetPath, request.signal, effectiveZone) : null);
        if (!file?.content) return errorResponse('未找到可热修复的目标源码内容。', 400);
        patches.push({ path: targetPath, nextContent: buildSecurityPatchedFile(file).patchedContent, before: file.content });
      }
      if (writeToDisk && expectedBeforeSha256 && patches.length > 1) {
        return errorResponse('一个 SHA-256 只能校验一个目标文件，请按文件提交补丁。');
      }

      let patchedFile: StudioProjectFile | undefined = fixAll && !patches.length ? currentResolved.files[0] : undefined;
      let updatedFiles = currentResolved.files;
      let commitSha = currentResolved.commitSha;
      if (writeToDisk && patches.length) {
        let writeFailure: Error | undefined;
        try {
          // 挂载登记与写入在同一把工作台事务锁内校验，防止请求期间切换到另一仓库。
          patchedFile = workbenchTransaction(() => {
            const localWorkspace = getLocalWorkspace(owner);
            const selected = getStudioProject(owner, effectiveZone);
            if (!isMountedWorkspace(localWorkspace, project) || selected?.repoUrl !== project.repoUrl || selected.branch !== project.branch) {
              throw new Error('本机工作区已切换，请刷新后重试。');
            }
            const expected = expectedBeforeSha256?.toLowerCase();
            let lastPatched: StudioProjectFile | undefined;
            for (const { path, nextContent, before } of patches) {
              // 规则修复也绑定读取时的原文，避免覆盖外部编辑器的并发修改。
              const baseHash = before === undefined ? undefined : createHash('sha256').update(before).digest('hex');
              if (expected && baseHash && expected !== baseHash) throw new Error('修复基线的 SHA-256 已变化，请刷新后重试。');
              const writeResult = writeControlledLocalFile(localWorkspace.rootPath, {
                path, content: nextContent, source: 'studio-patch', allowOverwrite: true,
                expectedBeforeSha256: expected ?? baseHash,
              });
              diskWrites.push({ path: writeResult.path, diff: writeResult.diff });
              lastPatched = {
                path: writeResult.path,
                language: inferLanguageFromPath(writeResult.path),
                size: writeResult.bytesWritten,
                content: nextContent,
              };
              diskPatchedFiles.push(lastPatched);
            }
            return lastPatched;
          });
        } catch (error) {
          writeFailure = error instanceof Error ? error : new Error('写回本机工作树失败。');
          if (!diskWrites.length) return errorResponse(writeFailure.message, 409);
        }
        // 即使批量操作中途失败，也用实际落盘后的内容刷新快照与版本。
        if (!isMountedWorkspace(getLocalWorkspace(owner), project)) throw new Error('工作区已切换，请重新加载对应仓库。');
        const refreshed = await resolveProjectFiles(owner, project.repoUrl, branch, undefined, effectiveZone);
        updatedFiles = refreshed.files.slice();
        for (const written of diskPatchedFiles) {
          const index = updatedFiles.findIndex(file => file.path === written.path);
          if (index < 0) updatedFiles.push(written);
          else updatedFiles[index] = written;
        }
        commitSha = refreshed.commitSha;
        if (diskPatchedFiles.length > 0 && updatedFiles.length !== refreshed.files.length) {
          commitSha = createHash('sha1').update(JSON.stringify(updatedFiles)).digest('hex');
          saveLocalWorkspaceFiles(owner, project.repoUrl, commitSha, updatedFiles, branch, effectiveZone);
        }
        if (writeFailure) throw writeFailure;
      } else {
        const mountedMemoryWorkspace = isMountedWorkspace(getLocalWorkspace(owner), project);
        if (mountedMemoryWorkspace && patches.length > 0) {
          // 真实挂载的无写盘补丁只更新内存快照，避免下一轮重新读取磁盘而丢失前一轮补丁。
          updatedFiles = currentResolved.files.slice();
          for (const { path, nextContent } of patches) {
            const cleanPath = path.replace(/\\/g, '/').replace(/^\/+/, '');
            const index = updatedFiles.findIndex(file => file.path === cleanPath);
            const nextFile: StudioProjectFile = {
              path: cleanPath,
              language: index >= 0 ? updatedFiles[index].language : inferLanguageFromPath(cleanPath),
              size: nextContent.length,
              content: nextContent,
            };
            if (index < 0) updatedFiles.push(nextFile);
            else updatedFiles[index] = nextFile;
            patchedFile = nextFile;
          }
          commitSha = createHash('sha1').update(JSON.stringify(updatedFiles)).digest('hex');
          saveLocalWorkspaceFiles(owner, project.repoUrl, commitSha, updatedFiles, branch, effectiveZone);
        } else {
          for (const { path, nextContent } of patches) {
            const saved = await applyPatchToProjectFile(owner, project.repoUrl, branch, path, nextContent, effectiveZone);
            patchedFile = saved.patchedFile;
            updatedFiles = saved.files;
            commitSha = saved.commitSha;
          }
        }
      }

      if (!patchedFile) return errorResponse('未找到可修复的目标文件。', 404);

      const { summary } = buildOrGetRagIndex({
        owner,
        repoUrl: project.repoUrl,
        fullName: project.fullName,
        commitSha,
        files: updatedFiles,
        forceRebuild: true,
      });

      const mergedScanText = [
        patchedFile.content,
        ...updatedFiles.filter((f) => f.path !== patchedFile!.path).map((f) => f.content),
      ].join('\n');
      const securityReport = runSecurityAndHallucinationGuard(mergedScanText, updatedFiles);

      const payload: StudioApplyPatchResponse = {
        patchedFile,
        commitSha,
        ragIndex: summary,
        securityReport,
        ...(diskWrites.length ? { writtenToDisk: true, diskWriteDiff: diskWrites.map(write => write.diff).join('\n') } : {}),
      };
      return jsonResponse(payload, 200, owner, request);
    }

    if (action === 'run-test-sandbox') {
      const targetPath = typeof body.targetPath === 'string' ? body.targetPath.trim() : '';
      const resolved = await resolveProjectFiles(owner, project.repoUrl, project.branch || 'main', request.signal, effectiveZone);
      if (resolved.files.length === 0) return errorResponse('当前工程暂无可测试源码文件。', 400);

      const targetFile =
        (targetPath ? resolved.files.find((f) => f.path === targetPath) : undefined) ||
        resolved.files.find((f) => f.path.includes('route.') || f.path.includes('router') || f.path.includes('service')) ||
        resolved.files.find((f) => f.language === 'typescript' || f.language === 'python') ||
        resolved.files[0];

      const report = runSandboxTestsForFile(targetFile, resolved.files);
      return jsonResponse({ report }, 200, owner, request);
    }

    if (action === 'simulate-api') {
      const method = typeof body.method === 'string' && body.method.trim() ? body.method.trim() : 'GET';
      const path = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : '/';
      const rawQuery = body.query && typeof body.query === 'object' && !Array.isArray(body.query)
        ? (body.query as Record<string, unknown>)
        : {};
      const query: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawQuery)) {
        if (v !== undefined && v !== null) {
          query[k] = String(v);
        }
      }
      const reqBody = body.reqBody !== undefined ? body.reqBody : body.body;

      const resolved = await resolveProjectFiles(owner, project.repoUrl, project.branch || 'main', request.signal, effectiveZone);
      if (!resolved.files.length) return errorResponse('未读取到源码。', 409);

      const sample = findSampleProjectById(project.repoUrl);
      const mountedSample = (project.sourceKind === 'sample' || project.sourceKind === 'local') &&
        project.connectedRepoUrl === project.repoUrl &&
        sample && project.sourceSha === sample.descriptor.sha;
      const simulation = simulateApiEndpoint({
        method,
        path,
        query,
        body: reqBody,
        sampleId: resolved.sourceKind === 'sample' || mountedSample ? sample?.descriptor.id : null,
        files: resolved.files,
      });
      return jsonResponse({ simulation }, 200, owner, request);
    }

    if (action === 'diff-blast-radius') {
      const parsed = z.array(z.string().trim().min(1).max(400)).optional().safeParse(body.paths);
      if (!parsed.success) return errorResponse('请提供有效的变更文件路径列表。');
      let changedPaths = parsed.data;
      if (changedPaths === undefined) {
        const localWorkspace = getLocalWorkspace(owner);
        if (!isMountedWorkspace(localWorkspace, project)) return errorResponse('请连接本机工作树或提供变更路径。', 409);
        changedPaths = inspectLocalWorkingTree(localWorkspace).files.map(file => file.path);
      }
      const resolved = await resolveProjectFiles(owner, project.repoUrl, project.branch || 'main', request.signal, effectiveZone);
      const report = computeDiffBlastRadius(resolved.files, changedPaths, extractApiEndpoints(resolved.files));
      return jsonResponse({ report }, 200, owner, request);
    }

    if (action === 'blast-radius') {
      const rawFilePath =
        typeof body.filePath === 'string'
          ? body.filePath
          : typeof body.path === 'string'
            ? body.path
            : typeof body.targetPath === 'string'
              ? body.targetPath
              : '';
      const parsedPath = z.string().trim().min(1).max(240).safeParse(rawFilePath);
      if (!parsedPath.success) {
        return errorResponse('请提供有效的目标文件路径 filePath。', 400);
      }
      const resolved = await resolveProjectFiles(
        owner,
        project.repoUrl,
        project.branch || 'main',
        request.signal,
        effectiveZone,
      );
      const blastRadius = computeBlastRadius(resolved.files, parsedPath.data);
      return jsonResponse({ blastRadius }, 200, owner, request);
    }

    return errorResponse('未识别的 Studio 操作。');
  } catch (error) {
    if (diskWrites.length) {
      const message = error instanceof Error ? error.message : '快照或索引更新失败。';
      return jsonResponse({
        error: `已写回 ${diskWrites.map(write => write.path).join('、')}。后续操作未完成：${message}`,
        writtenToDisk: true,
        diskWriteDiff: diskWrites.map(write => write.diff).join('\n'),
      }, 409);
    }
    return errorResponse(error instanceof Error ? error.message : '操作未完成。');
  }
}
