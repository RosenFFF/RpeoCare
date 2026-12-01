import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';
import type { StreamFn } from '@mariozechner/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@mariozechner/pi-ai';
import { clearCliModelConfig, resolveEffectiveCliConnection, saveCliModelConfig } from '../../src/cli/tui/model-hub';
import { launchRepoCareModule, parseModuleTarget, resolveModuleRoute } from '../../src/cli/tui/module-launcher';
import { runRepoCarePiCliAgent } from '../../src/cli/tui/pi-cli-agent';
import { buildRepoCarePiSystemPrompt, isConversationalOrIdeationPrompt } from '../../src/cli/tui/pi-cli-prompt';

const blockedFetch = mock.method(globalThis, 'fetch', () => assert.fail('离线测试中出现了网络请求'));
after(() => {
  blockedFetch.mock.restore();
  // 即使被测代码捕获了请求异常，也要暴露意外的联网尝试。
  assert.equal(blockedFetch.mock.callCount(), 0);
});

function temporaryWorkspace(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'repocare-pi-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // 配置文件和数据库均在工作区之外，保证探查工具看到的是空目录。
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    REPOCARE_CLI_MODEL_PATH: join(root, 'model.json'),
    REPOCARE_CONFIG_PATH: join(root, 'cli.json'),
    REPOCARE_DESKTOP_BRIDGE_PATH: join(root, 'desktop.json'),
    REPOCARE_DB_PATH: join(root, 'test.sqlite'),
  };
  return { cwd: mkdtempSync(join(root, 'workspace-')), env };
}

test('系统提示词保留验证和交付护栏，并能识别灵感共创与日常问候', () => {
  const prompt = buildRepoCarePiSystemPrompt({
    cwd: 'demo', posture: 'brainstorm', taskMode: 'chat', effort: 'medium', pairedSource: 'offline',
    git: {
      isGitRepo: false, repoName: 'demo', rootDir: 'demo', branch: 'none', shortSha: '',
      stagedCount: 0, modifiedCount: 0, untrackedCount: 0,
    },
    memory: { sources: [], combinedExcerpt: '' },
  });
  assert.match(prompt, /RepoCare Pi-Agent/);
  assert.match(prompt, /双版同测试对照验证/);
  assert.match(prompt, /受控草稿交付/);
  assert.match(prompt, /禁止伪造验证状态[^\n]*Verified/);
  assert.match(prompt, /brainstorm[^\n]*差异化方案/);
  assert.equal(isConversationalOrIdeationPrompt('帮我为这个开源项目找几个创新功能灵感'), true);
  assert.equal(isConversationalOrIdeationPrompt('你好'), true);
  assert.equal(isConversationalOrIdeationPrompt('运行治理体检'), false);
});

test('普通空目录支持日常问候，探查工作区后能给出多项结构化灵感方案', async t => {
  const { cwd, env } = temporaryWorkspace(t);
  const options = { cwd, env, localOnly: true, dryRunModules: true };
  assert.deepEqual(readdirSync(cwd), []);
  const result = await runRepoCarePiCliAgent({
    ...options, posture: 'brainstorm', prompt: '帮我们的项目找几个结合终端与桌面端的创新灵感',
  });
  assert.ok(result.steps.some(step => step.toolName === 'inspect_workspace' && step.status === 'completed'));
  // 逐项核对每个方向都有痛点和实现机制，防止仅返回标题或重复题目。
  const ideas = result.output.split(/^- \*\*灵感[一二三四五六七八九十\d]+[：:]/m).slice(1);
  assert.ok(ideas.length >= 2, result.output);
  for (const idea of ideas) {
    assert.match(idea, /痛点切入\*\*[：:]\s*\S/);
    assert.match(idea, /机制设计\*\*[：:]\s*\S/);
  }
  const greeting = await runRepoCarePiCliAgent({ ...options, prompt: '你好' });
  assert.match(greeting.output, /你好[^\n]*RepoCare Pi-Agent/);
});

