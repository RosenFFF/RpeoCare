import { cachedSchema } from '../audit/schema';
import { createHash } from 'node:crypto';
import type { ProjectSourceKind, SampleProjectDescriptor, StudioProjectFile } from '../../contracts/studio';
import { isCliSnapshotWorkspace, type ParsedRemoteRepository, type WorkspaceZone } from '../../contracts/zones';
import { getStudioProject, getSnapshot, workbenchDb } from '../workbench/store';
import { getOverview } from '../workbench/overview';
import { withGithubOwner } from '../github/connection';
import { githubHeaders } from '../audit/github';
import { giteeApi } from '../gitee/api';
import * as gitTree from '../local/git-tree';
import { parseRemoteRepositoryUrl } from '../remote/url';

/**
 * 内置多文件示例工程数据集与本地工程代码读取层。
 * 既支持零配置秒级加载内置示例工程体验 RAG/架构/测试/审查全链路，
 * 也兼容读取用户上传的本地源码以及已连接的真实 GitHub 仓库快照。
 */

interface SampleProjectEntry {
  descriptor: SampleProjectDescriptor;
  files: StudioProjectFile[];
}

const SAMPLE_PROJECTS: SampleProjectEntry[] = [
  {
    descriptor: {
      id: 'nextjs-taskhub',
      repoUrl: 'https://github.com/repocare-samples/nextjs-taskhub',
      fullName: 'repocare-samples/nextjs-taskhub',
      branch: 'main',
      sha: 'sample00000000000000000000000000taskhub1',
      title: 'TaskHub · Next.js 全栈任务协作平台',
      stack: 'Next.js 16 · TypeScript · SQLite · Zod',
      description: '包含 REST API 路由、鉴权中间件、任务流转服务、React 看板组件与单元测试，内含待审查的边界与安全隐患供演练。',
      fileCount: 8,
      highlights: ['API 路由文档提取', 'SQL 拼接与输入校验安全审查', '模块架构拓扑图生成', '边界单元测试自动补全'],
    },
    files: [
      {
        path: 'README.md',
        language: 'markdown',
        size: 720,
        content: `# TaskHub 全栈任务协作引擎

TaskHub 是一个面向研发团队的轻量级看板与接口服务工程（Next.js App Router + TypeScript + SQLite）。

## 核心模块
- \`src/app/api/tasks/route.ts\`: 任务列表查询与创建接口
- \`src/app/api/tasks/[id]/route.ts\`: 单个任务状态流转与删除
- \`src/app/api/auth/session/route.ts\`: 会话鉴权接口
- \`src/services/task-service.ts\`: 任务持久化、状态校验与统计逻辑
- \`src/lib/security.ts\`: HTML 消毒与输入校验辅助工具
- \`src/components/TaskBoard.tsx\`: 看板状态视图组件

## 运行测试
\`\`\`bash
npm test
npm run lint
\`\`\`
`,
      },
      {
        path: 'package.json',
        language: 'json',
        size: 460,
        content: `{
  "name": "nextjs-taskhub",
  "version": "1.2.0",
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "lint": "eslint src tests",
    "test": "tsx --test tests/*.test.ts"
  },
  "dependencies": {
    "next": "^16.0.0",
    "react": "^19.0.0",
    "zod": "^4.0.0"
  }
}
`,
      },
      {
        path: 'src/app/api/auth/session/route.ts',
        language: 'typescript',
        size: 840,
        content: `import { NextRequest, NextResponse } from 'next/server';
import { verifySessionToken } from '@/lib/security';

/**
 * 获取当前登录用户的会话上下文。
 */
export async function GET(request: NextRequest) {
  const token = request.cookies.get('taskhub_session')?.value;
  if (!token) {
    return NextResponse.json({ authenticated: false, user: null }, { status: 200 });
  }
  const session = verifySessionToken(token);
  if (!session) {
    return NextResponse.json({ authenticated: false, error: 'Invalid session' }, { status: 401 });
  }
  return NextResponse.json({ authenticated: true, user: session });
}

/**
 * 创建新会话（演示登录流程）。
 */
export async function POST(request: NextRequest) {
  const body = await request.json() as { email?: string; role?: string };
  if (!body.email || !body.email.includes('@')) {
    return NextResponse.json({ error: '请输入合法邮箱地址' }, { status: 400 });
  }
  return NextResponse.json({ ok: true, email: body.email, role: body.role || 'member' }, { status: 201 });
}
`,
      },
      {
        path: 'src/app/api/tasks/route.ts',
        language: 'typescript',
        size: 1320,
        content: `import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { listTasks, createTask } from '@/services/task-service';

const createTaskSchema = z.object({
  title: z.string().trim().min(1).max(120),
  priority: z.enum(['low', 'medium', 'high']).default('medium'),
  assignee: z.string().trim().max(64).optional(),
  description: z.string().max(2000).optional(),
});

/**
 * GET /api/tasks
 * 分页查询任务列表，支持按状态和关键词筛选。
 */
export async function GET(request: NextRequest) {
  const status = request.nextUrl.searchParams.get('status') || undefined;
  const keyword = request.nextUrl.searchParams.get('q') || undefined;
  const page = Number(request.nextUrl.searchParams.get('page') || 1);
  // 注意：此处未限制 pageSize 最大上限，可能引发大页查询风险
  const pageSize = Number(request.nextUrl.searchParams.get('pageSize') || 20);
  const items = listTasks({ status, keyword, page, pageSize });
  return NextResponse.json({ items, page, pageSize });
}

/**
 * POST /api/tasks
 * 创建新任务卡片并写入任务队列。
 */
export async function POST(request: NextRequest) {
  try {
    const payload = createTaskSchema.parse(await request.json());
    const created = createTask(payload);
    return NextResponse.json({ task: created }, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : '创建任务失败' },
      { status: 400 },
    );
  }
}
`,
      },
      {
        path: 'src/app/api/tasks/[id]/route.ts',
        language: 'typescript',
        size: 1050,
        content: `import { NextRequest, NextResponse } from 'next/server';
import { transitionTaskStatus, deleteTask } from '@/services/task-service';

/**
 * PATCH /api/tasks/:id
 * 更新指定任务的流转状态。
 */
export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = await request.json() as { status?: string };
  if (!body.status) {
    return NextResponse.json({ error: '缺少目标状态 status' }, { status: 400 });
  }
  const updated = transitionTaskStatus(id, body.status);
  if (!updated) {
    return NextResponse.json({ error: '任务不存在或状态转移非法' }, { status: 404 });
  }
  return NextResponse.json({ task: updated });
}

/**
 * DELETE /api/tasks/:id
 * 删除任务记录（待补充权限校验）。
 */
export async function DELETE(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const removed = deleteTask(id);
  return NextResponse.json({ deleted: removed }, { status: removed ? 200 : 404 });
}
`,
      },
      {
        path: 'src/services/task-service.ts',
        language: 'typescript',
        size: 1580,
        content: `import { sanitizeHtmlText } from '@/lib/security';

export type TaskStatus = 'todo' | 'in_progress' | 'done';

export interface TaskRecord {
  id: string;
  title: string;
  priority: 'low' | 'medium' | 'high';
  status: TaskStatus;
  assignee?: string;
  description: string;
  createdAt: string;
}

const VALID_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  todo: ['in_progress', 'done'],
  in_progress: ['todo', 'done'],
  done: ['in_progress'],
};

const memoryStore = new Map<string, TaskRecord>();

export function listTasks(query: { status?: string; keyword?: string; page: number; pageSize: number }): TaskRecord[] {
  const all = Array.from(memoryStore.values()).filter((item) => {
    if (query.status && item.status !== query.status) return false;
    if (query.keyword && !item.title.toLowerCase().includes(query.keyword.toLowerCase())) return false;
    return true;
  });
  const start = Math.max(0, (query.page - 1) * query.pageSize);
  return all.slice(start, start + query.pageSize);
}

export function createTask(input: { title: string; priority: 'low' | 'medium' | 'high'; assignee?: string; description?: string }): TaskRecord {
  const id = \`task_\${Date.now().toString(36)}_\${Math.random().toString(36).slice(2, 6)}\`;
  const record: TaskRecord = {
    id,
    title: sanitizeHtmlText(input.title),
    priority: input.priority,
    status: 'todo',
    assignee: input.assignee,
    description: sanitizeHtmlText(input.description || ''),
    createdAt: new Date().toISOString(),
  };
  memoryStore.set(id, record);
  return record;
}

export function transitionTaskStatus(id: string, nextStatus: string): TaskRecord | null {
  const current = memoryStore.get(id);
  if (!current) return null;
  if (!['todo', 'in_progress', 'done'].includes(nextStatus)) return null;
  const target = nextStatus as TaskStatus;
  if (current.status !== target && !VALID_TRANSITIONS[current.status].includes(target)) {
    return null;
  }
  const updated = { ...current, status: target };
  memoryStore.set(id, updated);
  return updated;
}

export function deleteTask(id: string): boolean {
  return memoryStore.delete(id);
}
`,
      },
      {
        path: 'src/lib/security.ts',
        language: 'typescript',
        size: 740,
        content: `/**
 * 安全校验与会话令牌验证工具函数。
 */
export function sanitizeHtmlText(input: string): string {
  return input.replace(/[<>&"']/g, (ch) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] || ch
  ));
}

export function verifySessionToken(token: string): { userId: string; role: string } | null {
  // 待改进：当前为演示前缀解析，生产环境需改为 HMAC-SHA256 签名验证
  if (!token.startsWith('th_') || token.length < 10) return null;
  return { userId: token.slice(3, 12), role: 'member' };
}

export function buildUnsafeSqlPreview(table: string, filter: string): string {
  // 刻意保留用于代码审查演练的 SQL 字符串拼接示例
  return \`SELECT * FROM \${table} WHERE title = '\${filter}'\`;
}
`,
      },
      {
        path: 'src/components/TaskBoard.tsx',
        language: 'typescript',
        size: 680,
        content: `'use client';
import React from 'react';
import type { TaskRecord } from '@/services/task-service';

export function TaskBoard({ tasks, onMove }: { tasks: TaskRecord[]; onMove: (id: string, status: string) => void }) {
  return (
    <section aria-label="任务协作看板">
      {tasks.map((task) => (
        <article key={task.id}>
          <h3>{task.title}</h3>
          <span>{task.priority}</span>
          <button type="button" onClick={() => onMove(task.id, 'done')}>标记完成</button>
        </article>
      ))}
    </section>
  );
}
`,
      },
    ],
  },
  {
    descriptor: {
      id: 'fastapi-ai-gateway',
      repoUrl: 'https://github.com/repocare-samples/fastapi-ai-gateway',
      fullName: 'repocare-samples/fastapi-ai-gateway',
      branch: 'main',
      sha: 'sample0000000000000000000000000aigateway2',
      title: 'PulseGate · FastAPI 智能推理与缓存网关',
      stack: 'Python 3.12 · FastAPI · Pydantic · Pytest',
      description: '跨语言 Python 后端微服务工程，涵盖推理路由、Prompt 安全过滤、LRU 缓存服务与 Pytest 回归用例。',
      fileCount: 6,
      highlights: ['FastAPI 路由接口文档化', 'Prompt 注入安全检查', 'Python 依赖拓扑分析', 'Pytest 边界用例生成'],
    },
    files: [
      {
        path: 'README.md',
        language: 'markdown',
        size: 560,
        content: `# PulseGate · FastAPI 智能推理网关

提供统一的大模型推理路由、语义响应缓存、敏感内容拦截以及健康探针接口。

## 启动与测试
\`\`\`bash
uvicorn app.main:app --reload
pytest -q
\`\`\`
`,
      },
      {
        path: 'pyproject.toml',
        language: 'toml',
        size: 320,
        content: `[project]
name = "pulsegate-ai-gateway"
version = "0.4.0"
requires-python = ">=3.11"
dependencies = ["fastapi>=0.115.0", "pydantic>=2.9.0", "httpx>=0.27.0"]

[tool.pytest.ini_options]
testpaths = ["tests"]
`,
      },
      {
        path: 'app/main.py',
        language: 'python',
        size: 540,
        content: `from fastapi import FastAPI
from app.routers import inference

app = FastAPI(title="PulseGate AI Gateway", version="0.4.0")
app.include_router(inference.router, prefix="/api/v1")

@app.get("/health")
async def health_check() -> dict[str, str]:
    """服务存活探针端点"""
    return {"status": "ok", "service": "pulsegate"}
`,
      },
      {
        path: 'app/routers/inference.py',
        language: 'python',
        size: 980,
        content: `from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from app.services.cache import ResponseCache
from app.security.guard import detect_prompt_injection

router = APIRouter(tags=["inference"])
cache = ResponseCache(max_entries=256)

class CompletionRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=8000)
    model: str = Field(default="deepseek-chat")
    temperature: float = Field(default=0.3, ge=0.0, le=2.0)

@router.post("/completions")
async def create_completion(payload: CompletionRequest) -> dict[str, object]:
    """执行受安全策略保护的推理补全请求"""
    if detect_prompt_injection(payload.prompt):
        raise HTTPException(status_code=400, detail="输入触发 Prompt 安全规则拦截")
    cached = cache.get(payload.model, payload.prompt)
    if cached is not None:
        return {"cached": True, "model": payload.model, "content": cached}
    answer = f"[{payload.model}] 已处理 {len(payload.prompt)} 字符输入"
    cache.set(payload.model, payload.prompt, answer)
    return {"cached": False, "model": payload.model, "content": answer}
`,
      },
      {
        path: 'app/services/cache.py',
        language: 'python',
        size: 620,
        content: `from collections import OrderedDict
import hashlib

class ResponseCache:
    """基于 OrderedDict 的轻量 LRU 响应缓存"""
    def __init__(self, max_entries: int = 128) -> None:
        self.max_entries = max(1, max_entries)
        self._store: OrderedDict[str, str] = OrderedDict()

    def _make_key(self, model: str, prompt: str) -> str:
        digest = hashlib.sha256(f"{model}:{prompt}".encode("utf-8")).hexdigest()
        return digest

    def get(self, model: str, prompt: str) -> str | None:
        key = self._make_key(model, prompt)
        if key not in self._store:
            return None
        self._store.move_to_end(key)
        return self._store[key]

    def set(self, model: str, prompt: str, value: str) -> None:
        key = self._make_key(model, prompt)
        self._store[key] = value
        self._store.move_to_end(key)
        if len(self._store) > self.max_entries:
            self._store.popitem(last=False)
`,
      },
      {
        path: 'app/security/guard.py',
        language: 'python',
        size: 520,
        content: `import re

INJECTION_PATTERNS = [
    re.compile(r"ignore\\s+(all\\s+)?previous\\s+instructions", re.IGNORECASE),
    re.compile(r"reveal\\s+system\\s+prompt", re.IGNORECASE),
    re.compile(r"rm\\s+-rf\\s+/", re.IGNORECASE),
]

def detect_prompt_injection(prompt: str) -> bool:
    """检测常见越狱与危险命令注入特征"""
    return any(pattern.search(prompt) for pattern in INJECTION_PATTERNS)
`,
      },
    ],
  },
];

