<div align="center">
  <img src="public/icon.svg" width="84" height="84" alt="RepoCare Logo" />
  <h1>RepoCare</h1>
  <p><strong>证据驱动的开源维护与双版同测协同平台</strong></p>
  <p>本地提交前合规排雷 · 远端合入前共享测试双版对照 · Web / Desktop / TUI 三端同核</p>

  <p>
    <img src="https://img.shields.io/badge/version-0.4.0-0ea5e9" alt="Version 0.4.0" />
    <img src="https://img.shields.io/badge/node-%3E%3D24.0.0-16a34a" alt="Node >= 24.0.0" />
    <img src="https://img.shields.io/badge/Next.js-16.4-111827" alt="Next.js 16.4" />
    <img src="https://img.shields.io/badge/Desktop-Electron-2563eb" alt="Electron Desktop" />
    <img src="https://img.shields.io/badge/license-Apache--2.0-f59e0b" alt="License Apache-2.0" />
  </p>

  <p>
    <a href="#项目简介">项目简介</a> ·
    <a href="#界面预览">界面预览</a> ·
    <a href="#核心功能特性">核心功能</a> ·
    <a href="#系统架构">系统架构</a> ·
    <a href="#快速启动本地开发">快速启动</a> ·
    <a href="#环境变量与大模型配置">配置说明</a> ·
    <a href="#生产环境部署指南">生产部署</a> ·
    <a href="#cli-工具与-cicd-门禁接入">CLI 与 CI</a>
  </p>
</div>

---

## 项目简介

在大模型辅助编码普及的背景下，代码补丁的生成门槛大幅降低，但开源协作在两端同时面临严峻挑战：

1. **贡献者提交前易触碰隐性规范**：修改代码后直接推送远端，常因漏签 DCO、引入传染性开源协议依赖、误删公开导出接口或漏补对应单测而被上游打回。
2. **维护者合入前难防隐蔽退化与测试自证**：审阅外部或 AI 生成的补丁时，单看目标报错测试变绿，无法排除既有正常功能退化（Regression），也难以防范模型在同一工作目录中删改报错断言制造“假全绿”。

**RepoCare** 将“大模型推理建议”与“服务端确定性执行证据”严格物理隔离：通过同一套强类型契约（`src/contracts`）同时驱动 **Web 双域工作台**、**Electron 原生桌面端** 与 **全屏交互式终端 TUI / 无状态 CLI**。系统在本地代码推送前完成合规门禁与模拟维护者预审，在远端补丁合入前使用同一组测试在隔离环境中对照原版与候选版，确保每一次受控草稿交付都有真实可复核的执行记录支撑。

---

## 界面预览

| 本地开发空间：准入合同与模拟维护者预审 | 远端协同空间：固定 SHA 3D 维护态势地图 |
| :---: | :---: |
| ![本地开发空间预审](docs/assets/local-prereview.png) | ![远端 3D 维护地图](docs/assets/overview-3d.png) |
| **共享测试双版对照：三态反例与跨生态基准** | **全屏交互式终端 TUI 与跨区桥接** |
| ![双版对照与基准](docs/assets/evidence-benchmark.png) | ![全屏终端 TUI](docs/assets/tui-fullscreen.png) |

---

## 核心功能特性

### 1. 本地开发空间（提交前合规与质量护航）
- **开源准入合同解析**：毫秒级静态解析本地仓库的 `LICENSE`、`CONTRIBUTING.md`、`CODEOWNERS`、PR 模板与工作流测试命令，生成可视化准入清单。
- **7 项提交前工程门禁**：同屏核查硬编码密钥、工作树冲突与超大文件、测试就绪状态、DCO 签章、Git 身份配置、构建检查及新增依赖许可证兼容性。
- **模拟维护者 Pre-Review 与 AST 快修**：在 `git push` 前识别破坏性公开导出变更（Breaking Export）、跨目录无关修改与缺失同步测试，支持 TypeScript AST 安全扫描、原地修复预览与最小单测草案生成。
- **精细工作树管理与原子提交**：支持代码块（Hunk）级勾选暂存与安全放弃（自动创建恢复快照防误删），支持按职责拆分约定式原子提交并自动附加 `Signed-off-by` 签章。
- **本机双工作树隔离对照**：在不污染当前编辑区的前提下，隔离比对 `HEAD` 基线与当前工作树在同一测试集下的执行结果。

