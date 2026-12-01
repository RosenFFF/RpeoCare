import { after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { seedStudioSnapshot } from '../support/studio-snapshot';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { createRun, db, updateRun } from '../../src/server/audit/store';
import { saveConnection, listSettings } from '../../src/server/models/store';
import { getDraft, getStudioProject, saveProject, saveSnapshot, workbenchDb } from '../../src/server/workbench/store';
import { buildOrGetRagIndex, searchChunksHybrid } from '../../src/server/rag/engine';
import { chunkProjectFile } from '../../src/server/rag/chunker';
import { computeLocalEmbedding, cosineSimilarity } from '../../src/shared/lib/rag-similarity';
import {
  analyzeModuleArchitecture,
  buildOpenApiYaml,
  extractApiEndpoints,
  generateTestBlueprint,
} from '../../src/server/studio/analyzers';
import { buildSecurityPatchedFile, runSecurityGuard } from '../../src/server/studio/security-guard';
import { findSampleProjectById, listSampleProjects } from '../../src/server/studio/sample-projects';
import { runSandboxTestsForFile, simulateApiEndpoint } from '../../src/server/studio/sandbox-runner';
import { createStudioAgentTools } from '../../src/server/studio/pi-studio-agent';
import { buildLocalAssistantEvidenceReply } from '../../src/server/workbench/assistant';
import { handleMcpJsonRpc, validateMcpEndpointUrl, listExternalMcpCalls, probeExternalMcpServer, saveExternalMcpServer } from '../../src/server/mcp/registry';
import { GET as mcpGet, POST as mcpPost } from '../../src/app/api/mcp/route';
import { GET as studioGet, POST as studioPost } from '../../src/app/api/workbench/studio/route';
import { POST as studioStreamPost } from '../../src/app/api/workbench/studio/stream/route';
import type { StudioStreamEvent } from '../../src/contracts/studio';
import { executeEdgeRerank } from '../../src/features/studio/rag-edge.worker';
import { edgeRerankRagHits, edgeRerankRagHitsWorker, disposeEdgeRerankWorker } from '../../src/features/studio/client-capabilities';
import { clampPetPosition, computeChatAnchorRect, computeRadialFanLayout, getDefaultPetPosition } from '../../src/features/studio/radial-menu';

const directory = mkdtempSync(join(tmpdir(), 'repocare-studio-'));
process.env.REPOCARE_DB_PATH = join(directory, 'test.sqlite');
delete process.env.REPOCARE_MASTER_KEY;

after(() => {
  db().close();
  rmSync(directory, { recursive: true, force: true });
});

test('MCP 拒绝跨站浏览器请求，保留无来源头的本地客户端', async () => {
  const endpoint = 'http://localhost:3000/api/mcp';
  const post = (headers: Record<string, string>) => mcpPost(new NextRequest(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
  }));
  for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { origin: 'https://elsewhere.example' }, { host: 'elsewhere.example', origin: 'http://elsewhere.example' }] as Record<string, string>[]) {
    const result = await post(headers);
    assert.equal(result.status, 400); assert.match(await result.text(), /当前站点/);
  }
  assert.equal((await post({})).status, 200);
});

test('MCP 拒绝使用 HTTPS 的私网和链路本地 IPv4 地址', () => {
  for (const address of ['169.254.169.254', '169.254.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1', '0.0.0.0', '[::ffff:10.0.0.1]']) {
    assert.throws(() => validateMcpEndpointUrl('https://' + address), /不允许/);
  }
  assert.equal(validateMcpEndpointUrl('https://172.32.0.1'), 'https://172.32.0.1/');
});
test('Codebase RAG chunker, semantic vector similarity and hybrid RRF search work offline', () => {
  const sample = findSampleProjectById('nextjs-taskhub');
  assert.ok(sample);
  assert.ok(sample.files.length >= 6);

  const chunks = sample.files.flatMap((file) =>
    chunkProjectFile(file, sample.descriptor.repoUrl, sample.descriptor.sha),
  );
  assert.ok(chunks.length >= 8);
  assert.ok(chunks.every((c) => c.vector.length === 128 && c.startLine >= 1 && c.endLine >= c.startLine));

  // 中文研发意图词与英文 SQL/代码标识符跨语言相关性校验
  const vQuery = computeLocalEmbedding('数据库 查询 SQL 注入');
  const vCode = computeLocalEmbedding('SELECT * FROM tasks WHERE title SQL query');
  assert.ok(cosineSimilarity(vQuery, vCode) > 0.1);

  const { summary, chunks: indexed } = buildOrGetRagIndex({
    owner: 'rag-owner',
    repoUrl: sample.descriptor.repoUrl,
    fullName: sample.descriptor.fullName,
    commitSha: sample.descriptor.sha,
    files: sample.files,
    forceRebuild: true,
  });
  assert.equal(summary.fileCount, sample.files.length);
  assert.equal(summary.chunkCount, indexed.length);

  // 二次读取命中 SQLite 缓存
  const cached = buildOrGetRagIndex({
    owner: 'rag-owner',
    repoUrl: sample.descriptor.repoUrl,
    fullName: sample.descriptor.fullName,
    commitSha: sample.descriptor.sha,
    files: sample.files,
  });
  assert.equal(cached.chunks.length, indexed.length);

  const trace = searchChunksHybrid(indexed, 'SQL injection tasks query', 5);
  assert.equal(trace.strategy, 'hybrid-bm25-vector-rrf');
  assert.ok(trace.hits.length >= 1);
  assert.ok(trace.hits.some((h) => h.filePath.includes('task-service.ts')));
});