/** 保证本地工程文件表初始化 */
const ensureStudioFilesTable = cachedSchema(workbenchDb, database => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS studio_local_files (
      owner TEXT NOT NULL,
      repo_url TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      files_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner, repo_url)
    );
  `);
});

export function sampleIdForFiles(files: StudioProjectFile[]): string | undefined {
  return SAMPLE_PROJECTS.find(project => project.files === files)?.descriptor.id;
}

export function listSampleProjects(): SampleProjectDescriptor[] {
  return SAMPLE_PROJECTS.map((item) => item.descriptor);
}

export function findSampleProjectById(idOrUrl: string): SampleProjectEntry | undefined {
  return SAMPLE_PROJECTS.find(
    (entry) => entry.descriptor.id === idOrUrl || entry.descriptor.repoUrl === idOrUrl,
  );
}

function isRemoteSource(kind?: ProjectSourceKind) {
  return kind === 'github' || kind === 'gitee';
}

function workspaceFileKey(owner: string, repoUrl: string, branch?: string, preferredZone?: WorkspaceZone) {
  const project = getStudioProject(owner, preferredZone);
  if (project?.repoUrl !== repoUrl || !isRemoteSource(project.sourceKind)) return repoUrl;
  const selectedBranch = project.branch || 'main';
  const requestedBranch = branch || selectedBranch;
  const revision = requestedBranch === selectedBranch ? project.sourceSha : undefined;
  return `${repoUrl}#${encodeURIComponent(requestedBranch)}@${revision || ''}`;
}

