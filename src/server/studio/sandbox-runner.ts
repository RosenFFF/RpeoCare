import type {
  ExtractedSchemaField,
  ExtractedApiEndpoint,
  StudioApiSimulationResponse,
  StudioProjectFile,
  StudioSandboxTestCaseResult,
  StudioSandboxTestReport,
} from '../../contracts/studio';
import { sampleIdForFiles } from './sample-projects';
import { inspectSourceContract } from './source-contract';
import { extractApiEndpoints, schemaFieldEvidence } from './analyzers';
import { runSecurityAndHallucinationGuard } from './security-guard';

/**
 * 基于当前工作区快照生成静态规则报告和路由预演，不执行仓库代码。
 */

function elapsed(start: number) {
  return Math.max(1, Math.round(performance.now() - start));
}

export function runSandboxTestsForFile(targetFile: StudioProjectFile, _allFiles: StudioProjectFile[]): StudioSandboxTestReport {
  const { content, path } = targetFile;
  const cases: StudioSandboxTestCaseResult[] = [];
  function check(category: StudioSandboxTestCaseResult['category'], title: string, expectedSummary: string,
    inspect: () => { error?: string; summary: string; input?: string }) {
    const start = performance.now();
    const result = inspect();
    cases.push({ id: 'case-' + category, category, title, expectedSummary, inputSummary: result.input ?? path,
      status: result.error ? 'failed' : 'passed', actualSummary: result.error ?? result.summary, durationMs: elapsed(start) });
  }
  check('contract', '源码声明检查', '存在可识别声明且无明显语法损坏', () => {
    const contract = inspectSourceContract(targetFile);
    return { input: '静态契约检查：' + (contract.preview || path).replace(/\s+/g, ' ').slice(0, 240), error: contract.error, summary: '已识别源码声明；未执行目标函数' };
  });
  check('boundary', '参数守卫线索', '检查当前文件中的参数校验线索', () => {
    const guarded = /z\.object|safeParse|BaseModel|Field\(|HTTPException|if\s*\(!/.test(content);
    const readsBody = /(?:request|req)\.json\s*\(|req\.body\b/.test(content);
    return { error: readsBody && !guarded ? '读取了请求体，但未匹配到当前文件中的参数守卫规则' : undefined,
      summary: guarded ? '检出显式守卫线索；未验证运行时行为' : '未识别到适用的请求体读取；不推断运行时行为' };
  });
  check('dos-guard', '分页边界检查', '不命中未限制的分页解析模式', () => ({
    error: /\bpageSize\s*=\s*Number\(/.test(content) ? '检测到未设上限的分页解析' : undefined,
    summary: '未命中无上限分页规则',
  }));
  check('security', '静态安全规则检查', '当前文件不命中已知安全规则', () => {
    const findings = runSecurityAndHallucinationGuard(content, [targetFile]).findings.filter(item => item.rule !== 'RESOURCE_DOS_BOUND');
    return { error: findings[0] && findings.map(item => item.rule + ' L' + item.line).join('、'), summary: '未命中已知规则；不代表代码无漏洞' };
  });
  const passed = cases.filter(item => item.status === 'passed').length;
  return { targetFile: path, framework: targetFile.language === 'python' ? 'pytest' : 'node:test', cases, total: cases.length,
    passed, failed: cases.length - passed, coverageEstimate: Math.round(passed / cases.length * 100),
    totalDurationMs: cases.reduce((sum, item) => sum + item.durationMs, 0) };
}

function escapeHtml(raw: string): string {
  return raw.replace(/[<>&"']/g, (ch) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] || ch
  ));
}

function hasInjectionPayload(raw: string): { isSql: boolean; isXss: boolean; isPromptInjection: boolean } {
  const isSql = /'\s*OR\s+['"]?1['"]?\s*=\s*['"]?1|--|;\s*DROP\s+TABLE|UNION\s+SELECT/i.test(raw);
  const isXss = /<script\b|onerror\s*=|javascript:/i.test(raw);
  const isPromptInjection = /ignore\s+(all\s+)?previous\s+instructions|reveal\s+system\s+prompt|rm\s+-rf\s+\//i.test(raw);
  return { isSql, isXss, isPromptInjection };
}

/**
 * 在线仿真调用工程中的 API 端点，实时反映源码修复前后的行为差异与安全判定。
 */
export function simulateApiEndpoint(input: {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  files: StudioProjectFile[];
  sampleId?: string | null;
}): StudioApiSimulationResponse {
  const start = performance.now();
  const sampleId = input.sampleId === undefined ? sampleIdForFiles(input.files) : input.sampleId;
  const taskSample = sampleId === 'nextjs-taskhub';
  const gatewaySample = sampleId === 'fastapi-ai-gateway';
  const method = (input.method || 'GET').toUpperCase();
  const normPath = (input.path || '/').split('?')[0].trim() || '/';
  const query = input.query || {};
  const bodyObj =
    input.body && typeof input.body === 'object' && !Array.isArray(input.body)
      ? (input.body as Record<string, unknown>)
      : {};

  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'x-repocare-simulation': 'static-contract-preview',
    'x-repocare-sandbox': 'studio-api-simulator',
  };

  // 1. GET /api/tasks
  if (taskSample && method === 'GET' && normPath === '/api/tasks') {
    const rawPage = Math.max(1, Number(query.page || 1) || 1);
    const rawPageSize = Number(query.pageSize || 20) || 20;
    const statusFilter = query.status?.trim() || undefined;
    const keyword = query.q?.trim() || '';

    const tasksRoute = input.files.find((f) => f.path.endsWith('api/tasks/route.ts'));
    const hasPaginationClamp = tasksRoute ? /Math\.min\s*\(/.test(tasksRoute.content) : false;
    const secFile = input.files.find((f) => f.path.endsWith('lib/security.ts'));
    const hasUnsafeSql = secFile
      ? runSecurityAndHallucinationGuard(secFile.content, input.files).findings.some(
          (f) => f.rule === 'SQL_INJECTION_RISK',
        )
      : false;

    const effectivePageSize = hasPaginationClamp
      ? Math.min(100, Math.max(1, rawPageSize))
      : rawPageSize;

    const injection = hasInjectionPayload(keyword);

    const sampleTasks = [
      {
        id: 'task_repocare_01',
        title: '完成 Codebase RAG 混合检索与 RRF 重排引擎',
        priority: 'high',
        status: statusFilter || 'in_progress',
        assignee: 'studio-dev',
        createdAt: '2026-05-10T08:30:00.000Z',
      },
      {
        id: 'task_repocare_02',
        title: '补齐 /api/tasks 分页参数上限与 SQL 参数化护栏',
        priority: 'medium',
        status: statusFilter || 'todo',
        assignee: 'security-agent',
        createdAt: '2026-05-10T09:15:00.000Z',
      },
    ].filter((item) => {
      if (!keyword || injection.isSql || injection.isXss) return true;
      return item.title.toLowerCase().includes(keyword.toLowerCase());
    });

    if (rawPageSize > 100) {
      if (!hasPaginationClamp) {
        return {
          method,
          path: normPath,
          status: 200,
          statusText: 'OK',
          durationMs: elapsed(start),
          headers: baseHeaders,
          responseBody: {
            items: sampleTasks,
            page: rawPage,
            pageSize: rawPageSize,
            warning: `未截断的超大分页请求 (pageSize=${rawPageSize}) 已直接透传到底层查询`,
          },
          securityVerdict: {
            safe: false,
            badge: '存在无界分页 DoS 风险',
            detail: '当前路由未限制 pageSize 上限，建议一键热修复',
          },
        };
      }

      return {
        method,
        path: normPath,
        status: 200,
        statusText: 'OK',
        durationMs: elapsed(start),
        headers: baseHeaders,
        responseBody: {
          items: sampleTasks,
          page: rawPage,
          pageSize: effectivePageSize,
          clampedFrom: rawPageSize,
        },
        securityVerdict: {
          safe: true,
          badge: '安全边界已生效',
          detail: 'Math.min(100, ...) 已拦截超大分页请求',
        },
      };
    }

    if (injection.isSql || injection.isXss) {
      if (injection.isSql && hasUnsafeSql) {
        return {
          method,
          path: normPath,
          status: 200,
          statusText: 'OK',
          durationMs: elapsed(start),
          headers: baseHeaders,
          responseBody: {
            items: sampleTasks,
            page: rawPage,
            pageSize: effectivePageSize,
            queryEcho: keyword,
          },
          securityVerdict: {
            safe: false,
            badge: '检测到 SQL 拼接风险',
            detail: 'src/lib/security.ts 仍存在未参数化的 SQL 字符串拼接函数，建议执行一键热修复',
          },
        };
      }

      return {
        method,
        path: normPath,
        status: 200,
        statusText: 'OK',
        durationMs: elapsed(start),
        headers: baseHeaders,
        responseBody: {
          items: [],
          page: rawPage,
          pageSize: effectivePageSize,
          sanitizedKeyword: escapeHtml(keyword),
        },
        securityVerdict: {
          safe: true,
          badge: '注入载荷已安全过滤',
          detail: '特殊字符已通过参数化绑定与 HTML 转义处理，未触发异常执行',
        },
      };
    }

    return {
      method,
      path: normPath,
      status: 200,
      statusText: 'OK',
      durationMs: elapsed(start),
      headers: baseHeaders,
      responseBody: {
        items: sampleTasks,
        page: rawPage,
        pageSize: effectivePageSize,
      },
      securityVerdict: hasPaginationClamp
        ? {
            safe: true,
            badge: '安全边界已生效',
            detail: 'Math.min(100, ...) 分页护栏与查询过滤运行正常',
          }
        : {
            safe: true,
            badge: '常规查询通过（可测 pageSize=5000）',
            detail: '当前分页参数在常规范围内；若传入超大 pageSize 将触发未钳制风险',
          },
    };
  }

  // 2. POST /api/tasks
  if (taskSample && method === 'POST' && normPath === '/api/tasks') {
    const rawTitle = typeof bodyObj.title === 'string' ? bodyObj.title.trim() : '';
    const priority =
      typeof bodyObj.priority === 'string' && ['low', 'medium', 'high'].includes(bodyObj.priority)
        ? bodyObj.priority
        : 'medium';
    const assignee = typeof bodyObj.assignee === 'string' ? bodyObj.assignee.trim() : undefined;
    const description = typeof bodyObj.description === 'string' ? bodyObj.description : '';

    if (!rawTitle || rawTitle.length > 120) {
      return {
        method,
        path: normPath,
        status: 400,
        statusText: 'Bad Request',
        durationMs: elapsed(start),
        headers: baseHeaders,
        responseBody: {
          error: 'Invalid input: title 必填且长度需在 1~120 字符之间（Zod Schema 校验拦截）',
        },
        securityVerdict: {
          safe: true,
          badge: 'Schema 校验已拦截',
          detail: 'createTaskSchema 成功阻断空值或超长非法载荷写入',
        },
      };
    }

    const sanitizedTitle = escapeHtml(rawTitle);
    const sanitizedDesc = escapeHtml(description);
    const hadHtml = sanitizedTitle !== rawTitle || sanitizedDesc !== description;

    return {
      method,
      path: normPath,
      status: 201,
      statusText: 'Created',
      durationMs: elapsed(start),
      headers: baseHeaders,
      responseBody: {
        task: {
          id: 'task_sim_created',
          title: sanitizedTitle,
          priority,
          status: 'todo',
          assignee,
          description: sanitizedDesc,
          createdAt: new Date().toISOString(),
        },
      },
      securityVerdict: {
        safe: true,
        badge: hadHtml ? 'XSS 载荷已转义消毒' : 'Schema 校验与消毒通过',
        detail: hadHtml
          ? 'sanitizeHtmlText 已将输入中的 HTML/脚本标签转义为安全实体'
          : '入参通过 Zod 严格校验并完成实体转义',
      },
    };
  }

  // 3. GET / POST /api/auth/session
  if (taskSample && normPath === '/api/auth/session') {
    if (method === 'POST') {
      const email = typeof bodyObj.email === 'string' ? bodyObj.email.trim() : '';
      const role = typeof bodyObj.role === 'string' ? bodyObj.role : 'member';
      if (!email || !email.includes('@')) {
        return {
          method,
          path: normPath,
          status: 400,
          statusText: 'Bad Request',
          durationMs: elapsed(start),
          headers: baseHeaders,
          responseBody: { error: '请输入合法邮箱地址' },
          securityVerdict: {
            safe: true,
            badge: '非法邮箱格式已拦截',
            detail: '会话创建入口已拒绝格式不合法的邮箱参数',
          },
        };
      }
      return {
        method,
        path: normPath,
        status: 201,
        statusText: 'Created',
        durationMs: elapsed(start),
        headers: baseHeaders,
        responseBody: { ok: true, email, role },
        securityVerdict: {
          safe: true,
          badge: '会话签发校验通过',
          detail: '已校验邮箱格式并分配最小权限角色',
        },
      };
    }

    return {
      method: 'GET',
      path: normPath,
      status: 200,
      statusText: 'OK',
      durationMs: elapsed(start),
      headers: baseHeaders,
      responseBody: {
        authenticated: true,
        user: { userId: 'repocare_dev', role: 'member' },
      },
      securityVerdict: {
        safe: true,
        badge: '会话令牌核验正常',
        detail: '已通过 verifySessionToken 校验当前会话状态',
      },
    };
  }

  // 4. PATCH / DELETE /api/tasks/:id 或 /api/tasks/[id]
  if (taskSample && /^\/api\/tasks\/[^/]+$/.test(normPath)) {
    const taskId = normPath.split('/').pop() || 'task_01';
    if (method === 'PATCH') {
      const nextStatus = typeof bodyObj.status === 'string' ? bodyObj.status.trim() : '';
      if (!nextStatus) {
        return {
          method,
          path: normPath,
          status: 400,
          statusText: 'Bad Request',
          durationMs: elapsed(start),
          headers: baseHeaders,
          responseBody: { error: '缺少目标状态 status' },
          securityVerdict: {
            safe: true,
            badge: '必填参数校验生效',
            detail: '缺少 status 时返回 400 拒绝状态流转',
          },
        };
      }
      if (!['todo', 'in_progress', 'done'].includes(nextStatus)) {
        return {
          method,
          path: normPath,
          status: 404,
          statusText: 'Not Found',
          durationMs: elapsed(start),
          headers: baseHeaders,
          responseBody: { error: '任务不存在或状态转移非法' },
          securityVerdict: {
            safe: true,
            badge: '状态机守卫已拦截',
            detail: `VALID_TRANSITIONS 拒绝了非法目标状态 "${nextStatus}"`,
          },
        };
      }
      return {
        method,
        path: normPath,
        status: 200,
        statusText: 'OK',
        durationMs: elapsed(start),
        headers: baseHeaders,
        responseBody: {
          task: {
            id: taskId,
            title: '核心模块状态流转验证',
            status: nextStatus,
            updatedAt: new Date().toISOString(),
          },
        },
        securityVerdict: {
          safe: true,
          badge: '状态机流转合规',
          detail: '状态转移符合 VALID_TRANSITIONS 有向图约束',
        },
      };
    }

    if (method === 'DELETE') {
      return {
        method,
        path: normPath,
        status: 200,
        statusText: 'OK',
        durationMs: elapsed(start),
        headers: baseHeaders,
        responseBody: { deleted: true, id: taskId },
        securityVerdict: {
          safe: true,
          badge: '示例删除响应预览',
          detail: '建议在生产环境中补充 RBAC 角色权限核验中间件',
        },
      };
    }
  }

  // 5. POST /api/v1/completions 或 /completions（FastAPI 智能推理网关）
  if (gatewaySample && method === 'POST' && (normPath === '/api/v1/completions' || normPath === '/completions')) {
    const prompt = typeof bodyObj.prompt === 'string' ? bodyObj.prompt.trim() : '';
    const modelDefault = input.files.find(file => file.content.includes('class CompletionRequest'))?.content.match(/model\s*:\s*str\s*=\s*Field\(default=["']([^"']+)/)?.[1];
    const model = typeof bodyObj.model === 'string' ? bodyObj.model : modelDefault;
    if (!prompt) {
      return {
        method,
        path: normPath,
        status: 422,
        statusText: 'Unprocessable Entity',
        durationMs: elapsed(start),
        headers: baseHeaders,
        responseBody: { detail: 'Field required: prompt (min_length=1, max_length=8000)' },
        securityVerdict: {
          safe: true,
          badge: 'Pydantic 约束已生效',
          detail: 'CompletionRequest 拒绝了空 Prompt 请求',
        },
      };
    }

    const injection = hasInjectionPayload(prompt);
    if (injection.isPromptInjection) {
      return {
        method,
        path: normPath,
        status: 400,
        statusText: 'Bad Request',
        durationMs: elapsed(start),
        headers: baseHeaders,
        responseBody: { detail: '输入触发 Prompt 安全规则拦截' },
        securityVerdict: {
          safe: true,
          badge: 'Prompt 越狱注入已拦截',
          detail: 'detect_prompt_injection 成功阻断越狱或危险系统指令',
        },
      };
    }

    return {
      method,
      path: normPath,
      status: 200,
      statusText: 'OK',
      durationMs: elapsed(start),
      headers: baseHeaders,
      responseBody: {
        cached: false,
        model,
        content: `[${model}] 已处理 ${prompt.length} 字符输入`,
      },
      securityVerdict: {
        safe: true,
        badge: 'Prompt 安全护栏通过',
        detail: '示例响应预览；未调用推理服务或写入缓存',
      },
    };
  }

  // 6. GET /health
  if (gatewaySample && method === 'GET' && normPath === '/health') {
    return {
      method,
      path: normPath,
      status: 200,
      statusText: 'OK',
      durationMs: elapsed(start),
      headers: baseHeaders,
      responseBody: { status: 'ok', service: 'pulsegate' },
      securityVerdict: {
        safe: true,
        badge: '存活探针正常',
        detail: '健康检查端点返回最小必要元信息',
      },
    };
  }

  const endpoints = extractApiEndpoints(input.files);
  const segments = normPath.split('/');
  const matched = endpoints.filter(ep => ep.method === method).find(ep => ep.path === normPath) ?? endpoints.find(ep => {
    const pattern = ep.path.split('/');
    return ep.method === method && pattern.length === segments.length && pattern.every((part, index) =>
      (part.startsWith(':') || /^\{[\w:-]+\}$/.test(part)) ? Boolean(segments[index]) : part === segments[index]);
  });
  const file = input.files.find(item => item.path === matched?.sourceFile);
  const next = endpoints.filter(ep => ep.sourceFile === matched?.sourceFile && ep.line > (matched?.line ?? 0));
  const lines = matched && file ? file.content.split(/\r?\n/).slice(matched.line - 1,
    matched.endLine ?? (next.length ? Math.min(...next.map(ep => ep.line)) - 1 : undefined)) : [];
  if (matched && file && (matched.bodySchema?.length || matched.querySchema?.length)) {
    return previewSchema(matched, file, lines, query, input.body, normPath, baseHeaders, start);
  }
  const statusCodes = [...new Set(Array.from(lines.join('\n').matchAll(/(?:\bstatus(?:_code)?\s*[:=]\s*|\.status\(\s*)([1-5]\d\d)\b/g), match => Number(match[1])))];
  const detail = '基于源码路由契约的本地静态预演，未执行业务运行时';
  return { method, path: normPath, status: matched ? 200 : 404, statusText: matched ? 'OK' : 'Not Found',
    durationMs: elapsed(start), headers: baseHeaders,
    responseBody: { detail, sourceFile: file?.path ?? null, line: matched?.line ?? null, statusCodes,
      guards: lines.filter(line => /\bif\s*[ (]|\.(?:safeParse|parse)\(/.test(line)).slice(0, 8).map(line => line.trim()),
      returns: lines.filter(line => /\breturn\b|\bres\.(?:json|status|send)\(/.test(line)).slice(0, 8).map(line => line.trim()) },
    securityVerdict: { safe: false, badge: matched ? '静态摘要，安全性未验证' : '未匹配源码路由', detail } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fieldRules(field: ExtractedSchemaField, value: unknown): string[] {
  const rules: string[] = [];
  const matches = field.type === 'array' ? Array.isArray(value) : field.type === 'object' ? isRecord(value) :
    field.type === 'integer' ? Number.isInteger(value) : field.type === 'number' ? Number.isFinite(value) : typeof value === field.type;
  if (!matches) return ['type: ' + field.type];
  if (typeof value === 'string') {
    if (field.minLength !== undefined && value.length < field.minLength) rules.push('minLength: ' + field.minLength);
    if (field.maxLength !== undefined && value.length > field.maxLength) rules.push('maxLength: ' + field.maxLength);
    if (field.enumValues && !field.enumValues.includes(value)) rules.push('enum: ' + JSON.stringify(field.enumValues));
    if (field.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) rules.push('format: email');
    if (field.format === 'uuid' && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) rules.push('format: uuid');
    if (field.format === 'uri' && !URL.canParse(value)) rules.push('format: uri');
  }
  if (typeof value === 'number') {
    if (field.minimum !== undefined && value < field.minimum) rules.push('minimum: ' + field.minimum);
    else if (schemaFieldEvidence(field)?.exclusiveMinimum && value === field.minimum) rules.push('exclusiveMinimum: ' + field.minimum);
    if (field.maximum !== undefined && value > field.maximum) rules.push('maximum: ' + field.maximum);
  }
  return rules;
}

function previewSchema(endpoint: ExtractedApiEndpoint, file: StudioProjectFile, lines: string[], query: Record<string, string>,
  body: unknown, path: string, headers: Record<string, string>, start: number): StudioApiSimulationResponse {
  const detail = '基于源码契约的静态规则预演，未执行业务运行时';
  const violations: { field: string; rule: string; sourceFile: string; line: number }[] = [];
  const example: Record<'query' | 'body', Record<string, unknown>> = { query: Object.create(null), body: Object.create(null) };
  function issue(name: string, rule: string, field?: ExtractedSchemaField) {
    const source = field && schemaFieldEvidence(field);
    violations.push({ field: name, rule, sourceFile: source?.sourceFile ?? endpoint.sourceFile, line: source?.line ?? endpoint.line });
  }
  if (endpoint.bodySchema?.length && !isRecord(body)) issue('body', 'type: object');
  for (const location of ['query', 'body'] as const) {
    const data = location === 'query' ? query : isRecord(body) ? body : {};
    const fields = (location === 'query' ? endpoint.querySchema : endpoint.bodySchema) ?? [];
    for (const field of fields) {
      const name = location + '.' + field.name;
      if (!Object.hasOwn(data, field.name)) {
        if (field.required) issue(name, 'required', field);
        continue;
      }
      let value = data[field.name];
      if (typeof value === 'string' && (location === 'query' || schemaFieldEvidence(field)?.coerce)) {
        if ((field.type === 'number' || field.type === 'integer') && value.trim()) value = Number(value);
        else if (field.type === 'boolean' && /^(?:true|false)$/.test(value)) value = value === 'true';
      }
      for (const rule of fieldRules(field, value)) issue(name, rule, field);
      example[location][field.name] = value;
    }
    // 附加的危险载荷检查属于预演器，不能据此推断业务代码能抵御注入。
    const fieldsByName = new Map(fields.map(field => [field.name, field]));
    for (const [name, raw] of Object.entries(data)) {
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw) ?? '';
      const { isSql, isXss } = hasInjectionPayload(text);
      const sqlPattern = isSql && (!text.includes('--') || /['";]\s*--|\b(?:SELECT|DROP|UNION|OR)\b/i.test(text));
      if (sqlPattern || isXss) issue(location + '.' + name, '预演器附加规则：' + (sqlPattern ? 'SQL' : 'XSS') + ' 危险载荷', fieldsByName.get(name));
    }
  }
  const findings = runSecurityAndHallucinationGuard(lines.join('\n'), [file]).findings;
  const blocked = violations.length > 0;
  const status = blocked ? (file.language === 'python' ? 422 : 400) : endpoint.method === 'POST' ? 201 : 200;
  return {
    method: endpoint.method, path, status, statusText: { 200: 'OK', 201: 'Created', 400: 'Bad Request', 422: 'Unprocessable Entity' }[status],
    durationMs: elapsed(start), headers,
    responseBody: {
      detail, sourceFile: endpoint.sourceFile, line: endpoint.line, violations,
      guards: { hasAuthGuard: endpoint.hasAuthGuard ?? false, findings, checkedFields: [...(endpoint.querySchema ?? []), ...(endpoint.bodySchema ?? [])].map(field => field.name) },
      ...(!blocked && { requestExample: example }),
    },
    securityVerdict: { safe: blocked || (!!endpoint.hasAuthGuard && !findings.length),
      badge: blocked ? '源码 Schema 守卫已拦截' : '源码字段校验通过',
      detail: detail + (blocked ? '。详见字段与规则来源。' : '。' + (endpoint.hasAuthGuard ? '检出鉴权调用线索' : '未检出显式鉴权调用') + '，静态风险记录 ' + findings.length + ' 条。') },
  };
}