test('Static analyzers extract APIs, Mermaid architecture and test blueprints accurately', () => {
  const nextjs = findSampleProjectById('nextjs-taskhub')!;
  const fastapi = findSampleProjectById('fastapi-ai-gateway')!;

  const nextEndpoints = extractApiEndpoints(nextjs.files);
  assert.ok(nextEndpoints.some((ep) => ep.path.includes('/api/tasks') && ep.method === 'GET'));
  assert.ok(nextEndpoints.some((ep) => ep.path.includes('/api/auth/session')));

  const pyEndpoints = extractApiEndpoints(fastapi.files);
  assert.ok(pyEndpoints.some((ep) => ep.path.includes('/completions') && ep.method === 'POST'));
  assert.ok(pyEndpoints.some((ep) => ep.path.includes('/health') && ep.method === 'GET'));

  const arch = analyzeModuleArchitecture(nextjs.files, nextjs.descriptor.fullName);
  assert.ok(arch.nodes.length >= 4);
  assert.ok(arch.edges.length >= 1);
  assert.ok(arch.hotspots.length >= 1);
  assert.ok(arch.mermaidFlowchart.startsWith('flowchart TD'));
  assert.ok(arch.mermaidSequence.startsWith('sequenceDiagram'));

  const openapiYaml = buildOpenApiYaml(nextjs.descriptor.fullName, nextEndpoints);
  assert.ok(openapiYaml.includes('openapi: 3.0.3'));
  assert.ok(openapiYaml.includes('/api/tasks:'));

  const target = nextjs.files.find((f) => f.path.includes('task-service.ts'))!;
  const bp = generateTestBlueprint(target);
  assert.equal(bp.framework, 'node:test + assert/strict');
  assert.ok(bp.targets.length >= 1);
  assert.ok(bp.skeletonCode.includes("import { test } from 'node:test'"));

  const secFile = nextjs.files.find((f) => f.path.includes('security.ts'))!;
  const patched = buildSecurityPatchedFile(secFile);
  assert.ok(patched.fixedRules.includes('SQL_INJECTION_RISK'));
  assert.ok(patched.patchedContent.includes('WHERE title = ?'));

  const routeFile = nextjs.files.find((f) => f.path === 'src/app/api/tasks/route.ts')!;
  const patchedRoute = buildSecurityPatchedFile(routeFile);
  assert.ok(patchedRoute.fixedRules.includes('RESOURCE_DOS_BOUND'));
  assert.ok(patchedRoute.patchedContent.includes('Math.min(100'));
});

test('Security guard detects risky patterns and audits hallucinated file references', () => {
  const nextjs = findSampleProjectById('nextjs-taskhub')!;
  const riskySnippet = [
    '检查 `src/services/task-service.ts` 与不存在文件 `src/invented/fake-controller.ts`。',
    'const apiKey = "sk-1234567890abcdefghijklmnop";',
    'const sql = `SELECT * FROM tasks WHERE id = ${userInput}`;',
    'return <div dangerouslySetInnerHTML={{ __html: userInput }} />;',
  ].join('\n');

  const report = runSecurityGuard(riskySnippet, nextjs.files);
  assert.equal(report.passed, false);
  assert.ok(report.score < 70);
  assert.ok(report.findings.some((f) => f.rule === 'SECRET_EXPOSURE'));
  assert.ok(report.findings.some((f) => f.rule === 'SQL_INJECTION_RISK'));
  assert.ok(report.findings.some((f) => f.rule === 'DOM_XSS_SINK'));
  assert.ok(report.referencedPaths.some((r) => r.path === 'src/services/task-service.ts' && r.verified));
  assert.ok(report.referencedPaths.some((r) => r.path === 'src/invented/fake-controller.ts' && !r.verified));
  assert.equal(report.verifiedReferenceRate, 0.5);
});

test('MCP endpoint serves JSON-RPC 2.0 protocol and validates external endpoints against SSRF', async () => {
  assert.ok(listSampleProjects().length >= 2);
  // 1. initialize
  const initRes = await mcpPost(new NextRequest('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  }));
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.result.serverInfo.name, 'RepoCare-CodeMCP');

  // 2. tools/list
  const listRes = await mcpPost(new NextRequest('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  }));
  const listJson = await listRes.json();
  assert.equal(listJson.result.tools.length, 5);

  // 3. tools/call -> extract_api_endpoints
  const callRes = await mcpPost(new NextRequest('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie: seedStudioSnapshot().cookie },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'extract_api_endpoints', arguments: {} },
    }),
  }));
  const callJson = await callRes.json();
  assert.ok(!callJson.result.isError);
  assert.equal(callJson.result._meta.invocation.status, 'success');
  assert.ok(callJson.result.structuredContent.count >= 2);

  // 4. SSRF 防护拒绝非法 HTTP 外网地址或凭据 URL
  const badRegister = await mcpPost(new NextRequest('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000' },
    body: JSON.stringify({ action: 'register', name: 'bad', endpointUrl: 'http://169.254.169.254/latest' }),
  }));
  assert.equal(badRegister.status, 400);

  const getRes = await mcpGet(new NextRequest('http://localhost:3000/api/mcp'));
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.builtinTools.length, 5);

  // 确保外部 URL 校验模块导出一致
  assert.equal(handleMcpJsonRpc.name, 'handleMcpJsonRpc');
});

test('Studio returns an empty context and refuses analysis for a missing project or an old example', async () => {
  const oldOwner = randomUUID();
  const example = findSampleProjectById('nextjs-taskhub')!;
  saveProject(oldOwner, { ...example.descriptor, sourceKind: 'sample' });
  for (const cookie of ['', `repocare_audit_session=${oldOwner}`]) {
    const headers = { cookie, 'content-type': 'application/json' };
    const url = 'http://localhost/api/workbench/studio';
    const empty = await (await studioGet(new NextRequest(url, { headers }))).json();
    assert.equal(empty.project, null);
    assert.deepEqual(empty.files, []);
    assert.equal('sampleProjects' in empty, false);
    for (const action of ['load-sample', 'import-local', 'rag-search', 'run-test-sandbox']) {
      const request = new NextRequest(url, { method: 'POST', headers, body: JSON.stringify({ action }) });
      assert.equal((await studioPost(request)).status, 409);
    }
    const request = new NextRequest(`${url}/stream`, { method: 'POST', headers, body: JSON.stringify({ mode: 'architecture' }) });
    assert.equal((await studioStreamPost(request)).status, 409);
  }
});