export function saveLocalWorkspaceFiles(
  owner: string,
  repoUrl: string,
  commitSha: string,
  files: StudioProjectFile[],
  branch?: string,
  preferredZone?: WorkspaceZone,
) {
  saveWorkspaceFilesAtKey(owner, workspaceFileKey(owner, repoUrl, branch, preferredZone), commitSha, files);
}

function saveWorkspaceFilesAtKey(owner: string, key: string, commitSha: string, files: StudioProjectFile[]) {
  const database = ensureStudioFilesTable();
  database
    .prepare(
      `INSERT INTO studio_local_files (owner, repo_url, commit_sha, files_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner, repo_url) DO UPDATE SET commit_sha=excluded.commit_sha, files_json=excluded.files_json, updated_at=excluded.updated_at`,
    )
    .run(owner, key, commitSha, JSON.stringify(files), new Date().toISOString());
}

/**
 * 删除指定会话与仓库的本地热修复缓存记录，用于重新加载内置示例工程时恢复初始代码状态。
 */
export function deleteLocalWorkspaceFiles(owner: string, repoUrl: string): void {
  const database = ensureStudioFilesTable();
  database
    .prepare('DELETE FROM studio_local_files WHERE owner = ? AND repo_url = ?')
    .run(owner, repoUrl);
}