### 2. 远端协同空间（合入前取证与防自证验证）
- **GitHub 与 Gitee 双平台接入**：支持按固定 40 位 Commit SHA 采集仓库快照，通过 3D 维护地图展示模块结构与治理缺口，执行 8 项确定性开源治理规则扫描。
- **防幻觉跨文件只读取证**：维护 Agent 在受控只读工具链下检索固定版本源码并生成候选补丁；引用的 Issue 依据必须逐字匹配原文子串，所有代码链接按固定 SHA 在服务端重拼。
- **共享测试双版对照验证**：支持 `Python`（`pytest`、`unittest`）与 `Node.js / TypeScript`（`node --test`、`npx tsx --test`、`vitest`）。测试改动同时注入原版与候选两个隔离环境，业务代码仅注入候选环境；原版通过的正常检查在候选版只要出现任意一次失败或异常退出，系统立即标红阻断回归。
- **只读依赖快照缓存**：容器准备期安装依赖后先校验 Git 跟踪树未被篡改，再封存只读依赖层供多轮对照复用，执行期全程 `--network none` 断网运行。
- **受控草稿与可信溯源交付**：服务端根据真实写盘审计与测试回执生成锁定的 `AiContributionProvenance` 溯源区块。具备写权限时可发布 GitHub Draft PR 或带 `[Draft]` 标记的 Gitee PR；无写权限时可导出含标准 `git apply` 差异的离线 Markdown 证据包，最终合并权始终归属人类维护者。

### 3. 三端同核与跨区双向证据桥
- **双域无缝切换**：Web 与 Desktop 左侧空间母轨支持一键轮转「本地开发」与「远端协同」，支持快捷键 `Alt+1`（本地）、`Alt+2`（远端）、`Alt+Z`（翻转空间）及终端 `repocare open flip` 联动。
- **双向任务流转**：可将远端分诊后的 Issue 一键拉入本地开发并自动切好修复分支；本地验证完毕的变更文件可通过界面或 `repocare bridge push` 送入远端待审草稿箱。

---

## 系统架构

```mermaid
flowchart LR
    subgraph Clients["三端同核交互层 (共享 src/contracts)"]
        Web["Web 双域工作台 (Next.js 16)"]
        Desktop["Electron 原生桌面端"]
        CLI["全屏 TUI 与无状态 CLI"]
    end

    subgraph Zones["双域业务引擎"]
        Local["本地开发空间 (/local)<br/>准入合同 · 7项门禁 · 维护者预审 · Hunk暂存"]
        Bridge["跨区双向证据桥 (Alt+Z)<br/>拉取远端Issue ⇄ 推送受控草稿"]
        Remote["远端协同空间 (GitHub & Gitee)<br/>固定SHA体检 · 只读取证 · Draft PR交付"]
    end

    subgraph Core["确定性验证与存储底座"]
        Sandbox["双版隔离对照运行器<br/>原版基线 vs 候选补丁 (--network none)"]
        Store["SQLite 状态库与锁死溯源单<br/>建议与执行证据物理隔离"]
    end

    Clients --> Local
    Clients --> Remote
    Local <--> Bridge <--> Remote
    Local --> Sandbox
    Remote --> Sandbox
    Local --> Store
    Remote --> Store
    Sandbox --> Store
```

**核心技术栈**：
- **前端与桌面端**：Next.js 16.4、React 19.3、TypeScript 5.9、Three.js（3D 维护地图）、Recharts、Mermaid、Electron
- **服务端与队列**：Node.js 原生进程隔离守护（`audit-worker`、`agent-worker`、`reproduction-worker`）、SQLite（WAL 模式与任务租约检查点）、Zod / TypeBox 契约校验
- **AI 与隔离验证**：`@mariozechner/pi-agent-core`（受控只读工具循环，兼容主流云端 API 与本地私有大模型端点）、Docker 无网隔离运行器（Python + Node.js/TS 双生态）

---

## 快速启动（本地开发）

### 1. 环境要求
- **Node.js**：`>= 24.0.0`（项目根目录提供 `.nvmrc`，可执行 `nvm use` 切换）
- **Git**：`>= 2.30`
- **Docker Engine**（可选）：仅当需要在断网隔离容器中对外部不可信仓库执行故障复现与双版测试对照时启用

### 2. 安装依赖与初始化配置

请使用 `npm ci` 按锁文件严格安装依赖：

```bash
git clone https://github.com/RosenFFF/RpeoCare.git
cd RpeoCare
npm ci
cp .env.example .env.local
```

> Windows PowerShell 下可使用 `Copy-Item .env.example .env.local` 创建本地环境变量文件。

### 3. 启动运行（支持三种方式）