test('Studio follows the verified audit repository, branch and SHA without a second connection', async t => {
  const owner = randomUUID();
  const url = 'https://github.com/qa/branch-sync';
  const sha = 'c'.repeat(40);
  const repository = { url, fullName: 'qa/branch-sync', owner: 'qa', name: 'branch-sync', branch: 'master', sha, description: '', language: 'Python' };
  const project = { repoUrl: url, fullName: repository.fullName, branch: repository.branch };
  saveProject(owner, project);
  const run = createRun(owner, url, undefined, undefined, project.branch);
  const readContext = async () => (await studioGet(new NextRequest('http://localhost/api/workbench/studio', { headers: { cookie: `repocare_audit_session=${owner}` } }))).json();
  assert.equal((await readContext()).verifyingProject, project.fullName);
  assert.equal(getStudioProject(owner), null);
  updateRun(run.id, state => { state.repository = repository; state.status = 'completed'; state.report = { runId: run.id, repository, generatedAt: state.createdAt, checks: [], warnings: [], agentStatus: 'disabled', scope: 'rules' }; });
  saveSnapshot(run.id, { repository, contents: [{ path: 'README.md', content: '# Repo', truncated: false }], files: [], treeTruncated: false, warnings: [] });
  const network = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith(`/commits/${sha}`)) return Response.json({ sha, commit: { tree: { sha } } });
    if (path.endsWith(`/git/trees/${sha}`)) return Response.json({ tree: [{ path: 'backend/api/items.py', type: 'blob', size: 15 }] });
    if (path.endsWith('/contents/backend/api/items.py')) return new Response('def read_items(): return []');
    throw new Error('Unexpected request');
  });
  const context = await readContext();
  assert.deepEqual(context.project, { repoUrl: url, fullName: project.fullName, branch: 'master', sha, sourceKind: 'github' });
  assert.equal(context.files[0].path, 'backend/api/items.py');
  assert.equal((await readContext()).files[0].path, context.files[0].path);
  assert.equal(network.mock.callCount(), 3);
  const other = randomUUID();
  saveProject(other, project);
  assert.equal(getStudioProject(other), null);
  saveProject(owner, { ...project, branch: 'other' });
  assert.equal(getStudioProject(owner), null);
});

test('Studio REST and SSE handle a connected repository, local import, offline analysis and draft saving', async () => {
  const { cookie } = seedStudioSnapshot(randomUUID(), 'fastapi-ai-gateway');
  const ctxRes = await studioGet(new NextRequest('http://localhost:3000/api/workbench/studio', {
    headers: { cookie },
  }));
  assert.equal(ctxRes.status, 200);
  const ctxJson = await ctxRes.json();
  assert.equal(ctxJson.project.sourceKind, 'github');
  assert.equal(ctxJson.project.branch, 'trunk');
  assert.ok(ctxJson.files.some((f: { path: string }) => f.path === 'app/routers/inference.py'));

  // 3. POST import-local 导入自定义工程
  const importRes = await studioPost(new NextRequest('http://localhost:3000/api/workbench/studio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie },
    body: JSON.stringify({
      action: 'import-local',
      projectName: 'local-demo-svc',
      files: [
        { path: 'src/index.ts', content: 'export function add(a: number, b: number) { return a + b; }\n' },
        { path: 'src/app/api/ping/route.ts', content: 'export async function GET() { return Response.json({ ok: true }); }\n' },
      ],
    }),
  }));
  assert.equal(importRes.status, 200);
  const importJson = await importRes.json();
  assert.equal(importJson.project.sourceKind, 'local');
  assert.equal(importJson.ragIndex.fileCount, 2);

  // 4. SSE stream（无大模型 Key，使用本地离线 RAG+静态分析引擎流式输出）
  const streamRes = await studioStreamPost(new NextRequest('http://localhost:3000/api/workbench/studio/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie },
    body: JSON.stringify({
      mode: 'architecture',
      prompt: '输出当前系统架构图与依赖关系',
      preferLocalEngine: true,
    }),
  }));
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);

  const rawText = await streamRes.text();
  const events = rawText
    .split('\n\n')
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice(6)) as StudioStreamEvent);

  assert.ok(events.some((e) => e.type === 'stage' && e.stage === 'rag-retrieval'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.record.toolName === 'analyze_module_architecture'));
  const secEvent = events.find((e) => e.type === 'security');
  assert.ok(secEvent && secEvent.type === 'security' && secEvent.report.score >= 0);
  const artifactEvent = events.find((e) => e.type === 'artifact');
  assert.ok(artifactEvent && artifactEvent.type === 'artifact' && artifactEvent.artifact.mermaidCode?.includes('flowchart TD'));
  const doneEvent = events.find((e) => e.type === 'done');
  assert.ok(doneEvent && doneEvent.type === 'done' && doneEvent.mode === 'local-engine');

  // 5. 保存产物到草稿交付中心并核实持久化来源为 studio-assistant
  assert.ok(artifactEvent && artifactEvent.type === 'artifact');
  const saveRes = await studioPost(new NextRequest('http://localhost:3000/api/workbench/studio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie },
    body: JSON.stringify({
      action: 'save-draft',
      title: artifactEvent.artifact.title,
      targetPath: artifactEvent.artifact.targetPath,
      content: artifactEvent.artifact.content,
      mode: 'architecture',
    }),
  }));
  assert.equal(saveRes.status, 200);
  const savedJson = await saveRes.json();
  const sessionOwner = cookie.split('=')[1] || '';
  const storedDraft = getDraft(sessionOwner, savedJson.draft.id);
  assert.ok(storedDraft);
  assert.equal(storedDraft.source?.type, 'studio-assistant');
});

test('Studio SSE streams mock multimodal LLM responses end-to-end without paid calls', async () => {
  let receivedImagePayload = false;

  // 启动临时本地 OpenAI SSE mock 服务
  const mockServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (bodyStr.includes('image_url') || bodyStr.includes('data:image/png;base64,')) {
        receivedImagePayload = true;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: '已结合源码 `src/services/task-service.ts` 与上传截图完成分析。' }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const address = mockServer.address();
  assert.ok(address && typeof address === 'object');
  const mockOwner = '11111111-1111-4111-8111-111111111111';

  try {
    const saved = saveConnection(mockOwner, {
      name: 'Mock OpenAI Multimodal',
      provider: 'custom',
      protocol: 'openai-completions',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      modelId: 'gpt-4o-mock',
      apiKey: 'mock-key',
      keyAction: 'replace',
    }, undefined, undefined, { makeDefault: true });
    assert.equal(listSettings(mockOwner).defaultId, saved.id);

    seedStudioSnapshot(mockOwner);

    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const streamRes = await studioStreamPost(new NextRequest('http://localhost:3000/api/workbench/studio/stream', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        host: 'localhost:3000',
        origin: 'http://localhost:3000',
        cookie: `repocare_audit_session=${mockOwner}`,
      },
      body: JSON.stringify({
        mode: 'code-review',
        prompt: '审查截图报错和代码隐患',
        image: {
          name: 'err.png',
          mimeType: 'image/png',
          dataUrl: `data:image/png;base64,${tinyPngBase64}`,
          sizeBytes: 68,
        },
      }),
    }));

    assert.equal(streamRes.status, 200);
    const sse = await streamRes.text();
    const events = sse
      .split('\n\n')
      .filter((b) => b.startsWith('data: '))
      .map((b) => JSON.parse(b.slice(6)) as StudioStreamEvent);

    assert.equal(receivedImagePayload, true);
    const deltas = events.filter((e) => e.type === 'delta').map((e) => (e.type === 'delta' ? e.text : '')).join('');
    assert.match(deltas, /task-service\.ts/);
    const done = events.find((e) => e.type === 'done');
    assert.ok(done && done.type === 'done' && done.mode === 'llm');
  } finally {
    mockServer.close();
  }
});

