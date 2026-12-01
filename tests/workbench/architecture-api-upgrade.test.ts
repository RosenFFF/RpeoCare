import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import type { StudioProjectFile } from '../../src/contracts/studio';
import { POST as connect } from '../../src/app/api/workbench/desktop-chat/route';
import { GET as getContext, POST as runStudio } from '../../src/app/api/workbench/studio/route';
import { saveProject } from '../../src/server/workbench/store';
import { db } from '../../src/server/audit/store';
import { analyzeModuleArchitecture, buildOpenApiYaml, extractApiEndpoints } from '../../src/server/studio/analyzers';
import { findSampleProjectById, getLocalWorkspaceFiles } from '../../src/server/studio/sample-projects';
import { simulateApiEndpoint } from '../../src/server/studio/sandbox-runner';

function file(path: string, content: string, language = 'typescript'): StudioProjectFile {
  return { path, content, language, size: Buffer.byteLength(content) };
}

test('主动挂载演练仓库后，Studio 能读取本地快照、提交及完整依赖图', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'repocare-architecture-'));
  const previous = process.env.REPOCARE_DB_PATH;
  process.env.REPOCARE_DB_PATH = join(directory, 'studio.sqlite');
  try {
    const owner = randomUUID();
    const headers = { cookie: 'repocare_audit_session=' + owner, 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' };
    const sample = findSampleProjectById('nextjs-taskhub')!;
    saveProject(owner, { ...sample.descriptor, sourceKind: 'github', sourceSha: 'a'.repeat(40) });
    const response = await connect(new NextRequest('http://localhost/api/workbench/desktop-chat', {
      method: 'POST', headers, body: JSON.stringify({ action: 'connect-sample', sampleId: sample.descriptor.id }),
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(getLocalWorkspaceFiles(owner, sample.descriptor.repoUrl, sample.descriptor.branch)?.files, sample.files);
    const context = await (await getContext(new NextRequest('http://localhost/api/workbench/studio', { headers }))).json();
    assert.equal(context.project.sha, sample.descriptor.sha);
    assert.equal(context.project.sourceKind, 'local');
    assert.equal(context.files.length, sample.files.length);
    assert.ok(context.architectureGraph.edges.some((edge: { kind: string }) => edge.kind === 'import'));
    assert.equal(typeof context.architectureGraph.reverseEdgeCount, 'number');
    assert.ok(Array.isArray(context.architectureGraph.cyclePaths));
    const preview = await runStudio(new NextRequest('http://localhost/api/workbench/studio', {
      method: 'POST', headers, body: JSON.stringify({ action: 'simulate-api', method: 'GET', path: '/api/tasks', query: { pageSize: '30' } }),
    }));
    assert.equal((await preview.json()).simulation.responseBody.pageSize, 30);
  } finally {
    db().close();
    if (previous === undefined) delete process.env.REPOCARE_DB_PATH;
    else process.env.REPOCARE_DB_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('配置别名、目录重导出与函数内动态导入组成真实依赖路径和跨层环', () => {
  const entry = 'app/api/tasks/route.ts';
  const barrel = 'packages/core/tasks/index.ts';
  const service = 'packages/core/tasks/sub.ts';
  const ui = 'src/components/Task.tsx';
  const files = [
    file('tsconfig.json', '{ // 本仓库的别名\n"compilerOptions":{"baseUrl":".","paths":{"@core/*":["missing/*","packages/core/*"]},},}', 'json'),
    file(entry, "import { work } from '@core/tasks';\nexport function GET() { return work(); }"),
    file(barrel, "export * from './sub';"),
    file(service, "export async function work() { return import('../../../src/components/Task'); }"),
    file(ui, "const entry = require('../../app/api/tasks/route'); export default entry;"),
    file('src/services/save.ts', "import '../../src/components/Task';"),
    file('unrelated.ts', 'export const unrelated = 1;'),
  ];
  const graph = analyzeModuleArchitecture(files, '仓库');
  const edge = (from: string, to: string) => graph.edges.find(item => item.from === from && item.to === to);
  assert.equal(edge(entry, barrel)?.kind, 'import');
  assert.equal(edge(barrel, service)?.kind, 're-export');
  assert.equal(edge(service, ui)?.kind, 'dynamic-import');
  assert.equal(edge(ui, entry)?.kind, 'dynamic-import');
  assert.equal(edge('src/services/save.ts', ui)?.isReverseLayer, true);
  assert.equal(graph.reverseEdgeCount, 1);
  assert.deepEqual(graph.cyclePaths, [[entry, barrel, service, ui, entry]]);
  assert.deepEqual(graph.nodes.find(node => node.path === entry), { id: 'M0', path: entry, layer: 'entry', district: 'api/tasks', lines: 2, exportedCount: 1 });
  assert.equal(graph.nodes.find(node => node.path === 'unrelated.ts')?.district, 'root');
  assert.equal(graph.nodes.find(node => node.path === barrel)?.exportedCount, 1);
  assert.match(graph.mermaidSequence, /GET \/api\/tasks/);
  assert.match(graph.mermaidSequence, /源码调用 work\(\)/);
  assert.match(graph.mermaidSequence, /导出 work/);
  assert.doesNotMatch(graph.mermaidSequence, /unrelated/);
  for (const path of [entry, barrel, service, ui]) assert.ok(graph.mermaidSequence.includes(path));
});

test('多语言依赖按当前包定位，并支持无配置的根目录别名', () => {
  const files = [
    file('app/route.ts', "import '@/helpers';"), file('helpers/index.js', '', 'javascript'),
    file('pkg/routes/tasks.py', 'from ..core import auth\nfrom .sub import helper\nimport pkg.util', 'python'),
    ...['pkg/core/auth.py', 'pkg/routes/sub.py', 'pkg/util.py'].map(path => file(path, '', 'python')),
    file('go.mod', 'module example.local/app', 'text'), file('main.go', 'package main\nimport "example.local/app/store"', 'go'),
    file('store/data.go', 'package store', 'go'), file('src/lib.rs', 'use crate::db::save;', 'rust'), file('src/db.rs', 'pub fn save() {}', 'rust'),
  ];
  const graph = analyzeModuleArchitecture(files, '多语言');
  assert.deepEqual(graph.edges.map(edge => [edge.from, edge.to]), [
    ['app/route.ts', 'helpers/index.js'], ['pkg/routes/tasks.py', 'pkg/core/auth.py'], ['pkg/routes/tasks.py', 'pkg/routes/sub.py'],
    ['pkg/routes/tasks.py', 'pkg/util.py'], ['main.go', 'store/data.go'], ['src/lib.rs', 'src/db.rs'],
  ]);
});

test('多种边指向同一模块时，环路按模块去重且最多保留五条', () => {
  const files = Array.from({ length: 7 }, (_, i) => file('leaf' + i + '.ts', "export * from './central';"));
  files.unshift(file('central.ts', files.map(item => {
    const spec = './' + item.path.slice(0, -3);
    return "import '" + spec + "'; import('" + spec + "');";
  }).join('\n')));
  const { cyclePaths } = analyzeModuleArchitecture(files, '多环');
  assert.equal(cyclePaths.length, 5);
  assert.equal(new Set(cyclePaths.map(path => path.join('/'))).size, 5);
  assert.ok(cyclePaths.every(path => path.length === 3 && path[0] === path[2]));
});

test('外部路由仅提取当前方法使用的 Zod 契约，预演错误定位到导入的声明', () => {
  const files = [
    file('jsconfig.json', '{"compilerOptions":{"baseUrl":"src","paths":{"~/*":["*"]}}}', 'json'),
    file('src/schema.ts', [
      "import { z } from 'zod';", 'export const profile = z.object({',
      '  name: z.string().min(2).max(12),', '  email: z.string().email(),', '  id: z.string().uuid().optional(),',
      "  role: z.enum(['member', 'admin']),", '  count: z.number().int().positive(),', '  enabled: z.boolean().default(true),',
      '  tags: z.array(z.string()).optional(),', '  weight: z.number().positive().optional(),', '});',
    ].join('\n')),
    file('app/api/users/route.ts', [
      "import { profile as schema } from '~/schema';", "import { z } from 'zod';",
      'const paging = z.object({ limit: z.coerce.number().int().min(1).max(50) });',
      'export async function POST(req) { await verifySession(req); const data = await req.json(); return schema.safeParse(data); }',
      'export function GET(req) { return paging.parse(Object.fromEntries(req.nextUrl.searchParams)); }',
      "export function DELETE(req) { const raw = req.nextUrl.searchParams.get('size'); return Math.min(100, Number(raw)); }",
    ].join('\n')),
  ];
  const [post, get, del] = extractApiEndpoints(files);
  assert.deepEqual(post.bodySchema?.[0], { name: 'name', type: 'string', required: true, minLength: 2, maxLength: 12 });
  assert.equal(post.hasAuthGuard, true);
  assert.equal(get.hasAuthGuard, false);
  assert.equal(get.bodySchema, undefined);
  assert.deepEqual(get.querySchema, [{ name: 'limit', type: 'integer', required: true, minimum: 1, maximum: 50 }]);
  assert.deepEqual(del.querySchema, [{ name: 'size', type: 'number', required: false, maximum: 100 }]);
  const yaml = buildOpenApiYaml('外部项目', [post, get, del]);
  assert.match(yaml, /required: \["name","email","role","count"\]/);
  assert.match(yaml, /properties:\n +name:\n +type: string\n +minLength: 2\n +maxLength: 12/);
  assert.match(yaml, /name: limit\n +in: query\n +required: true\n +schema:\n +type: integer\n +minimum: 1\n +maximum: 50/);
  assert.match(yaml, /enum: \["member","admin"\]/);
  const simulate = (method: string, body?: unknown, query?: Record<string, string>) => simulateApiEndpoint({ files, method, path: post.path, body, query });
  const valid = { name: 'Anne', email: 'a@example.org', role: 'member', count: 2 };
  assert.equal(simulate('POST', valid).status, 201);
  assert.equal(simulate('GET', undefined, { limit: '50' }).status, 200);
  assert.equal(simulate('GET', undefined, { limit: '51' }).status, 400);
  assert.equal(simulate('GET').status, 400);
  const blocked = simulate('POST', { name: 'a', email: '?', role: 'unknown', id: 'invalid', weight: 0, tags: false });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.securityVerdict.badge, '源码 Schema 守卫已拦截');
  assert.match(blocked.securityVerdict.detail, /未执行业务运行时/);
  const { violations } = blocked.responseBody as { violations: { field: string; rule: string; sourceFile: string; line: number }[] };
  assert.deepEqual(violations[0], { field: 'body.name', rule: 'minLength: 2', sourceFile: 'src/schema.ts', line: 3 });
  assert.deepEqual(violations.map(item => item.rule), ['minLength: 2', 'format: email', 'format: uuid', 'enum: ["member","admin"]', 'required', 'type: array', 'exclusiveMinimum: 0']);
  assert.equal(simulate('POST', { ...valid, name: '<script>' }).status, 400);
});

test('FastAPI 的参数引用同仓模型，字段必填性、范围及错误位置来自模型定义', () => {
  const files = [
    file('api/models.py', [
      'from pydantic import BaseModel, Field', 'class Task(BaseModel):',
      '    title: str = Field(..., min_length=2, max_length=30)', '    priority: int = Field(ge=1, le=5)',
      '    score: float = 0.5', '    done: bool = False', '    labels: Optional[list[str]] = None',
    ].join('\n'), 'python'),
    file('api/routes.py', [
      'from .models import Task as Create', '@app.post("/tasks/{team}")',
      'async def submit(payload: Create, user = Depends(get_current_user)):', '    return payload',
    ].join('\n'), 'python'),
  ];
  const [ep] = extractApiEndpoints(files);
  assert.equal(ep.hasAuthGuard, true);
  assert.deepEqual(ep.bodySchema, [
    { name: 'title', type: 'string', required: true, minLength: 2, maxLength: 30 },
    { name: 'priority', type: 'integer', required: true, minimum: 1, maximum: 5 },
    { name: 'score', type: 'number', required: false }, { name: 'done', type: 'boolean', required: false },
    { name: 'labels', type: 'array', required: false },
  ]);
  const yaml = buildOpenApiYaml('任务', [ep]);
  assert.match(yaml, /required: \["title","priority"\]/);
  assert.match(yaml, /priority:\n +type: integer\n +minimum: 1\n +maximum: 5/);
  const simulate = (body: unknown) => simulateApiEndpoint({ files, method: 'POST', path: '/tasks/core', body });
  assert.equal(simulate({ title: '任务', priority: 3 }).status, 201);
  const blocked = simulate({ priority: 6 });
  assert.equal(blocked.status, 422);
  assert.deepEqual((blocked.responseBody as { violations: unknown[] }).violations, [
    { field: 'body.title', rule: 'required', sourceFile: 'api/models.py', line: 3 },
    { field: 'body.priority', rule: 'maximum: 5', sourceFile: 'api/models.py', line: 4 },
  ]);
});
