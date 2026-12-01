# 可以验证什么（真实能力与静态边界）

判断候选改动是否通过验证，需要查看原版与候选版在同一测试下的容器执行记录。公开证据、仓库体检、工作树静态检查与远端发布各有独立的记录。

| 方式 | 实际发生的事 | 不能由此证明的事 |
| --- | --- | --- |
| 公开证据与基准 `/evidence` | 免登录读取 `python-dotenv #256` 三态记录与跨生态 12 仓基准（`/evidence/benchmark-index.json`），用当前纯函数判定器重算目标状态、回归覆盖与放行结论，同时展示 40 仓治理基线。 | 页面渲染不现场调用大模型或 Docker；最小复现夹具对照不等同于跑完上游全量测试套件或通用修复率。 |
| 轻量离线 CLI `repocare` | `npm run repocare -- verify` 离线复核双版对照证据 JSON（支持 `--strict-pass` CI 门禁）；`npm run repocare -- audit <dir>` 对本地目录执行 8 项开源治理规则扫描，零数据库、零联网。 | 静态规则仅检查文件存在性与可解析脚本声明，不执行目标仓库构建或单元测试。 |
| 内置快照工作区 | 选择内置示例建立工作区。体检从固定快照生成带真实任务 ID 的报告，无需外部网络或模型密钥。 | 规则结果仅覆盖快照中的文件，实时协作数据需从远端仓库读取。 |
| 远端协同 · 公开仓库 | 默认无需登录。粘贴 GitHub 或 Gitee 公开仓库地址后，即可浏览分支、Issue 与 PR，也可对选定分支的固定提交 SHA 做治理体检。 | 浏览公开仓库不授予写权限。列出账户仓库需要绑定对应平台账户。 |
| 远端协同 · 受控发布 | GitHub 需通过 OAuth 追加仓库写入授权。Gitee 需绑定对目标仓库有写权限的私人令牌，令牌在服务端加密保存。维护者确认后，服务端复核草稿版本与权限，发布评论或从独立分支创建 Draft PR。 | GitHub 使用原生 Draft PR。Gitee 同时提交 `draft: true` 并在标题加上 `[Draft]`，仅凭标题无法确认平台已限制合并。发布回执只证明远端交付状态。 |
| 本地开发 · 工作树、准入合同、预审与双版对照 | 从已挂载的本机 Git 工作树（支持子目录自动向上定位根目录、最近记录、SSE 实时文件感知与一键断开）查看暂存/未暂存双栏行号差异（支持 Hunk 级精细暂存/撤回/放弃与恢复快照、Web/Desktop 双端受控 IDE 行号直达）、7 项提交前工程门禁（含新增依赖开源许可证兼容守卫）、开源社区准入合同（自动抽取 `.github/.gitee/workflows` 白名单 CI 测试命令、PR 模板章节、`CODEOWNERS` 匹配与 DCO 签章要求）、模拟上游维护者本地 Pre-Review（破坏性导出/范围偏离/缺失测试拦截与一键起草最小单测）、AI 贡献可信溯源单与上游 PR 模板描述起草、AI 智能拆分原子提交、本地已提交 Commit 一键推远端草稿箱，以及在宿主机独立临时双工作树或可选本机 Docker 断网容器（`--network=none`）中对 `HEAD` 基线与当前未提交改动运行白名单受控测试命令（支持按仓库记忆命令偏好与回归失败 AI 根因诊断）。推送至远端草稿箱并在 GitHub/Gitee 发布 Draft PR 时，自动携带真实批次标题、匹配 `CODEOWNERS`、门禁摘要与服务端锁定的可信溯源证据附录；远端 Issue 与 PR 审查详情页均支持一键拉入本地开发分区调试。 | 未关联本机双版对照或仅运行无故障信号的防退化回归模式时，草稿仍记录为 `verified: false`；若双版对照检出原版通过而候选失败的回归，服务端硬性阻断本地提交与转入草稿箱；AI 仅生成语义说明，客观门禁、写盘轨迹与双版测试退出码证据段由服务端按实时差异指纹机械锁定，严禁伪造验证通过状态；本机 Docker 不可用时显式报错且绝不静默回退宿主机执行。向远端发布仍需维护者人工确认。[本地草稿写入](../src/server/local/bridge-service.ts) · [本机双版对照](../src/server/local/paired-verification.ts) · [开源准入合同](../src/server/local/contribution-contract.ts) · [可信溯源单](../src/server/local/provenance.ts) · [维护者预审](../src/server/local/maintainer-review.ts) |
| GitHub 维护调查与隔离验证 | 支持渐进式可取消的 Issue 分诊与全仓检索调查。Python（`pytest`/`unittest`）或 Node.js/TS（`node --test`/`tsx --test`/`vitest`）任务可对原版与候选版运行同一测试，候选补丁可转受控草稿或导出离线 PR 证据包。 | 机器结论仍需维护者作语义审阅。服务端发现回归时阻断交付，环境受阻、记录过期或方案未经核对时均无法判为验证通过。 |