test('Edge Web Worker kernel and client fallback stay mathematically consistent', async () => {
  const sample = findSampleProjectById('nextjs-taskhub');
  assert.ok(sample);
  const query = '任务鉴权 token SQL';
  const chunks = sample.files.slice(0, 4).map((f, idx) => ({
    chunkId: `c-${idx}`,
    filePath: f.path,
    symbolName: f.path.split('/').pop() || 'file',
    kind: 'module' as const,
    language: f.language,
    startLine: 1,
    endLine: 30,
    snippet: f.content.slice(0, 600),
    bm25Score: 0.4,
    vectorScore: 0.5,
    rrfScore: 0.45,
    matchedTerms: ['token'],
  }));

  const workerOut = executeEdgeRerank({
    requestId: 1,
    query,
    chunks: chunks.map((c) => ({
      chunkId: c.chunkId,
      filePath: c.filePath,
      symbolName: c.symbolName,
      snippet: c.snippet,
      rrfScore: c.rrfScore,
    })),
    topK: 4,
  });
  assert.equal(workerOut.dimensions, 128);
  assert.equal(workerOut.scannedChunks, chunks.length);
  assert.equal(workerOut.results.length, chunks.length);

  const syncReranked = edgeRerankRagHits(query, chunks);
  assert.equal(syncReranked.length, chunks.length);

  // Worker 纯计算结果应与主线程确定性计算保持一致排序与得分
  assert.equal(workerOut.results[0].chunkId, syncReranked[0].chunkId);
  assert.ok(Math.abs(workerOut.results[0].edgeSimilarity - syncReranked[0].edgeSimilarity) < 1e-4);

  // Node 测试环境无 window.Worker，验证异步入口安全降级至 main-thread-fallback
  const fallbackReport = await edgeRerankRagHitsWorker(query, chunks, 4);
  assert.equal(fallbackReport.engine, 'main-thread-fallback');
  assert.equal(fallbackReport.dimensions, 128);
  assert.equal(fallbackReport.hits.length, chunks.length);
  assert.ok(fallbackReport.elapsedMs >= 0);
  disposeEdgeRerankWorker();
});


test('Radial fan layout adapts seamlessly between full 360 orbit, corners, and mobile viewports', () => {
  // 1. 屏幕中央区域应展开为 360° 全圆环（4 项精简核心入口与 7 项通用配置均无越界）
  const centerCompactLayout = computeRadialFanLayout(680, 420, 1366, 860, 4);
  assert.equal(centerCompactLayout.mode, 'full-circle');
  assert.equal(centerCompactLayout.nodes.length, 4);
  for (const node of centerCompactLayout.nodes) {
    assert.ok(node.absX >= 40 && node.absX <= 1326);
    assert.ok(node.absY >= 40 && node.absY <= 820);
  }

  // 2. 右下角默认停靠位：4 项精简入口应走舒展单弧（single-arc），间距极宽零拥挤
  const defPos = getDefaultPetPosition(1366, 860);
  const compactCornerLayout = computeRadialFanLayout(defPos.x + 34, defPos.y + 34, 1366, 860, 4);
  assert.equal(compactCornerLayout.mode, 'single-arc');
  assert.equal(compactCornerLayout.nodes.length, 4);
  for (let i = 0; i < compactCornerLayout.nodes.length; i += 1) {
    const a = compactCornerLayout.nodes[i];
    assert.ok(a.absX >= 50 && a.absX <= 1316);
    assert.ok(a.absY >= 50 && a.absY <= 810);
    for (let j = i + 1; j < compactCornerLayout.nodes.length; j += 1) {
      const b = compactCornerLayout.nodes[j];
      const dist = Math.hypot(a.absX - b.absX, a.absY - b.absY);
      assert.ok(dist >= 70, `桌面端 4 节点单弧 ${i} 与 ${j} 距离应十分舒展: ${dist}`);
    }
  }

  // 3. 通用扩展容错：若未来拓展至 7 项，仍兼容宽间距双弧机械扇形不重叠
  const cornerLayout = computeRadialFanLayout(defPos.x + 34, defPos.y + 34, 1366, 860, 7);
  assert.equal(cornerLayout.mode, 'dual-arc');
  assert.equal(cornerLayout.nodes.length, 7);
  for (let i = 0; i < cornerLayout.nodes.length; i += 1) {
    const a = cornerLayout.nodes[i];
    assert.ok(a.absX >= 50 && a.absX <= 1316);
    assert.ok(a.absY >= 50 && a.absY <= 810);
    if (a.ring === 'inner') {
      assert.ok(a.labelPlacement === 'top' || a.labelPlacement === 'bottom');
    }
    for (let j = i + 1; j < cornerLayout.nodes.length; j += 1) {
      const b = cornerLayout.nodes[j];
      const dist = Math.hypot(a.absX - b.absX, a.absY - b.absY);
      assert.ok(dist >= 60, `桌面端扇形节点 ${i} 与 ${j} 距离过近: ${dist}`);
    }
  }

  // 4. 390px 窄屏以及越界位置拖拽钳制与问答舱伴随锚点检测
  const clamped = clampPetPosition(999, -50, 390, 844);
  assert.ok(clamped.x >= 16 && clamped.x <= 390 - 68 - 16);
  assert.ok(clamped.y >= 16 && clamped.y <= 844 - 68 - 16);

  const mobileFan = computeRadialFanLayout(clamped.x + 34, clamped.y + 34, 390, 844, 4);
  assert.equal(mobileFan.mode, 'single-arc');
  assert.equal(mobileFan.nodes.length, 4);
  for (let i = 0; i < mobileFan.nodes.length; i += 1) {
    const node = mobileFan.nodes[i];
    assert.ok(node.absX >= 36 && node.absX <= 354);
    assert.ok(node.absY >= 36 && node.absY <= 808);
    for (let j = i + 1; j < mobileFan.nodes.length; j += 1) {
      const b = mobileFan.nodes[j];
      const dist = Math.hypot(node.absX - b.absX, node.absY - b.absY);
      assert.ok(dist >= 54, `移动端扇形节点 ${i} 与 ${j} 距离过近: ${dist}`);
    }
  }

  const chatRect = computeChatAnchorRect(clamped, 390, 844, false);
  assert.ok(chatRect.left >= 12);
  assert.ok(chatRect.left + chatRect.width <= 378);
  assert.ok(chatRect.top >= 12);
});