export function getLocalWorkspaceFiles(
  owner: string,
  repoUrl: string,
  branch?: string,
  preferredZone?: WorkspaceZone,
): { commitSha: string; files: StudioProjectFile[] } | null {
  const database = ensureStudioFilesTable();
  const row = database
    .prepare('SELECT commit_sha, files_json FROM studio_local_files WHERE owner = ? AND repo_url = ?')
    .get(owner, workspaceFileKey(owner, repoUrl, branch, preferredZone)) as { commit_sha: string; files_json: string } | undefined;
  if (!row) return null;
  try {
    return {
      commitSha: row.commit_sha,
      files: JSON.parse(row.files_json) as StudioProjectFile[],
    };
  } catch {
    return null;
  }
}

export function inferLanguageFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (/\.(?:tsx?|mts|cts)$/.test(lower)) return 'typescript';
  if (/\.(?:jsx?|mjs|cjs)$/.test(lower)) return 'javascript';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.vue')) return 'vue';
  if (lower.endsWith('.svelte')) return 'svelte';
  if (lower.endsWith('.java')) return 'java';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'markdown';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.toml')) return 'toml';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.css')) return 'css';
  return 'text';
}

function mountedLocalPath(project: ReturnType<typeof getStudioProject>, repoUrl: string): string | undefined {
  if (project?.repoUrl !== repoUrl || project.sourceKind !== 'local') return;
  const path = project.localPath;
  return path && !isCliSnapshotWorkspace({ rootPath: path }) ? path : undefined;
}