品牌首页与登录面板保留可交互 3D 雕塑，项目概览前部保留 3D 维护地图，右下角保留 CareCore 桌面助手。远端协同侧栏提供项目概览、体检、Issue、PR 与草稿交付入口。本地开发侧栏提供工作树、体检与代码辅助工作台。Studio 使用 TypeScript AST 构造补丁并扫描静态契约，能力范围见[代码辅助工作台](product/studio.md)。

## 双叠实体卡片轮转交互（Stacked Zone Deck）

Web 和 Desktop 的侧栏用青松绿标识「本地工坊」，用星图靛蓝标识「远端社区」。两域各有独立的明暗配色，宽屏画板顶边沿用当前分区色，后层露出另一域的颜色。点击前卡仓库名称可打开项目选择器，点击后卡露出的标签或前卡的「翻转」则触发 310ms 的弧线轮转，两张卡交换前后位置。[分区契约](../src/contracts/zones.ts) · [卡片样式](../src/components/workspace/zone-switcher.css) · [画板样式](../src/components/workspace/desktop-shell.css)

`Alt+1` 直达本地，`Alt+2` 直达远端，`Alt+Z` 翻转，卡片动画时长均为 0ms。输入框、下拉框和可编辑文本保留原有按键行为。侧栏折叠时仍可通过图标翻转，启用 `prefers-reduced-motion` 时，卡片在固定位置切换。[卡片与按键处理](../src/components/workspace/zone-switcher.tsx)

## Web / Desktop / CLI 三端同核适配

三端连接同一工作区后，共用仓库配对、挂起 Issue 与待审草稿。分区切换只改变当前视图，读取本机文件取决于接入方式。

| 入口 | 可观察的行为与边界 |
| --- | --- |
| Web `/local` | 回环地址提供仓库路径输入。公网 Web 的连接面板自动降级为 CLI 桥接向导，引导维护者到设置页签发令牌，在本机执行 `repocare login --web-url <站点地址> --token <令牌>` 和 `repocare sync local .`。网页刷新后展示上次同步的快照。私有部署显式开启 `REPOCARE_ALLOW_LOCAL_WORKSPACE=true` 时，高级选项可挂载服务进程能访问的目录。[连接面板](../src/features/local/local-workspace-view.tsx) |
| Desktop 托盘与系统协议 | 托盘可打开本地工作树、远端维护地图，或翻转分区。`repocare://flip` 与托盘翻转共用路由逻辑。`repocare open flip` 通过同机 Desktop 连接调用此协议，走 Web 时默认打开 `/overview`，可用 `--zone local` 指定 `/local`。[桌面协议与托盘](../desktop/main.mjs) · [CLI 打开入口](../src/cli/commands/bridge.ts) |
| CLI / TUI 分区与桥接 | TUI 从本地分区开始，`/zone`、`/zone flip` 只翻转当前会话标签。`/zone local`、`/zone remote` 还会打开相应工作台页面。接取远端 Issue 后，用 `repocare bridge status` 查看任务、`repocare bridge checkout` 预览建议分支，加 `--apply` 才执行本地切换。改动完成后用 `repocare bridge push` 转入草稿箱。TUI 也提供 `/bridge status`、`/bridge checkout` 和 `/bridge push`。[TUI 命令](../src/cli/tui/controller.ts) · [桥接命令](../src/cli/commands/bridge.ts) |

验证命令与快速入口见[项目首页](../README.md)；具体判据、依赖缓存与人审约束见[需求与对照验证](MAINTENANCE_VERIFICATION.md)。