#### 方式一：启动全栈 Web 开发环境（推荐）
并发启动 Next.js Web 工作台及后台体检、复现、维护 Agent 三个 Worker 进程：

```bash
npm run dev
```

启动后在浏览器访问 `http://127.0.0.1:3000`：
- 访问 `http://127.0.0.1:3000/local`：连接本机 Git 仓库体验提交前门禁、模拟维护者预审与双工作树对照。
- 访问 `http://127.0.0.1:3000/overview`：输入公开 GitHub 或 Gitee 仓库地址执行治理体检与 Issue 调查。
- 访问 `http://127.0.0.1:3000/evidence`：无需配置任何账号或模型密钥，直接交互式查阅 `python-dotenv #256` 三态回归反例与 12 仓跨生态对照基准。

> 如仅需单独调试前端页面，可执行 `npm run dev:web`。

#### 方式二：启动 Electron 原生桌面端
一键拉起无边框原生桌面端与内嵌后台服务（支持系统托盘快捷切换与本机 CLI 自动桥接）：

```bash
npm run desktop
```

#### 方式三：使用全屏交互式 TUI 与命令行工具
挂载全局 `repocare` 命令后，可在任意本地 Git 仓库目录中直接进入全屏终端工作台：

```bash
npm link
repocare
```

也可以不执行全局链接，直接通过 `npm run repocare -- <子命令>` 调用。

---

## 环境变量与大模型配置

所有敏感凭据均保存在服务端 `.env.local` 或加密的 SQLite 凭据表中，切勿向变量名添加 `NEXT_PUBLIC_` 前缀。除环境变量外，您也可以在启动系统后进入 **「设置（`/settings`）」** 界面可视化添加和切换多组模型连接与平台令牌。

### 1. 大模型连接配置

可通过以下命令列出指定提供商支持的模型 ID（纯本地查询，不发起网络请求）：

```bash
npm run agent:models -- openai
```

| 环境变量 | 必填 | 默认值 | 用途说明 |
| :--- | :---: | :--- | :--- |
| `REPOCARE_AI_PROVIDER` | 可选 | 空 | 模型提供商标识（须存在于已安装的模型目录中，如 `openai`、`anthropic`、`google` 等） |
| `REPOCARE_AI_MODEL` | 可选 | 空 | 默认调用的模型 ID |
| `REPOCARE_AI_API_KEY` | 可选 | 空 | 云端大模型服务商 API Key |
| `REPOCARE_AI_BASE_URL` | 可选 | 空 | 自定义可信推理端点地址（用于接入兼容协议的本地私有大模型或企业网关） |

### 2. 代码托管平台、存储与安全配置

| 环境变量 | 必填 | 默认值 | 用途说明 |
| :--- | :---: | :--- | :--- |
| `REPOCARE_GITHUB_TOKEN` | 可选 | 空 | GitHub 访问令牌（公开仓库不填也可访问，配置后可提升 API 速率上限并支持受控草稿发布） |
| `REPOCARE_APP_URL` | 可选 | `http://127.0.0.1:3000` | 服务外部访问基准地址，用于拼装 GitHub OAuth 回调地址 |
| `GITHUB_CLIENT_ID` | 可选 | 空 | GitHub OAuth App Client ID（多用户登录场景配置） |
| `GITHUB_CLIENT_SECRET` | 可选 | 空 | GitHub OAuth App Client Secret |
| `REPOCARE_REQUIRE_LOGIN` | 可选 | `false` | 是否强制要求登录后访问工作区；公网暴露或使用 Docker Compose 时默认开启为 `true` |
| `REPOCARE_DB_PATH` | 可选 | `data/repocare.sqlite` | 本地持久化 SQLite 数据库文件路径（Web 与所有 Worker 必须指向同一路径） |
| `REPOCARE_MASTER_KEY` | 生产建议必填 | 自动生成 `data/.model-key` | 64 位十六进制主密钥，用于加密存储数据库中的模型密钥与 GitHub / Gitee 令牌 |
| `REPOCARE_RETENTION_DAYS` | 可选 | `90` | 终态历史任务保留天数（最低 `7` 天） |

> **Gitee 接入说明**：连接公开 Gitee 仓库可直接粘贴地址；访问私有仓库或发布 Gitee 草稿 PR 时，请在工作台 `/settings?section=gitee` 页面绑定 Gitee 私人令牌（加密存储于服务端）。

### 3. Docker 隔离复现沙箱配置（可选）