function isWorkspaceSource(path: string): boolean {
  return !/(^|\/)(?:node_modules|\.next|dist|build|coverage|target|vendor|\.venv|__pycache__)(?:\/|$)/i.test(path)
    && (inferLanguageFromPath(path) !== 'text' || /\.(?:rb|php|cs|cpp|c|h|hpp|swift|kt)$/i.test(path) || /(^|\/)go\.mod$/.test(path));
}

type WorkingTreeFile = Pick<StudioProjectFile, 'path' | 'size' | 'content'>;

function readWorkingFileAtRoot(root: string, path: string, maxBytes?: number): WorkingTreeFile | null {
  const file = gitTree.locateFile(root, path);
  if (!file) return null;
  return { path, size: file.stat.size, content: gitTree.workingText(file, maxBytes) };
}

function listFilesFromGitIndex(localPath: string, { maxFiles, maxBytes }: { maxFiles: number; maxBytes: number }): WorkingTreeFile[] {
  const { root, git } = gitTree.openRepository(localPath);
  const output = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const paths = [...new Set(output.toString('utf8').split('\0').filter(isWorkspaceSource))].sort();
  const files: WorkingTreeFile[] = [];
  for (const path of paths) {
    if (files.length >= maxFiles) break;
    try {
      const file = readWorkingFileAtRoot(root, path, maxBytes);
      if (file) files.push(file);
    } catch {
      // 跳过超限、非文本、符号链接以及枚举后发生变化的条目。
    }
  }
  return files;
}

