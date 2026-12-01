# CLI 生态与终端联动

Web、RepoCare Desktop 和 CLI/TUI 共用工作台的仓库、桥接任务和草稿。**本地开发分区**处理 Git 工作树和提交前安检，入口是 `/local`。**远端协同分区**连接 GitHub 或 Gitee，处理 Issue、PR 和待审草稿。三端连到同一服务和工作区后，可以在网页接下 Issue，在终端审阅改动，再回到草稿箱核对证据。

在 RepoCare 源码根目录执行 `npm ci` 和 `npm link`，然后切到要检查的仓库。运行 `repocare` 进入全屏 TUI，输入 `/` 查看命令，或直接运行下文的 CLI 子命令。TUI 可读取项目的 `AGENTS.md`，用 `@文件名` 搜索并引用源码，用 `!cmd` 执行终端命令。`Shift+Tab` 切换工程姿态，`/compact` 压缩对话，`/tui` 切换渲染模式。

---

## 三端如何连接同一工作区

| RepoCare 服务在哪里 | 从本机终端连接 | 工作树从哪里读取 |
| --- | --- | --- |
| **同机 Desktop** | 在 RepoCare 根目录运行 `npm run desktop`。桌面端启动 Web 和后台 Worker，将 PID、服务地址和会话凭据写入 `~/.repocare/desktop-bridge.json`（创建权限 `0600`）。同一系统用户运行 `repocare whoami`，CLI 确认进程存活后零配置免密直连。 | 运行 `repocare open local` 唤起桌面的 `/local`，点「选择本机 Git 仓库文件夹」。 |
| **同机独立 Web** | 在 RepoCare 根目录运行 `npm run dev`，浏览器打开 `http://127.0.0.1:3000`。CLI 读写这个浏览器工作区时，使用该工作区签发的令牌。 | 通过回环地址打开 `/local`，输入 Git 工作树根目录的绝对路径，点「连接目录」。 |
| **远端或公网 Web** | 在目标站点签发 CLI 令牌，本机 CLI 通过 HTTPS 携带 Bearer Token 访问同一个工作区。 | CLI 在开发者电脑上读取 Git 工作树。`/local` 显示上次同步的分支、HEAD 和时间，实时差异与安检在本机查看。 |

Desktop 常驻系统托盘时，可从托盘或用 `Ctrl+Shift+R`（macOS 用 `⌘+Shift+R`）唤起窗口。托盘菜单的「翻转本地 / 远端工作区」与 CLI 发出的 `repocare://flip` 深链按同一规则切换页面。

### 独立 Web 的令牌与地址

在目标 Web 工作区打开「设置 → CLI 与终端联动」（`/settings?section=cli`），选「双向同步（read + sync）」并点「签发 CLI 令牌」。`read` 用于查看状态与拉取草稿，`sync` 用于写入。页面仅在签发时显示一次明文，服务端保存 SHA-256 摘要和脱敏前缀。签发与吊销由浏览器会话完成。

把下面的示例域名和令牌替换为该工作区的值。同机独立 Web 使用浏览器中实际打开的回环地址。登录成功后，CLI 将地址和令牌保存在 `~/.repocare/cli-config.json`。

```sh
repocare login --web-url https://repocare.example.org --token rc_cli_...
repocare whoami --web-url https://repocare.example.org
```

当 Desktop 与另一个 Web 工作区同时可用时，为当前终端设置 `REPOCARE_WEB_URL` 指向目标站点，或在每条联动命令上指定 `--web-url`。也可用 `REPOCARE_TOKEN` 提供该站点的令牌。显式参数优先于环境变量。两者均未指定连接信息时，CLI 优先使用存活的 Desktop 会话，其次读取已保存的登录配置。同步前用 `repocare whoami` 核对地址、令牌权限和关联项目。

### 从本机向远端 Web 交接改动

在 Web 的「远端协同」连接目标 GitHub 或 Gitee 仓库，在本机终端进入对应的 Git 根目录。要处理某个 Issue，先在网页详情点「拉入本地开发」，再回到终端接单。已有本地改动可以直接同步并转成草稿。

