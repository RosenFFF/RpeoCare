# RepoCare 工程开发与维护规范

## 架构与模块边界

- 客户端组件不得导入 `src/server` 的运行时代码；前后端共享契约统一放在 `src/contracts`。
- 外部开源仓库内容、Issue/PR 文本与模型输出均视为不可信输入，未经真实执行记录不得将候选补丁标记为已验证通过。

## 实现与验证

- 保持真实功能与静态辅助边界清晰准确，修改功能时同步维护产品文档与说明。
- 使用锁文件（`npm ci`）安装依赖，不内嵌外部 SDK 源码副本。
- 自动化测试统一使用临时数据库和 Mock 模型，默认测试不依赖付费外部 API 或远端网络。
- UI 动效需兼容窄屏及减少动态效果偏好（`prefers-reduced-motion`），隐藏或关闭的抽屉与弹窗不得残留键盘焦点。
- 保留品牌首页、3D 维护地图、代码辅助工作台与桌面助手，核心信息层级优先服务于开源维护调查、双版同测试对照验证与受控草稿交付闭环。

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