function readFileFromGitIndex(localPath: string, targetPath: string): WorkingTreeFile | null {
  const path = gitTree.safePath(targetPath);
  if (!isWorkspaceSource(path)) return null;
  const { root, git } = gitTree.openRepository(localPath);
  // 单独补读也仅限 Git 已跟踪或未忽略的文件，并使用与列表相同的安全读取原语。
  const entries = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', path]);
  if (!entries.toString('utf8').split('\0').includes(path)) return null;
  return readWorkingFileAtRoot(root, path);
}

// 兼容仅导出底层读取函数的工作树模块，优先采用模块提供的完整读盘接口。
const indexReaders = { listSafeWorkingTreeFiles: listFilesFromGitIndex, readSafeWorkingTreeFile: readFileFromGitIndex };
const { listSafeWorkingTreeFiles, readSafeWorkingTreeFile } = { ...indexReaders, ...gitTree };

function asStudioFile({ path, size, content }: WorkingTreeFile): StudioProjectFile {
  return { path, size, content, language: inferLanguageFromPath(path) };
}

function workingTreeDigest(files: StudioProjectFile[]): string {
  // 固定条目顺序；等长改写、重命名、新增与删除均参与内容版本计算。
  const entries = files.map(({ path, size, content }) =>
    JSON.stringify([path, size, createHash('sha1').update(content).digest('hex')]),
  );
  return createHash('sha1').update(entries.sort().join('\n')).digest('hex');
}

/** 从当前挂载的工作树单独补读文件，目标可以位于首批索引文件之外。 */
export async function readSingleProjectFileLive(
  owner: string,
  repoUrl: string,
  _branch: string,
  targetPath: string,
  signal?: AbortSignal,
  preferredZone?: WorkspaceZone,
): Promise<StudioProjectFile | null> {
  const project = getStudioProject(owner, preferredZone);
  const localPath = mountedLocalPath(project, repoUrl);
  if (!localPath) return null;
  signal?.throwIfAborted();
  try {
    const file = readSafeWorkingTreeFile(localPath, targetPath);
    return file ? asStudioFile(file) : null;
  } catch {
    // 拒绝的路径和已从工作树删除的文件均不使用旧缓存补齐。
    return null;
  }
}

/**
 * 统一读取当前已选工程的代码文件列表。
 * 本机挂载工程实时读取工作树。其他来源沿用工作区缓存、内置示例、体检快照与远端提交的读取顺序。
 */