外部不可信仓库代码默认绝不在宿主机直接执行。如需开启远端仓库容器级故障复现与双版测试对照：

```bash
# 1. 构建本地隔离测试运行器镜像（内含 Python 虚拟环境、pytest、Node.js、tsx、vitest、Go 工具链）
npm run repro:image
```

随后在 `.env.local` 中调整以下参数：

| 环境变量 | 默认值 | 用途说明 |
| :--- | :--- | :--- |
| `REPOCARE_REPRO_ENABLED` | `false` | 设为 `true` 启用 Docker 隔离测试运行器 |
| `REPOCARE_REPRO_IMAGE` | `repocare-repro-runner:local` | 隔离执行所使用的本地容器镜像名 |
| `REPOCARE_REPRO_ARTIFACTS` | `data/reproduction` | 对照执行日志与回执产物落盘目录 |
| `REPOCARE_REPRO_ALLOW_NETWORK` | `false` | 仅在经审阅的复现计划确需准备期联网装包时设为 `true`；测试执行阶段始终保持 `--network none` 断网隔离 |
| `REPOCARE_REPRO_MAX_SECONDS` | `180` | 单次隔离执行超时时间上限（秒） |

---

## 生产环境部署指南

### 方案一：Docker Compose 容器化部署（推荐服务端生产环境）

项目内置 `Dockerfile` 与 `compose.yaml`，一键编排 `web`、`worker`（治理体检）、`agent-worker`（维护取证）与 `repro-worker`（复现调度）四个服务，并挂载统一的 `repocare-data` 持久化卷。

#### 1. 生成生产环境 `.env.local`
```bash
cp .env.example .env.local
# 生成 64 位十六进制加密主密钥并填入 .env.local 的 REPOCARE_MASTER_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

在 `.env.local` 中配置正式域名 `REPOCARE_APP_URL`、登录鉴权参数（OAuth 或 SMTP 邮箱登录）以及模型凭据。Compose 默认开启 `REPOCARE_REQUIRE_LOGIN=true` 保护公网实例。

#### 2. 构建并后台启动集群
```bash
docker compose up --build -d
```

#### 3. 验证服务健康状态
`web` 容器默认仅绑定宿主机回环地址 `127.0.0.1:3000`：

```bash
curl http://127.0.0.1:3000/api/health
docker compose ps
```

当数据库与后台 Worker 心跳均正常时，`/api/health` 返回 HTTP `200`。

#### 4. 配置反向代理（Nginx / Caddy）
在生产域名对外提供服务时，请通过 Nginx 或 Caddy 终止 HTTPS 并反向代理至 `127.0.0.1:3000`，注意以下三项配置要点：
- 透传真实的 `Host`、`X-Forwarded-Proto` 与 `X-Forwarded-For` 请求头。
- 对 `/api/workbench/stream` 路由关闭代理缓冲（Nginx 设置 `proxy_buffering off;`），确保本地工作树与任务状态的 SSE 实时流正常推送。
- 请勿将 SQLite 数据目录挂载在跨机器共享的网络文件系统（NFS / SMB）上。

---

### 方案二：Node.js 宿主机原生生产部署

适用于在自有 Linux / Windows 服务器或个人工作站直接通过进程管理器（如 `systemd` 或 `pm2`）托管：

```bash
# 1. 严格按锁文件安装依赖
npm ci

# 2. 编译 Next.js 生产构建产物
npm run build

# 3. 并发启动生产 Web 服务与全部后台 Worker（默认监听 127.0.0.1:3000）
npm start
```

如需拆分独立进程托管，可分别启动 `npm run start:web`、`npm run worker`、`npm run agent-worker` 与 `npm run repro-worker`，并确保各进程工作目录及 `REPOCARE_DB_PATH`、`REPOCARE_MASTER_KEY` 完全一致。

---

### 运维备份与数据清理

```bash
# 使用 SQLite 在线备份 API 热备份数据库与密钥至已忽略的 backups/ 目录
npm run backup

# 预览超过保留期（默认 90 天）的终态任务记录（被草稿引用的记录自动保留）
npm run cleanup

# 备份完成后实际执行清理
npm run cleanup -- --apply
```

---

## CLI 工具与 CI/CD 门禁接入

### 常用 CLI 命令速查

```bash
# 1. 本地仓库开源准入合同、7 项门禁与模拟维护者预审
npx repocare local status .
npx repocare local contract .
npx repocare local pre-review . --strict
npx repocare local provenance . --format markdown

# 2. 仓库治理体检与 AST 安全扫描（支持输出 table | json | markdown | sarif | github）
npx repocare audit . --plan
npx repocare scan src --diff --format sarif