test('真实智能体在第二轮收到体检及模块预演回执后输出总结', async t => {
  const { cwd, env } = temporaryWorkspace(t);
  const { createAssistantMessageEventStream } = await import('@mariozechner/pi-ai');
  const summary = '已完成治理体检并为您唤醒 3D 架构台。';
  const calls: ToolCall[] = [
    { type: 'toolCall', id: 'audit-1', name: 'run_repocare_audit', arguments: {} },
    { type: 'toolCall', id: 'studio-1', name: 'invoke_repocare_module', arguments: { target: 'studio' } },
  ];
  let rounds = 0;
  const customStreamFn: StreamFn = (model, context) => {
    rounds++;
    assert.ok(rounds <= 2, '模型只能执行两轮');
    const receipts = context.messages.filter(message => message.role === 'toolResult');
    if (rounds === 1) {
      assert.equal(receipts.length, 0);
    } else {
      // 工具可以并行结束，以调用 ID 核对回执，不依赖完成顺序。
      assert.equal(receipts.length, calls.length);
      for (const call of calls) {
        const receipt = receipts.find(message => message.toolCallId === call.id);
        assert.ok(receipt, call.name);
        assert.equal(receipt.toolName, call.name);
        assert.equal(receipt.isError, false);
        const text = receipt.content.find(part => part.type === 'text')?.text;
        assert.ok(text, call.name);
        const evidence = JSON.parse(text).untrustedWorkspaceEvidence;
        if (call.name === 'run_repocare_audit') {
          assert.equal(evidence.pass + evidence.needs_attention + evidence.unknown, 8);
        } else {
          assert.equal(evidence.dryRun, true);
          assert.equal(evidence.routePath, '/studio');
        }
      }
    }
    const stopReason = rounds === 1 ? 'toolUse' : 'stop';
    const message: AssistantMessage = {
      role: 'assistant', model: model.id, api: model.api, provider: model.provider, stopReason,
      content: rounds === 1 ? calls : [{ type: 'text', text: summary }],
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: rounds,
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: { ...message, content: [] } });
    stream.push({ type: 'done', reason: stopReason, message });
    stream.end(message);
    return stream;
  };
  const result = await runRepoCarePiCliAgent({
    cwd, env, prompt: '请执行治理体检并打开架构台', customStreamFn, dryRunModules: true,
  });
  assert.equal(rounds, 2);
  assert.equal(result.engineMode, 'llm');
  assert.equal(result.toolCalls, 2);
  for (const call of calls) {
    assert.ok(result.steps.some(step => step.toolName === call.name && step.status === 'completed'), call.name);
  }
  assert.equal(result.output, summary);
});

test('模型配置保存时脱敏，优先于环境变量，清除后恢复未配置状态', t => {
  const { cwd, env } = temporaryWorkspace(t);
  const envWithModel = {
    ...env, REPOCARE_AI_PROVIDER: 'openai', REPOCARE_AI_MODEL: 'env-model', REPOCARE_AI_API_KEY: 'test-only',
  };
  const apiKey = 'sk-1234567890abcdef';
  const saved = saveCliModelConfig({ provider: 'deepseek', modelId: 'deepseek-chat', apiKey }, env);
  assert.equal(saved.path, env.REPOCARE_CLI_MODEL_PATH);
  assert.ok(saved.maskedKey.trim());
  assert.ok(!saved.maskedKey.includes(apiKey));
  const effective = resolveEffectiveCliConnection({ cwd, env: envWithModel });
  assert.equal(effective.source, 'cli-config');
  assert.equal(effective.connection?.modelId, 'deepseek-chat');
  assert.equal(effective.connection?.baseUrl, 'https://api.deepseek.com');
  assert.equal(clearCliModelConfig(env), true);
  assert.equal(resolveEffectiveCliConnection({ cwd, env: envWithModel }).source, 'env');
  assert.equal(resolveEffectiveCliConnection({ cwd, env }).source, 'none');
});

test('中英文别名指向对应模块，架构台预演返回 /studio 路由', async t => {
  const { env } = temporaryWorkspace(t);
  for (const [alias, target] of [
    ['架构台', 'studio'], ['维护地图', 'map'], ['证据', 'evidence'], ['desktop', 'desktop'],
  ]) {
    assert.equal(parseModuleTarget(alias), target);
  }
  assert.equal(resolveModuleRoute('studio'), '/studio');
  const result = await launchRepoCareModule('studio', { dryRun: true, env });
  assert.equal(result.dryRun, true);
  assert.equal(result.routePath, '/studio');
});
