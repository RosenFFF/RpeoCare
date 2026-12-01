import type { CliCommandContext, CliCommandModule } from '../contracts/cli-bridge';
import { createDefaultCliContext, parseCliArgs } from './context';
import { agentCommands, askCommand, chatCommand } from './commands/agent';
import { verifyCommand } from './commands/verify';
import { auditCommand } from './commands/audit';
import { scanCommand } from './commands/scan';
import { localCockpitCommand } from './commands/local-cockpit';
import { runPairCommand } from './commands/run-pair';
import { bridgeCommands } from './commands/bridge';
import { toolingCommands } from './commands/tooling';

export const CLI_VERSION = '0.4.0';

const commandGroups: { title: string; commands: CliCommandModule[] }[] = [
  { title: '一、交互式终端智能体与桌面协同（对标 Claude CLI）', commands: [...agentCommands] },
  { title: '二、本地证据复核与治理扫描（离线零依赖）', commands: [verifyCommand, auditCommand, scanCommand, localCockpitCommand] },
  { title: '三、本地双版同测试隔离验证', commands: [runPairCommand] },
  { title: '四、Web / Desktop 工作台双向联动（同机免密 / Bearer Token）', commands: [...bridgeCommands] },
  { title: '五、CI/CD 脚手架与环境诊断', commands: [...toolingCommands] },
];

const commandsByName = new Map(commandGroups.flatMap(({ commands }) =>
  commands.map(command => [command.name, command] as const),
));

export function buildGlobalHelp(): string {
  const seenNames = new Set<string>();
  const sections = commandGroups.map(({ title, commands }) => {
    const uniqueCommands = commands.filter(cmd => {
      if (seenNames.has(cmd.name)) return false;
      seenNames.add(cmd.name);
      return true;
    });
    return [
      title,
      ...uniqueCommands.map(({ name, summary, usage }) => `  ${usage[0] ?? `repocare ${name}`}\n    ${summary}`),
    ].join('\n');
  });

  return `RepoCare CLI ${CLI_VERSION}
用法：repocare                      在交互式终端中直接启动多轮 Agent REPL（自动配对 RepoCare Desktop）
      repocare -p "<问题>" [选项]   单次无头工具检索与源码问答（管道 / 脚本友好）
      repocare <command> [参数]     执行指定确定性治理或联动子命令
      repocare help <command> 或 repocare <command> --help 查看单命令用法
      -h, --help 显示帮助；-v, --version 显示版本

${sections.join('\n\n')}

输出格式：--format table|json|markdown|sarif|github（适用于报告命令）
  table     终端表格（默认）
  json      机器可读的结构化结果，也可使用 --json
  markdown  适合 PR 评论或 CI 作业摘要
  sarif     供代码扫描平台导入的报告
  github    GitHub Actions 日志标注

典型工作流：
  终端交互式调查仓库，并一键在 RepoCare Desktop 打开 3D 架构台：
    repocare
    repocare -p "分析当前仓库的核心 API 路由与安全边界"
    repocare open studio
  排查仓库治理问题，再导出静态扫描报告：
    repocare audit .
    repocare scan src --format sarif
  审阅清单和测试后执行双版对照，再严格复核回执（verify 不重新运行测试）：
    repocare run-pair --manifest pair.json --out receipt.json
    repocare verify receipt.json --strict-pass
  与 RepoCare Desktop 同机免密共享会话（或远程 login 后）同步体检与草稿：
    repocare whoami
    repocare sync audit . --plan
    repocare drafts list
  三端同核双域工作流（CLI / Web / Desktop）
    同步当前仓库，在 Web 或 Desktop 将远端 Issue 拉入本地开发后，查看并接手任务：
      repocare sync local .
      repocare bridge status
      repocare bridge checkout
    打开本地工作树审阅修改，将变更送入远端草稿箱：
      repocare open local
      repocare bridge push
  检查本地环境与 Desktop 桥接状态，再生成 CI 工作流：
    repocare doctor
    repocare init --ci github`;
}

function buildCommandHelp(command: CliCommandModule): string {
  return [
    `repocare ${command.name}`, command.summary, '', '用法：',
    ...command.usage.map(line => `  ${line}`),
  ].join('\n');
}

export async function runCli(argv: string[], ctx: CliCommandContext = createDefaultCliContext()): Promise<number> {
  try {
    const parsed = parseCliArgs(argv);
    if (parsed.flags.version) {
      ctx.stdout(`repocare/${CLI_VERSION}`);
      return 0;
    }

    const helpCommand = parsed.command === 'help';
    if (!helpCommand && !parsed.command && typeof parsed.flags.prompt === 'string') {
      if (parsed.flags.help) {
        ctx.stdout(buildCommandHelp(askCommand));
        return 0;
      }
      return await askCommand.run({ ...parsed, command: 'ask' }, ctx);
    }

    const name = helpCommand ? parsed.subcommand || parsed.positionals[0] : parsed.command;
    if (!name) {
      if (parsed.flags.help) {
        ctx.stdout(buildGlobalHelp());
        return 0;
      }
      if (parsed.flags['tui-snapshot'] === true) {
        return await chatCommand.run({ ...parsed, command: 'chat' }, ctx);
      }
      const interactiveTty = Boolean(
        process.stdin.isTTY && process.stdout.isTTY && ctx.stdout === console.log && !ctx.env.REPOCARE_NON_INTERACTIVE,
      );
      if (interactiveTty) {
        return await chatCommand.run({ ...parsed, command: 'chat' }, ctx);
      }
      ctx.stdout(buildGlobalHelp());
      return 0;
    }

    const targetCommand = commandsByName.get(name);
    if (!targetCommand) throw new Error('未知命令：' + name + '，请运行 repocare --help 查看可用命令。');
    if (helpCommand || parsed.flags.help) {
      ctx.stdout(buildCommandHelp(targetCommand));
      return 0;
    }
    return await targetCommand.run(parsed, ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法读取输入';
    const json = argv.some((arg, index) => arg === '--json' || arg === '--format=json'
      || (arg === '--format' && argv[index + 1] === 'json'));
    if (json) {
      ctx.stdout(JSON.stringify({ ok: false, error: message }));
    } else {
      ctx.stderr('执行失败：' + message);
    }
    return 1;
  }
}