test('Sandbox test runner, live hot-patch and API simulator verify before/after fix transitions', async () => {
  const nextjs = findSampleProjectById('nextjs-taskhub')!;
  const routeFile = nextjs.files.find((f) => f.path === 'src/app/api/tasks/route.ts')!;
  const secFile = nextjs.files.find((f) => f.path === 'src/lib/security.ts')!;

  // 1. 修复前：对含无界分页的 route.ts 运行沙箱测试应检出 dos-guard 失败
  const beforeRouteReport = runSandboxTestsForFile(routeFile, nextjs.files);
  assert.equal(beforeRouteReport.framework, 'node:test');
  assert.equal(beforeRouteReport.total, 4);
  assert.ok(beforeRouteReport.failed >= 1);
  assert.equal(beforeRouteReport.coverageEstimate, 75);
  assert.ok(beforeRouteReport.cases.some((c) => c.category === 'dos-guard' && c.status === 'failed'));

  // 执行 buildSecurityPatchedFile 热修复后再次运行沙箱测试，应全部通过（failed === 0）
  const patchedRoute = buildSecurityPatchedFile(routeFile);
  const patchedRouteFile = {
    ...routeFile,
    content: patchedRoute.patchedContent,
    size: patchedRoute.patchedContent.length,
  };
  const updatedFilesAfterRoute = nextjs.files.map((f) => (f.path === routeFile.path ? patchedRouteFile : f));
  const afterRouteReport = runSandboxTestsForFile(patchedRouteFile, updatedFilesAfterRoute);
  assert.equal(afterRouteReport.failed, 0);
  assert.equal(afterRouteReport.passed, 4);
  assert.equal(afterRouteReport.coverageEstimate, 100);

  // 2. 修复前：对含 SQL 拼接的 security.ts 运行沙箱测试应检出 security 失败；热修复后 failed === 0
  const beforeSecReport = runSandboxTestsForFile(secFile, nextjs.files);
  assert.ok(beforeSecReport.failed >= 1);
  assert.ok(beforeSecReport.cases.some((c) => c.category === 'security' && c.status === 'failed'));

  const patchedSec = buildSecurityPatchedFile(secFile);
  const patchedSecFile = {
    ...secFile,
    content: patchedSec.patchedContent,
    size: patchedSec.patchedContent.length,
  };
  const fullyPatchedFiles = updatedFilesAfterRoute.map((f) => (f.path === secFile.path ? patchedSecFile : f));
  const afterSecReport = runSandboxTestsForFile(patchedSecFile, fullyPatchedFiles);
  assert.equal(afterSecReport.failed, 0);
  assert.equal(afterSecReport.passed, 4);

  // 3. API 仿真：验证 GET /api/tasks 在修复前后对 pageSize=5000 的安全判定与钳制行为
  const simUnpatched = simulateApiEndpoint({
    method: 'GET',
    path: '/api/tasks',
    query: { page: '1', pageSize: '5000' },
    files: nextjs.files,
  });
  assert.equal(simUnpatched.status, 200);
  assert.equal(simUnpatched.securityVerdict.safe, false);
  assert.equal((simUnpatched.responseBody as { pageSize: number }).pageSize, 5000);

  const simPatched = simulateApiEndpoint({
    sampleId: nextjs.descriptor.id,
    method: 'GET',
    path: '/api/tasks',
    query: { page: '1', pageSize: '5000' },
    files: fullyPatchedFiles,
  });
  assert.equal(simPatched.status, 200);
  assert.equal(simPatched.securityVerdict.safe, true);
  assert.equal((simPatched.responseBody as { pageSize: number }).pageSize, 100);

  // 验证 POST /api/tasks 空值拦截 (400) 与正常创建 (201)
  const simBadPost = simulateApiEndpoint({
    sampleId: nextjs.descriptor.id,
    method: 'POST',
    path: '/api/tasks',
    body: { title: '' },
    files: fullyPatchedFiles,
  });
  assert.equal(simBadPost.status, 400);

  const simGoodPost = simulateApiEndpoint({
    sampleId: nextjs.descriptor.id,
    method: 'POST',
    path: '/api/tasks',
    body: { title: '验证在线沙箱联调', priority: 'high' },
    files: fullyPatchedFiles,
  });
  assert.equal(simGoodPost.status, 201);
  assert.equal(simGoodPost.securityVerdict.safe, true);

  const { cookie } = seedStudioSnapshot();

  const applyRes = await studioPost(new NextRequest('http://localhost:3000/api/workbench/studio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie },
    body: JSON.stringify({
      action: 'apply-patch',
      targetPath: routeFile.path,
      content: patchedRoute.patchedContent,
    }),
  }));
  assert.equal(applyRes.status, 200);
  const applyJson = await applyRes.json();
  assert.ok(applyJson.patchedFile.content.includes('Math.min(100'));
  assert.ok(applyJson.commitSha);

  const sandboxRes = await studioPost(new NextRequest('http://localhost:3000/api/workbench/studio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie },
    body: JSON.stringify({
      action: 'run-test-sandbox',
      targetPath: routeFile.path,
    }),
  }));
  assert.equal(sandboxRes.status, 200);
  const sandboxJson = await sandboxRes.json();
  assert.equal(sandboxJson.report.failed, 0);

  const simApiRes = await studioPost(new NextRequest('http://localhost:3000/api/workbench/studio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie },
    body: JSON.stringify({
      action: 'simulate-api',
      method: 'GET',
      path: '/api/tasks',
      query: { pageSize: '9999' },
    }),
  }));
  assert.equal(simApiRes.status, 200);
  const simApiJson = await simApiRes.json();
  assert.equal(simApiJson.simulation.headers['x-repocare-simulation'], 'static-contract-preview');
  assert.equal(simApiJson.simulation.responseBody.sourceFile, routeFile.path);
  assert.match(simApiJson.simulation.responseBody.detail, /未执行业务运行时/);
  assert.equal(simApiJson.simulation.responseBody.pageSize, undefined);
});

