# RepoCare 系统架构与维护闭环

一次开源维护调查从具体的 Issue、PR 或治理体检项开始。系统在存储层与协议层将“AI 建议”与“执行证据”严格隔离：未经配对隔离执行的真实记录，任何模型输出或前端请求均无法将候选改动标为已验证通过。

## 双域分区与跨平台证据桥

`src/contracts/zones.ts` 定义本地开发与远端协同两个分区、远端平台、工作树快照和跨区任务。分区名称、色调、默认入口与快捷键由 `WORKSPACE_ZONE_META` 统一定义。`src/components/workspace/workspace.tsx` 根据当前路由确定活动分区，一级空间母轨、二级菜单栏与右侧画板共用这一状态。

- 最左侧的独立一级空间母轨负责选择空间。「本地开发」与「远端协同」两张卡上下排列，点击中央轮转轴心即可切到另一空间。证据桥显示两端仓库的配对状态或已拉入本地的 Issue。
- 母轨右侧的二级菜单栏列出当前空间的工具。菜单栏可一键收起，释放全屏代码视野，同时保留最左侧的空间切换入口。再次展开即可访问当前空间的工具。
- 宽屏布局下，右侧圆角画板的顶边采用当前分区色，后方露出另一分区色的板边。当前路由的内容在前层抽换，切回本地时从左侧进入，切往远端时从右侧进入。`desktop-shell.css` 的抽换关键帧只改变 `transform` 和 `opacity`，供 GPU 合成。启用 `prefers-reduced-motion` 时跳过位移动画。
- 顶栏面包屑中的分区胶囊显示当前空间，点按即可翻转。`Alt+1` 直达本地，`Alt+2` 直达远端，`Alt+Z` 与中央轴心一样切到另一空间。键盘切换跳过卡片与画板过渡。焦点位于输入框、文本域、下拉框或可编辑内容时，快捷键让位于编辑操作。

两个分区的默认入口分别是本地工作树 `/local` 与远端概览 `/overview`。在项目体检页切换时保留 `/audit`，用 `zone=local` 或 `zone=remote` 指定体检对象。

CLI 的 `repocare open flip` 由 `src/cli/commands/bridge.ts` 分派。连接 Desktop 时发送 `repocare://flip`，由桌面窗口按当前页面翻转空间。独立 Web 默认打开 `/overview`，传入 `--zone local` 则打开 `/local`。

`src/server/remote/` 是 GitHub 与 Gitee 的统一网关。`url.ts` 将仓库地址规范化，`gateway.ts` 按目标平台分派固定提交快照采集、分支与 Issue/PR 浏览、评论和文件草稿发布。GitHub 协作请求由 `src/server/github/` 处理。`src/server/gitee/` 负责 Gitee API 调用、体检采集，以及私人令牌的校验与加密存储。

`src/server/local/git-tree.ts` 是宿主机 Git 工作树的只读探针。它读取分支、HEAD、远端地址及未提交差异，在 Git 子进程中将 `core.hooksPath` 指向空设备，并禁用 `core.fsmonitor`，防止仓库配置的 Hook 或 FsMonitor 在探测时执行。配套的 `src/server/local/worktree-watcher.ts` 通过防抖与引用计数监听工作树变更并接入 `/api/workbench/stream` SSE，实现副屏编码保存实时无感同步。

`src/server/local/contribution-contract.ts`、`src/server/local/maintainer-review.ts`、`src/server/local/provenance.ts` 与 `src/server/local/git-ops.ts` 共同构建本地开源 × AI 协同闭环：静态抽取上游 CI 白名单命令、PR 模板、`CODEOWNERS`、DCO 与依赖许可证兼容性（纳入 7 项工程门禁）；在提交前提供模拟上游维护者 Pre-Review、缺失测试最小草案受控写盘、回归失败根因诊断、Hunk 级精细暂存/放弃、AI 智能拆分原子提交；并将 AI 语义描述与服务端锁定的 `AiContributionProvenance` 客观证据块物理隔离，严禁伪造未执行的通过记录。

`src/server/local/bridge-service.ts` 负责双向桥接。远端 Issue 转入本地时，服务保存任务、相关路径、建议分支名，并自动从该仓库的维护调查/复现计划中带入建议测试命令与故障信号。本地变更转入远端协同时，服务强制核验无未解决的回归硬阻断，将选中的文件写入 RepoCare 草稿箱，记录本地 HEAD、差异 SHA-256、静态安全评分和目标分支的基准 SHA。未经指纹匹配的改善类双版对照时固定标记 `verified: false`。向托管平台发布另需维护者确认。

## 维护调查与隔离验证

| 核心环节 | 核心实现模块 | 可核对的受控产物 |
| --- | --- | --- |
| 1. 固定快照与治理体检 | `src/server/audit/`、`src/server/workbench/overview.ts`、`scripts/repocare-cli.ts` | 任务 ID、固定 40 位 Commit SHA、8 项开源治理规则与文件级证据；概览仅渲染真实完成报告，不在前端合成虚拟历史。 |
| 2. 跨文件取证与候选补丁 | `src/server/agent/`（`repository.ts`、`patch.ts`、`tools.ts`）、`src/server/models/` | 固定版本源码跨文件检索（`search_repository`）、保留 CRLF/LF 原生换行的多文件补丁（单文件上限 120KB）、原文引用校验；pi SDK 仅负责工具循环与模型适配，不参与验收裁决。 |
| 3. 双生态同测试对照准备 | `src/server/workbench/maintenance-verification.ts`、`src/server/agent/readiness.ts` | 支持 `Python`（`pytest`、`unittest`）与 `Node.js / TypeScript`（`node --test`、`npx tsx --test`、`npx vitest run`）；原版与候选共享同一测试改动，生产代码仅注入候选；配对级一键环境预检与单次原子确认入队。 |
| 4. 隔离执行、缓存与防漏判 | `src/server/reproduction/`（`executor.ts`、`dep-cache.ts`）、`reproduction/`、`src/shared/lib/maintenance-verification.ts` | 准备期只读依赖层快照缓存（校验 Git 跟踪树未篡改后复制，执行期容器 `--network none` 断网）；对比两版环境指纹、逐次退出码与断言信号；原版通过而候选任意一次失败或异常退出即标红拦截回归。 |
| 5. 受控草稿与 Draft PR 交付 | `src/server/agent/promote.ts`、`src/server/remote/gateway.ts`、`src/features/drafts/` | 维护调查产生的候选补丁转入草稿前须复核回归记录。草稿中心支持将同仓、同分支、同基准的 1 至 8 个文件发布为受控 Draft PR，或导出含标准 `git apply` 差异的离线 Markdown 证据包。 |

前后端共享契约统一位于 `src/contracts/`（包括 `maintenance-verification.ts`、`benchmark.ts`、`workbench.ts`、`agent.ts`），客户端组件严禁导入 `src/server/` 运行时代码。`/evidence` 在服务端只读解析 `public/evidence/` 下的 `dotenv` 三态记录与 `benchmark-index.json` 12 仓跨生态基准，复用与工作台完全一致的纯函数判读器，零数据库、零模型调用即可复核。

远端授权、本地工作树、模型、Docker 与轻量 CLI 的运行边界见[实现边界](IMPLEMENTATION_STATUS.md)。容器化与本地部署说明见[部署说明](DEPLOYMENT.md)。