| 命令 | 何时使用 |
| --- | --- |
| `repocare open local` | 打开当前工作台的 `/local`。同机可直接挂载目录，远端可查看已同步快照。用 `repocare open local --dry-run --json` 预览目标地址。 |
| `repocare open remote` | 直接打开远端社区的项目概览（`/overview`）。连接到 Desktop 时在桌面窗口打开，连接到独立 Web 时在浏览器打开。 |
| `repocare open flip` | 连接到 Desktop 时发出 `repocare://flip`，由桌面窗口根据当前页面翻转。例如从 Issue 列表回到本地工作树，从本地工作树转到远端概览。独立 Web 默认打开 `/overview`，用 `repocare open flip --zone local` 可将 Web 回退页指定为 `/local`。 |
| `repocare sync local [dir]` | 在 `dir`（默认当前目录）执行本地体检，上传检查结果、分支、HEAD 和代码快照。快照最多包含 48 个支持格式的文本文件，每个不超过 80 KiB。执行 `repocare sync local .` 后，在远端 Web 的 `/local` 点「刷新同步快照」，核对分支与 HEAD。 |
| `repocare bridge status` | 查看当前工作区的桥接状态，核对挂起的 Issue 和目标仓库。 |
| `repocare bridge checkout` | 预览挂起 Issue 的建议分支和 Git 命令。核对仓库和分支名后，执行 `repocare bridge checkout --apply` 切到该本地分支，分支尚不存在时会创建。 |
| `repocare bridge push [file1 file2 ...]` | 从当前工作树读取新增或修改的 UTF-8 文本，执行逐文件静态安检，再将变更前后内容与评分转入草稿箱。省略路径时自动选择最多 20 个符合条件的文件，并对跳过的重命名/删除/超限文件给出提醒。要限定范围，传入相对当前目录的文件路径，每个文件变更前后均须不超过 120 KiB。 |

例如，只交付已修改的 `README.md` 时，在仓库根目录执行下面的命令。把示例仓库和分支换成真实目标。`--target-repo` 指定 GitHub 或 Gitee 仓库，省略时工作台先取桥接任务的仓库，再取已连接的远端仓库。`--target-branch` 指定远端基准分支，`--prefix` 设置草稿标题前缀。

```sh
repocare bridge push README.md --target-repo https://gitee.com/owner/repo --target-branch main --prefix "更新使用说明"
repocare drafts list
```