test('local-pi-agent executes 3-turn autonomous tool loop (RAG + Read + Security + Sandbox) and emits agent_step & agent_summary', async () => {
  const { cookie } = seedStudioSnapshot();

  const streamRes = await studioStreamPost(new NextRequest('http://localhost:3000/api/workbench/studio/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie },
    body: JSON.stringify({
      mode: 'code-review',
      selectedPath: 'src/app/api/tasks/route.ts',
      prompt: '审查分页接口 DoS 风险并交叉运行沙箱断言',
      preferLocalEngine: true,
    }),
  }));
  assert.equal(streamRes.status, 200);

  const rawText = await streamRes.text();
  const events = rawText
    .split('\n\n')
    .filter((b) => b.startsWith('data: '))
    .map((b) => JSON.parse(b.slice(6)) as StudioStreamEvent);

  const stepEvents = events.filter((e): e is Extract<StudioStreamEvent, { type: 'agent_step' }> => e.type === 'agent_step');
  assert.ok(stepEvents.some((e) => e.step.kind === 'plan' && e.step.turn === 1 && e.step.status === 'completed'));
  assert.ok(stepEvents.some((e) => e.step.kind === 'plan' && e.step.turn === 2 && e.step.status === 'completed'));
  assert.ok(stepEvents.some((e) => e.step.kind === 'plan' && e.step.turn === 3 && e.step.status === 'completed'));
  assert.ok(stepEvents.some((e) => e.step.kind === 'tool' && e.step.toolName === 'rag_search_code' && e.step.status === 'completed'));
  assert.ok(stepEvents.some((e) => e.step.kind === 'tool' && e.step.toolName === 'read_project_file' && e.step.status === 'completed'));
  assert.ok(stepEvents.some((e) => e.step.kind === 'tool' && e.step.toolName === 'security_guardrail_scan' && e.step.status === 'completed'));
  assert.ok(stepEvents.some((e) => e.step.kind === 'tool' && e.step.toolName === 'run_sandbox_tests' && e.step.status === 'completed'));
  assert.ok(stepEvents.some((e) => e.step.kind === 'synthesis' && e.step.status === 'completed'));

  const summaryEvent = events.find((e): e is Extract<StudioStreamEvent, { type: 'agent_summary' }> => e.type === 'agent_summary');
  assert.ok(summaryEvent);
  assert.equal(summaryEvent.summary.runtime, '@mariozechner/pi-agent-core');
  assert.equal(summaryEvent.summary.autonomousMode, 'local-pi-agent');
  assert.equal(events.some(event => event.type === 'thinking'), false);
  assert.equal(summaryEvent.summary.turns, 3);
  assert.ok(summaryEvent.summary.toolCalls >= 4);
  assert.ok(summaryEvent.summary.verifiedFiles.includes('src/app/api/tasks/route.ts'));

  const artifactEvent = events.find((e): e is Extract<StudioStreamEvent, { type: 'artifact' }> => e.type === 'artifact');
  assert.ok(artifactEvent);
  assert.equal(artifactEvent.artifact.patchedFilePath, 'src/app/api/tasks/route.ts');
  assert.ok(artifactEvent.artifact.patchedCode?.includes('Math.min(100'));
});

test('cloud-llm-agent drives real multi-turn tool calls in pi-Agent and feeds tool results back to LLM', async () => {
  let llmRound = 0;
  let observedToolDefs: string[] = [];
  let secondRoundHasToolResult = false;

  const mockToolServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      llmRound += 1;
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools?: Array<{ function?: { name?: string } }>;
        messages?: Array<{ role?: string; content?: unknown }>;
      };

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });

      if (llmRound === 1) {
        observedToolDefs = (parsedBody.tools || []).map((t) => t.function?.name || '').filter(Boolean);
        // 第 1 轮：模型自主发起 read_project_file 与 run_sandbox_tests 两个工具调用
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-t1',
          object: 'chat.completion.chunk',
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_sec_read',
                  type: 'function',
                  function: { name: 'read_project_file', arguments: '{"filePath":"src/lib/security.ts","startLine":1,"endLine":40}' },
                },
                {
                  index: 1,
                  id: 'call_sec_sandbox',
                  type: 'function',
                  function: { name: 'run_sandbox_tests', arguments: '{"filePath":"src/lib/security.ts"}' },
                },
              ],
            },
            finish_reason: null,
          }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-t1',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 55, completion_tokens: 22, total_tokens: 77 },
        })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 第 2 轮：校验 pi-Agent 已真实执行工具并将结果写入 messages 后收敛输出
      const rawMessagesStr = JSON.stringify(parsedBody.messages || []);
      if (rawMessagesStr.includes('untrustedStudioEvidence') && rawMessagesStr.includes('SQL_INJECTION_RISK')) {
        secondRoundHasToolResult = true;
      }
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-t2',
        object: 'chat.completion.chunk',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            content: '- **安全定位**：`src/lib/security.ts` 经沙箱实测检出 SQL 注入隐患，建议参数化绑定。',
          },
          finish_reason: null,
        }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-t2',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 80, completion_tokens: 24, total_tokens: 104 },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockToolServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockToolServer.address();
  assert.ok(addr && typeof addr === 'object');
  const cloudOwner = '22222222-2222-4222-8222-222222222222';

  try {
    saveConnection(cloudOwner, {
      name: 'Mock Cloud Agent',
      provider: 'custom',
      protocol: 'openai-completions',
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      modelId: 'deepseek-tool-mock',
      apiKey: 'mock-agent-key',
      keyAction: 'replace',
    }, undefined, undefined, { makeDefault: true });

    seedStudioSnapshot(cloudOwner);

    const streamRes = await studioStreamPost(new NextRequest('http://localhost:3000/api/workbench/studio/stream', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        host: 'localhost:3000',
        origin: 'http://localhost:3000',
        cookie: `repocare_audit_session=${cloudOwner}`,
      },
      body: JSON.stringify({
        mode: 'code-review',
        selectedPath: 'src/lib/security.ts',
        prompt: '调用沙箱测试审查 security.ts 的 SQL 安全问题',
      }),
    }));
    assert.equal(streamRes.status, 200);

    const sse = await streamRes.text();
    const events = sse
      .split('\n\n')
      .filter((b) => b.startsWith('data: '))
      .map((b) => JSON.parse(b.slice(6)) as StudioStreamEvent);

    assert.equal(llmRound, 2);
    assert.equal(observedToolDefs.length, 7);
    assert.ok(observedToolDefs.includes('run_sandbox_tests'));
    assert.ok(observedToolDefs.includes('read_project_file'));
    assert.ok(observedToolDefs.includes('analyze_blast_radius'));
    assert.equal(secondRoundHasToolResult, true);

    const summaryEvent = events.find((e): e is Extract<StudioStreamEvent, { type: 'agent_summary' }> => e.type === 'agent_summary');
    assert.ok(summaryEvent);
    assert.equal(summaryEvent.summary.autonomousMode, 'cloud-llm-agent');
    assert.equal(summaryEvent.summary.turns, 2);
    assert.equal(summaryEvent.summary.toolCalls, 2);
    assert.ok(summaryEvent.summary.verifiedFiles.includes('src/lib/security.ts'));

    const doneEvent = events.find((e): e is Extract<StudioStreamEvent, { type: 'done' }> => e.type === 'done');
    assert.ok(doneEvent && doneEvent.mode === 'llm');
  } finally {
    mockToolServer.close();
  }
});