export async function resolveProjectFiles(
  owner: string,
  repoUrl: string,
  branch = 'main',
  signal?: AbortSignal,
  preferredZone?: WorkspaceZone,
): Promise<{ commitSha: string; branch: string; files: StudioProjectFile[]; sourceKind: ProjectSourceKind }> {
  const current = getStudioProject(owner, preferredZone);
  const localPath = mountedLocalPath(current, repoUrl);
  if (localPath) {
    signal?.throwIfAborted();
    let files: StudioProjectFile[];
    try {
      files = listSafeWorkingTreeFiles(localPath, { maxFiles: 160, maxBytes: 96 * 1024 }).map(asStudioFile);
    } catch {
      // 目录卸载或暂时不可读时，仅恢复该工作区最后一次成功保存的快照。
      const saved = getLocalWorkspaceFiles(owner, repoUrl, branch, preferredZone);
      return { commitSha: saved?.commitSha ?? 'unknown', branch, files: saved?.files ?? [], sourceKind: 'local' };
    }
    const commitSha = workingTreeDigest(files);
    saveLocalWorkspaceFiles(owner, repoUrl, commitSha, files, branch, preferredZone);
    return { commitSha, branch, files, sourceKind: 'local' };
  }

  const local = getLocalWorkspaceFiles(owner, repoUrl, branch, preferredZone);
  const selected = current?.repoUrl === repoUrl ? current : undefined;
  const revision = selected && (selected.branch || 'main') === branch ? selected.sourceSha : undefined;
  const sample = isRemoteSource(selected?.sourceKind) ? undefined : findSampleProjectById(repoUrl);
  let remote: ParsedRemoteRepository | undefined;
  try {
    remote = parseRemoteRepositoryUrl(repoUrl);
  } catch {
    // 示例 ID 和本地工程标识也可以作为工作区缓存键。
  }
  const sourceKind = selected?.sourceKind ?? (sample ? 'sample' : remote?.provider ?? 'github');
  if (local && local.files.length > 0) {
    return {
      commitSha: local.commitSha,
      branch: sample ? sample.descriptor.branch : branch,
      files: local.files,
      sourceKind,
    };
  }

  if (sample) {
    return {
      commitSha: sample.descriptor.sha,
      branch: sample.descriptor.branch,
      files: sample.files,
      sourceKind: 'sample',
    };
  }

  const overview = getOverview(owner);
  if (overview.report && overview.report.repository.url === repoUrl) {
    const snap = getSnapshot(overview.report.runId);
    if (snap?.repository.url === repoUrl && snap.repository.branch === branch && (!revision || snap.repository.sha === revision) && snap.contents.some(item => !item.error && item.content.trim() && /\.(?:[cm]?[jt]sx?|py|go|java|rs|rb|php|cs|cpp|c|swift|kt|vue|svelte)$/i.test(item.path))) {
      return {
        commitSha: snap.repository.sha,
        branch: snap.repository.branch,
        files: snap.contents
          .filter((item) => !item.error && item.content.trim().length > 0)
          .map((item) => ({
            path: item.path,
            language: inferLanguageFromPath(item.path),
            size: item.content.length,
            content: item.content,
          })),
        sourceKind: snap.repository.sourceKind ?? remote?.provider ?? sourceKind,
      };
    }
  }

  if (remote) {
    const timeout = AbortSignal.timeout(12_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const cacheKey = workspaceFileKey(owner, repoUrl, branch, preferredZone);
    try {
      const result = await readRemoteStudioFiles(owner, remote, branch, revision, requestSignal);
      if (result && result.files.length > 0) {
        saveWorkspaceFilesAtKey(owner, cacheKey, result.commitSha, result.files);
        return { ...result, branch, sourceKind: remote.provider };
      }
    } catch {
      // 远端读取失败时由上层展示空文件列表。
    }
  }

  return { commitSha: 'unknown', branch, files: [], sourceKind };
}

type StudioTreeEntry = { path: string; type: string; mode?: string | number; size?: number; sha?: string };

async function readRemoteStudioFiles(
  owner: string, remote: ParsedRemoteRepository, branch: string, revision: string | undefined, signal: AbortSignal,
) {
  const repoPath = `${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.name)}`;
  if (remote.provider === 'gitee') {
    const read = (path: string) => giteeApi(owner, `/api/v5/repos/${repoPath}${path}`, { signal });
    let commitSha = revision;
    if (!commitSha) {
      const commits = await read(`/commits?sha=${encodeURIComponent(branch)}&per_page=1`) as { sha?: string }[];
      commitSha = commits[0]?.sha;
    }
    if (!commitSha || !/^[a-f0-9]{40}$/i.test(commitSha)) return null;
    const tree = await read(`/git/trees/${commitSha}?recursive=1`) as { tree: StudioTreeEntry[] };
    const files = await readStudioTree(tree.tree, signal, async node => {
      if (!node.sha || !/^[a-f0-9]{40}$/i.test(node.sha)) return null;
      const blob = await read(`/git/blobs/${node.sha}`) as { encoding?: string; content?: string };
      if (blob.encoding !== 'base64' || typeof blob.content !== 'string') return null;
      const encoded = blob.content.replace(/\s/g, '');
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length > 60_000 || bytes.includes(0) || bytes.toString('base64') !== encoded) return null;
      return bytes.toString('utf8');
    });
    return { commitSha, files };
  }

  return withGithubOwner(owner, async () => {
    const apiBase = `https://api.github.com/repos/${repoPath}`;
    const read = (path: string, accept?: string) =>
      fetch(apiBase + path, { headers: githubHeaders(accept), signal, redirect: 'error' });
    const branchRes = await read(`/commits/${encodeURIComponent(revision || branch)}`);
    if (!branchRes.ok) return null;
    const commit = await branchRes.json() as { sha?: string; commit?: { tree?: { sha?: string } } };
    const commitSha = commit.sha;
    const treeSha = commit.commit?.tree?.sha;
    if (!commitSha || !treeSha) return null;
    const treeRes = await read(`/git/trees/${encodeURIComponent(treeSha)}?recursive=1`);
    if (!treeRes.ok) return null;
    const tree = await treeRes.json() as { tree: StudioTreeEntry[] };
    const files = await readStudioTree(tree.tree, signal, async node => {
      const path = node.path.split('/').map(encodeURIComponent).join('/');
      const response = await read(`/contents/${path}?ref=${encodeURIComponent(commitSha)}`, 'application/vnd.github.raw+json');
      return response.ok ? response.text() : null;
    });
    return { commitSha, files };
  });
}