`repocare sync local` 和 `repocare bridge <status|checkout|push>` 均可加 `--json` 供脚本读取。推送后按返回的 `draftIds` 在同一工作区核对草稿。图形界面的对应步骤见[双域快速开始](quickstart.md#一键打通跨区证据桥)。

### 全屏 TUI 的双域命令

在目标仓库运行 `repocare` 进入全屏 TUI。会话从本地工坊开始，分区命令的格式为 `/zone [local|remote|flip]`。

- `/zone` 或 `/zone flip` 只翻转本次 TUI 会话的选区，终端会显示所选空间。
- `/zone local` 选中本地工坊并打开工作树（`/local`）。`/zone remote` 选中远端社区并打开项目概览（`/overview`）。有活动的 Desktop 会话时在桌面窗口打开，否则使用浏览器。

输入 `/local` 也可直接打开工作树页面。`/bridge` 默认为 `/bridge status`，显示当前桥接任务。`/bridge checkout` 预览接单分支。`/bridge push` 按默认范围推送本机改动。要指定文件或使用 `--apply`，在终端运行对应的 CLI 子命令。

### 草稿与执行证据

每个桥接文件各生成一份 `local-bridge` 草稿，保留变更前后的内容、本地分支和 HEAD、静态安检结果及远端基准提交。直接挂载的工作树还记录差异的 SHA-256 摘要。草稿标记为 `verified: false`。在「草稿与交付」核实内容与基准提交后，由有写权限的维护者确认发布到 GitHub 或 Gitee。

要验证修复效果，使用 `repocare run-pair` 在基线与候选版本上运行同一组测试，再用 `repocare sync receipt receipt.json` 同步真实回执。服务端会复核回执。如果额外指定 `--create-draft`，目标测试仍失败或出现正常行为回归时，请求返回 HTTP `422`。通过本地回执生成的草稿标记为 `cli-sync`、`verified: false`，等待工作台复核。

---

## 命令速查

### 0. 交互式终端智能体与桌面唤醒

| 命令 | 说明 | 典型示例 |
| :--- | :--- | :--- |
| `chat`（或直接输入 `repocare`） | 启动基于 `pi-agent-core` 定制的全屏 TUI 主控台：支持任意目录下日常对话与项目灵感共创（`/brainstorm`）、`/model set` 直连云端模型，以及通过自然语言或 `/desktop` `/web` `/studio` `/map` `/evidence` `/verify` 一键启动项目各功能模块 | `repocare` |
| `ask`（或 `-p`） | 执行单次智能体工具链检索与源码诊断，适合脚本管道调用 | `repocare -p "排查鉴权与注入风险"` |
| `open` | 通过 `repocare://` 协议唤醒桌面端，或在浏览器打开相应页面 | `repocare open local` |

### 1. 离线证据复核与治理安全扫描（零网络依赖）

| 命令 | 说明 | 典型示例 |
| :--- | :--- | :--- |
| `verify` | 复核单份双版验证回执或 12 案例基准索引，支持严格门禁与多格式导出 | `npm run repocare -- verify --strict-pass` |
| `local` | 查看本机工作树变更、6 项提交前工程门禁状态，或结合仓库约定起草 Conventional Commit 说明 | `npm run repocare -- local status` |
| `audit` | 执行 8 项本地开源治理检查，支持生成 P0/P1/P2 整改路线图与离线模板 | `npm run repocare -- audit . --plan --draft-out ./drafts` |
| `scan` | TypeScript AST 安全与幻觉路径扫描、参数化修复 Diff 预览、API 与 Mermaid 提取 | `npm run repocare -- scan src --diff --format sarif` |

### 2. 本地跨生态双版同测试隔离验证

| 命令 | 说明 | 典型示例 |
| :--- | :--- | :--- |
| `run-pair` | 在临时隔离副本中对基线代码与候选补丁运行同一份回归测试（默认各 3 轮），产出标准回执 | `npm run repocare -- run-pair --manifest pair.json --out receipt.json` |

### 3. Web 工作台双向联动（Bearer Token 桥接）

| 命令 | 说明 | 典型示例 |
| :--- | :--- | :--- |
| `login` | 验证并保存 Web 工作台签发的 `rc_cli_` 令牌至 `~/.repocare/cli-config.json`（0600 权限） | `npm run repocare -- login --token rc_cli_xxx --web-url http://127.0.0.1:3000` |
| `logout` | 清除本地保存的 CLI 访问令牌 | `npm run repocare -- logout` |
| `whoami` | 查看当前生效的 CLI 令牌身份、权限范围与绑定地址 | `npm run repocare -- whoami` |
| `status` | 对比本地 Git 仓库状态与 Web 工作台连接项目、活跃草稿及最近同步事件 | `npm run repocare -- status` |
| `sync` | 同步工作树快照（`local`）、项目绑定信息（`project`）、体检报告（`audit`）或双版回执（`receipt`） | `repocare sync local .` |
| `bridge` | 查看配对状态（`status`）、接手 Issue（`checkout`）、将改动转入草稿箱（`push`） | `repocare bridge status` |
| `drafts` | 列出（`list`）、拉取审阅或安全应用（`pull --apply`）、推送本地文件草稿（`push`） | `npm run repocare -- drafts pull <draftId> --apply` |
| `pull-task` | 拉取 Web 端 AI 维护调查任务的候选补丁 Unified Diff 或应用至本地工作区调试 | `npm run repocare -- pull-task <taskId>` |

### 4. CI/CD 脚手架与环境诊断

| 命令 | 说明 | 典型示例 |
| :--- | :--- | :--- |
| `init` | 生成 GitHub Actions 门禁工作流（含 SARIF 上传）、Git `pre-push` 钩子与本地配置 | `npm run repocare -- init --ci github --hooks pre-push` |
| `doctor` | 诊断 Node 运行时、Git、Python/Node 测试框架、本地配置及可选 `--probe-web` 握手 | `npm run repocare -- doctor --probe-web` |
| `completion` | 输出 `bash`、`zsh` 或 `powershell` 命令行自动补全脚本 | `npm run repocare -- completion powershell` |

---

## 多生态输出格式（`--format`）

核心检查命令（`verify`、`audit`、`scan`、`doctor`）统一支持 `--format <table|json|markdown|sarif|github>`：

- `table`：终端宽字符对齐表格（默认）。
- `json`：机器可读结构化 JSON（兼容 `--json` 快捷开关）。
- `markdown`：适合 PR 评论归档与 `$GITHUB_STEP_SUMMARY`（配合 `--summary-file`）。
- `sarif`：符合 **OASIS SARIF 2.1.0** 标准，可直接接入 GitHub Code Scanning `upload-sarif`。
- `github`：输出 GitHub Actions Workflow Commands（`::error file=...,line=...::...`），在 PR 文件变更行内直接打标。