test('Studio Agent tools enforce path traversal boundaries and workbench assistant builds concise direct actions', async () => {
  const sample = findSampleProjectById('nextjs-taskhub')!;
  const collector = { verifiedFiles: new Set<string>() };
  const tools = await createStudioAgentTools({
    owner: 'boundary-owner',
    fullName: sample.descriptor.fullName,
    files: sample.files,
    defaultTargetFile: sample.files[0],
    collector,
  });
  assert.equal(tools.length, 7);
  const blastTool = tools.find((t) => t.name === 'analyze_blast_radius')!;
  const blastResult = await blastTool.execute('call-blast', { filePath: 'src/lib/security.ts' });
  assert.equal(blastResult.content[0].type, 'text');

  const readTool = tools.find((t) => t.name === 'read_project_file')!;
  for (const unsafePath of ['../../.env', '/etc/passwd', 'C:\\Windows\\win.ini', 'src/not-exist.ts']) {
    await assert.rejects(
      readTool.execute('call-unsafe', { filePath: unsafePath }),
      /非法文件路径|未在当前工程快照中找到/,
    );
  }

  const validRead = await readTool.execute('call-ok', {
    filePath: 'src/lib/security.ts',
    startLine: 1,
    endLine: 15,
  });
  assert.equal(validRead.content[0].type, 'text');
  assert.ok(collector.verifiedFiles.has('src/lib/security.ts'));

  // 验证全站助手本地证据构建器输出精炼要点与精准直达动作
  seedStudioSnapshot('assistant-local-owner');
  const evidenceReply = await buildLocalAssistantEvidenceReply(
    'assistant-local-owner',
    '检查 SQL 注入与任务查询安全隐患',
  );
  assert.match(evidenceReply.text, /源码证据诊断/);
  assert.ok(evidenceReply.verifiedFiles.length >= 1);
  assert.ok(evidenceReply.directActions.some((a) => a.targetTab === 'studio-review'));
  assert.ok(evidenceReply.directActions.some((a) => a.targetTab === 'studio-tests'));
});


function sourceFile(path: string, language: string, content: string) {
  return { path, language, content, size: content.length };
}