async function readStudioTree(
  tree: StudioTreeEntry[], signal: AbortSignal, readContent: (node: StudioTreeEntry) => Promise<string | null>,
): Promise<StudioProjectFile[]> {
  const candidates = tree
    .filter(node => node?.type === 'blob' && String(node.mode) !== '120000' && (node.size ?? 0) <= 60_000)
    .filter(node => typeof node.path === 'string' && /\.(ts|tsx|js|jsx|py|go|rs|java|md|json)$/i.test(node.path)
      && !node.path.includes('node_modules/') && !node.path.includes('package-lock.json')
      && !node.path.includes('\\') && node.path.split('/').every(part => part && part !== '.' && part !== '..'))
    .sort((a, b) => priorityScore(b.path) - priorityScore(a.path))
    .slice(0, 12);
  const files: StudioProjectFile[] = [];
  for (let start = 0; start < candidates.length && !signal.aborted; start += 4) {
    const batch = candidates.slice(start, start + 4);
    const results = await Promise.allSettled(batch.map(readContent));
    for (const [index, result] of results.entries()) {
      if (result.status !== 'fulfilled' || !result.value?.trim()) continue;
      const { path } = batch[index];
      const content = result.value;
      files.push({ path, language: inferLanguageFromPath(path), size: content.length, content: content.slice(0, 24_000) });
    }
  }
  return files;
}

function priorityScore(filePath: string): number {
  const lower = filePath.toLowerCase();
  if (lower === 'readme.md' || lower === 'package.json' || lower === 'pyproject.toml') return 100;
  if (lower.includes('/api/') || lower.includes('route.') || lower.includes('router')) return 90;
  if (lower.startsWith('src/') || lower.startsWith('app/')) return 75;
  if (lower.includes('test')) return 50;
  return 20;
}

/**
 * 将实时热修复或编辑后的文件内容应用到当前工程快照并持久化到工作区表。
 */
export async function applyPatchToProjectFile(
  owner: string,
  repoUrl: string,
  branch: string,
  targetPath: string,
  newContent: string,
  preferredZone?: WorkspaceZone,
): Promise<{ patchedFile: StudioProjectFile; files: StudioProjectFile[]; commitSha: string }> {
  const cleanTarget = targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = await resolveProjectFiles(owner, repoUrl, branch, undefined, preferredZone);
  let patchedFile: StudioProjectFile | null = null;

  const updatedFiles = resolved.files.map((file) => {
    if (file.path === cleanTarget) {
      patchedFile = {
        ...file,
        content: newContent,
        size: newContent.length,
      };
      return patchedFile;
    }
    return file;
  });

  if (!patchedFile) {
    patchedFile = {
      path: cleanTarget,
      language: inferLanguageFromPath(cleanTarget),
      size: newContent.length,
      content: newContent,
    };
    updatedFiles.push(patchedFile);
  }

  const commitSha = createHash('sha1').update(JSON.stringify(updatedFiles)).digest('hex');
  saveLocalWorkspaceFiles(owner, repoUrl, commitSha, updatedFiles, branch, preferredZone);

  return {
    patchedFile,
    files: updatedFiles,
    commitSha,
  };
}
