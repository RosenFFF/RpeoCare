# 如何复核验证案例与跨生态基准

从工作区侧栏点击“验证案例”，也可以免登录直接访问 `/evidence`。这里没有登录校验、大模型调用或容器沙箱作业；页面在服务端读取 `public/evidence/` 下的公开归档与基准索引，交给工作台同一套纯函数判定器（`assessVerification` 与 `verificationCoverage`）实时重算结论。

## 1. 先看单案三态反例（`python-dotenv #256`）

展开首屏的“首版候选”。对 `python-dotenv #256`，原版的目标用例三次均断言失败，候选三次均通过；但关闭覆盖（`override=False`）时，正常行为在原版三次均通过，在候选三次均断言失败——系统立即标红拦截“候选引入回归”，证明不能仅凭目标用例通过就接受 AI 补丁。

“反馈后修订”显示相同的目标和正常行为检查在两版对照中均通过；这仅代表所列检查通过，不等于跑完整个上游测试集。“另一组测试的环境记录”因依赖收集受阻未能完成测试，独立归类为环境受阻，不能用于评价补丁优劣。

## 2. 浏览跨生态 12 仓双版同测试对照基准

页面中部提供 **Python（`pytest`、`unittest`）与 Node.js / TypeScript（`node --test`、`npx tsx --test`）** 共 12 个开源仓库历史缺陷场景的双版对照基准记录（对应 `/evidence/benchmark-index.json`）：
- 每个案例均固定基准提交 SHA，公开候选补丁 Unified Diff、两版共享测试代码、环境指纹与逐次尝试耗时。
- 基准同时包含正面改进通过案例、**跨语言回归拦截反例**（目标由 `0/3` 变 `3/3`，正常行为退化被拦截）以及**改动后仍失败反例**，验证判定器在双生态下的防自证与防漏判边界。
- 页面下方的 **40 仓多语言开源治理基线** 汇总了 Python、JavaScript、Go、Rust 各 10 个固定版本公开仓库的 320 项治理检查与 66 份协作草稿复检结果，与双版代码验证严格分层统计，不混算为补丁修复率。

## 3. 离线命令行复核与 CI 复用

每组卡片均可下载原始 JSON 输入，使用完整的 `sourceSha256` 核验归档指纹。在安装依赖的项目根目录可完全断网执行：

```bash
# 运行单元级证据重算断言（校验 dotenv 三态记录 + 12 仓跨生态基准 + 残缺证据防伪测试）
npm run verify:evidence

# 使用零数据库轻量 CLI 复核任意证据包，或加 --strict-pass 作为 CI 门禁
npm run repocare -- verify public/evidence/benchmark-index.json
npm run repocare -- verify public/evidence/dotenv-first.json --strict-pass
```

需要调查自己的仓库并生成受控 Draft PR 时，请从[维护调查与对照验证](maintenance.md)开始。读取公开归档不会执行新任务，也不会向上游仓库写入任何内容。