test('契约检查仅使用当前文件的符号，不将损坏或空源码标为通过', () => {
  const python = sourceFile('src/dotenv/main.py', 'python', 'def load_dotenv(path, override=False):\n    return path');
  const analyze = (file: typeof python) => runSandboxTestsForFile(file, findSampleProjectById('nextjs-taskhub')!.files);
  const report = analyze(python);
  assert.match(report.cases[0].inputSummary, /load_dotenv\(path, override=False\)/);
  assert.doesNotMatch(JSON.stringify(report), /deepseek-chat|CompletionRequest|api\/tasks/);
  assert.ok(report.cases.every(item => Number.isInteger(item.durationMs) && item.durationMs >= 1));
  for (const broken of ['', '???', 'def missing_colon(x)\n    return x', 'def broken(x:', 'def bad(x):\n    return [x']) {
    const result = analyze({ ...python, content: broken });
    assert.equal(result.cases[0].status, 'failed');
    assert.ok(result.coverageEstimate < 100);
  }
  const multiline = analyze({ ...python, content: 'def read_env(\n    path,\n    override=False,\n):\n    return path' });
  assert.match(multiline.cases[0].inputSummary, /read_env\(.*path,.*override=False/);
  const isolated = sourceFile('src/task-service.ts', 'typescript', 'export const answer = () => 42;');
  assert.equal(analyze(isolated).passed, 4);
  assert.equal(analyze({ ...isolated, content: 'export function broken() { return (; }' }).cases[0].status, 'failed');
});

test('安全扫描报告重复命中的原始行号，仅对可确定的绑定和文本节点打补丁', () => {
  const repeated = sourceFile('query.ts', 'typescript', 'eval(value);\neval(value);');
  assert.deepEqual(runSecurityGuard(repeated.content, [repeated]).findings.map(item => item.line), [1, 2]);
  const query = 'return db.prepare(\x60SELECT email FROM members WHERE address = \'${address}\'\x60).get();';
  const result = buildSecurityPatchedFile({ ...repeated, content: query });
  assert.deepEqual(result.fixedRules, ['SQL_INJECTION_RISK']);
  assert.match(result.patchedContent, /SELECT email FROM members WHERE address = \?"\)\.get\(address\)/);
  const unknown = 'const sql = \x60SELECT * FROM members WHERE address = ${expression()}\x60;';
  assert.deepEqual(buildSecurityPatchedFile({ ...repeated, content: unknown }), { fixedRules: [], patchedContent: unknown });
  const jsx = buildSecurityPatchedFile({ ...repeated, path: 'view.tsx', content: 'return <span dangerouslySetInnerHTML={{ __html: props.label }} />;' });
  assert.match(jsx.patchedContent, /<span>\{String\(\(props\.label/);
});

test('箭头函数用于真实导入和调用，多行导入和 Go、Rust、Java 声明按源码定位', () => {
  const symbol = sourceFile('src/trim.ts', 'typescript', 'export const trim = async (text: string) => text.trim();');
  const consumer = sourceFile('src/use.ts', 'typescript', "import {\n  trim,\n} from './trim';\nexport async function run() { return trim(''); }");
  const blueprint = generateTestBlueprint(symbol);
  assert.equal(blueprint.targets[0].symbol, 'trim');
  assert.match(blueprint.skeletonCode, /import \{ trim \}/);
  assert.match(blueprint.skeletonCode, /await trim\(\.\.\.args\)/);
  assert.deepEqual(analyzeModuleArchitecture([consumer, symbol], 'repo').edges, [{ from: consumer.path, to: symbol.path }]);
  for (const [language, content, names] of [
    ['go', 'type Record struct {}\nfunc (r Record) Save() {}', ['Record', 'Save']],
    ['rust', 'impl Record {}\npub fn save() {}\nfn load() {}', ['Record', 'save', 'load']],
    ['java', 'public class Record {\n public void save() {}\n}', ['Record', 'save']],
  ] as const) assert.deepEqual(chunkProjectFile(sourceFile('module', language, content), 'repo', 'sha').map(item => item.symbolName), names);
});

test('外部同名路由只输出匹配处理器的状态与守卫，不套用示例创建结果', () => {
  const file = sourceFile('app/api/tasks/route.ts', 'typescript', [
    'export const POST = (req: Request) => {', '  if (!req.body) return Response.json({ missing: true }, {status: 422});',
    '  return Response.json({ queued: true }, {status: 202});', '};', 'export function GET() { return Response.json({}, {status: 204}); }',
  ].join('\n'));
  const preview = simulateApiEndpoint({ method: 'POST', path: '/api/tasks', files: [file] });
  const body = preview.responseBody as { statusCodes: number[]; guards: string[]; returns: string[]; task?: unknown };
  assert.deepEqual(body.statusCodes, [422, 202]);
  assert.match(body.guards.join(''), /req.body/);
  assert.match(body.returns.join(''), /queued/);
  assert.equal(body.task, undefined);
  for (const file of [
    sourceFile('routes.ts', 'typescript', "app.post('/jobs', (req, res) => res.status(202).json({ queued: true }));\nfunction unrelated(res) { return res.status(418).end(); }"),
    sourceFile('routes.py', 'python', "@app.post('/jobs', status_code=202)\ndef enqueue():\n    return {'queued': True}\n\ndef unrelated():\n    raise HTTPException(status_code=418)"),
  ]) {
    const result = simulateApiEndpoint({ method: 'POST', path: '/jobs', files: [file] });
    assert.deepEqual((result.responseBody as { statusCodes: number[] }).statusCodes, [202]);
  }
  assert.equal(simulateApiEndpoint({ method: 'POST', path: '/api/tasks/missing', files: [file] }).status, 404);
});

test('批量修复只写入有真实改动的文件，重复操作不写快照', async () => {
  const { cookie } = seedStudioSnapshot();
  const database = workbenchDb();
  database.exec('CREATE TEMP TABLE patch_writes (sha TEXT); CREATE TEMP TRIGGER count_patch_writes AFTER UPDATE ON studio_local_files BEGIN INSERT INTO patch_writes VALUES (NEW.commit_sha); END;');
  const apply = () => studioPost(new NextRequest('http://localhost:3000/api/workbench/studio', {
    method: 'POST', headers: { 'Content-Type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', cookie },
    body: JSON.stringify({ action: 'apply-patch', fixAll: true }),
  }));
  try {
    assert.equal((await apply()).status, 200);
    assert.equal(database.prepare('SELECT count(*) AS n FROM patch_writes').get()?.n, 2);
    assert.equal((await apply()).status, 200);
    assert.equal(database.prepare('SELECT count(*) AS n FROM patch_writes').get()?.n, 2);
  } finally { database.exec('DROP TRIGGER count_patch_writes; DROP TABLE patch_writes'); }
});

test('外部 MCP 在当前账户发现、转发并记录真实结果，拒绝重定向和失效配置', async () => {
  const owner = randomUUID();
  const messages: { method: string; params: Record<string, unknown> }[] = [];
  let redirect = false;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const piece of request) body += piece;
    const rpc = JSON.parse(body);
    messages.push(rpc);
    if (redirect) { response.writeHead(307, { location: '/unexpected' }); response.end(); return; }
    const result = rpc.method === 'tools/list' ? { tools: [{ name: 'echo', description: '回显', inputSchema: { type: 'object', required: ['text'] } }] }
      : { content: [{ type: 'text', text: rpc.params.arguments.text }], _meta: { remote: true } };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const endpointUrl = 'http://127.0.0.1:' + address.port;
    const config = saveExternalMcpServer(owner, { name: '测试服务', endpointUrl });
    assert.equal((await probeExternalMcpServer(owner, config.id)).lastStatus, 'ok');
    const rpc = async (account: string, method: string, params?: Record<string, unknown>) => {
      const response = await mcpPost(new NextRequest('http://localhost:3000/api/mcp', { method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: 'repocare_audit_session=' + account },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'probe-call', method, params }) }));
      return response.json();
    };
    const tools = (await rpc(owner, 'tools/list')).result.tools;
    assert.equal(tools.length, 6);
    const tool = tools.find((item: { name: string }) => item.name.startsWith('ext_'));
    assert.deepEqual(tool.inputSchema.required, ['text']);
    const params = { name: tool.name, arguments: { text: '本地回显' } };
    const other = randomUUID();
    assert.equal((await rpc(other, 'tools/list')).result.tools.length, 5);
    assert.equal((await rpc(other, 'tools/call', params)).error.code, -32602);
    assert.throws(() => saveExternalMcpServer(other, { ...config, endpointUrl: endpointUrl + '/other' }));
    const result = (await rpc(owner, 'tools/call', params)).result;
    assert.deepEqual(messages[1], { jsonrpc: '2.0', id: 'probe-call', method: 'tools/call', params: { name: 'echo', arguments: params.arguments } });
    assert.equal(result.content[0].text, '本地回显');
    assert.equal(result._meta.remote, true);
    assert.equal(result._meta.invocation.source, 'external-mcp');
    redirect = true;
    assert.equal((await rpc(owner, 'tools/call', params)).result.isError, true);
    assert.equal(messages.length, 3);
    const database = workbenchDb();
    database.prepare("UPDATE mcp_servers SET state_json=json_set(state_json, '$.endpointUrl', ?) WHERE id=?").run('https://192.168.0.1', config.id);
    const blocked = (await rpc(owner, 'tools/call', params)).result;
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /不允许/);
    assert.deepEqual(listExternalMcpCalls(owner).map(item => item.status), ['error', 'error', 'success']);
    assert.deepEqual(listExternalMcpCalls(other), []);
    saveExternalMcpServer(owner, { ...config, endpointUrl: endpointUrl + '/changed' });
    assert.equal((await rpc(owner, 'tools/list')).result.tools.length, 5);
    assert.equal((await rpc(owner, 'tools/call', params)).error.code, -32602);
    assert.equal(messages.length, 3);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