# 3. 执行本地双版测试对照并严格校验客观回执
npx repocare run-pair --manifest pair.json --out receipt.json
npx repocare verify receipt.json --strict-pass

# 4. 与 Desktop 或远端 Web 工作台跨区联动
npx repocare doctor
npx repocare sync local .
npx repocare bridge status
npx repocare bridge checkout --apply
npx repocare bridge push src/index.ts

# 5. 一键在当前仓库生成 GitHub Actions 门禁工作流模板
npx repocare init --ci github
```

### 嵌入 GitHub Actions 流水线

外部开源项目可在 `.github/workflows/repocare-verify.yml` 中直接接入无状态门禁（完整模板见 [`docs/examples/github-actions/repocare-verify.yml`](docs/examples/github-actions/repocare-verify.yml)）：

```yaml
- name: Run RepoCare pre-review & receipt verification
  run: |
    npx repocare local pre-review . --strict
    npx repocare verify receipt.json --strict-pass
```

当检测到破坏性公开导出变更或双版对照存在回归失败时，命令将以非零退出码（`exit 1`）阻断流水线。

---

## 工程校验与自动化测试

仓库默认测试全部基于临时 SQLite 数据库与受控测试替身运行，不依赖外部付费 API 或公网连接：

```bash
# 全量工程门禁（ESLint 静态检查 + Next/TS 类型检查 + 单元与集成测试 + 生产构建）
npm run check

# 离线重算并复核全部公开反例与 12 仓跨生态双版对照基准
npm run verify:evidence

# 端到端浏览器回归测试（首次运行前需执行 npx playwright install chromium）
npm run test:e2e
```

---

## 目录结构与进阶文档

```text
RepoCare/
├── bin/                    # repocare CLI 可执行入口
├── desktop/                # Electron 原生桌面端主进程、预加载隔离桥与协议守卫
├── docs/                   # 架构说明、部署手册、对照验证规范与产品使用指南
│   ├── assets/             # README 界面实拍预览图
│   ├── examples/           # 外部仓库 GitHub Actions CI 门禁接入模板
│   └── product/            # 分模块产品手册（工作台、体检、CLI、草稿交付等）
├── evaluation/             # 离线评测夹具与基准验证配置
├── public/evidence/        # 可离线复核的三态反例与 12 仓跨生态对照真实回执
├── reproduction/           # Docker 无网隔离双生态测试运行器镜像定义与脚本
├── scripts/                # 后台 Worker 入口、备份清理、基准评测与 CLI 引导脚本
├── src/
│   ├── app/                # Next.js App Router 页面路由与 REST / SSE 接口路由
│   ├── cli/                # 全屏交互式 TUI 与确定性 CLI 子命令实现
│   ├── components/         # 双域空间母轨、工作区壳层与通用布局组件
│   ├── contracts/          # 前后端与跨端共享强类型契约（严禁混入服务端实现）
│   ├── features/           # 本地工坊、3D 概览、治理体检、代码台、草稿箱等前端模块
│   ├── server/             # 服务端存储、Git 工作树探针、GitHub/Gitee 网关、Agent 与隔离调度
│   └── shared/             # 纯函数回归判定器、安全 URL 守卫与跨端工具库
└── tests/                  # 治理规则、模型网关、双域工作台与 Playwright E2E 测试集
```

**进阶文档导航**：
- [系统架构与维护闭环](docs/ARCHITECTURE.md)
- [双版同测试对照验证规范](docs/MAINTENANCE_VERIFICATION.md)
- [部署与运维说明](docs/DEPLOYMENT.md)
- [功能实现边界说明](docs/IMPLEMENTATION_STATUS.md)
- [产品完整使用手册](docs/product/README.md) · [快速开始](docs/product/quickstart.md) · [CLI 生态与联动手册](docs/product/cli.md)

---

## 安全边界与开源许可

- **不可信输入隔离**：外部仓库源码、Issue/PR 文本与大模型输出均视为不可信输入；未经真实配对隔离执行，任何模型输出或前端请求均无法将候选补丁标记为已验证通过。
- **人工终审原则**：系统仅生成待审草稿、Draft PR 或离线补丁证据包，不执行自动合并（Auto-merge）。
- **开源许可证**：本项目源码按 [Apache-2.0](LICENSE) 许可证开放，并附带 [NOTICE](NOTICE) 声明。被测试或引用的外部开源项目、第三方组件及模型服务各自保留其原始许可证。
