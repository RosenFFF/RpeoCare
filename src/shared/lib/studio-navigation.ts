import { FileJson, FlaskConical, Network, ShieldCheck } from "lucide-react";

export type StudioModuleId = "review" | "explore" | "testing" | "api";
export type StudioWorkspaceId = "quality" | "architecture";

export interface StudioModuleSpec {
  id: StudioModuleId;
  label: string;
  english: string;
  keywords: string;
  href: string;
  icon: typeof ShieldCheck;
  tagline: string;
}

interface StudioWorkspaceSpec {
  id: StudioWorkspaceId;
  label: string;
  english: string;
  modules: readonly [StudioModuleSpec, ...StudioModuleSpec[]];
}

export const STUDIO_WORKSPACES: readonly StudioWorkspaceSpec[] = [
  {
    id: "quality",
    label: "代码审查与测试",
    english: "Review & Testing",
    modules: [
      {
        id: "review", label: "代码审查", english: "Code Review", icon: ShieldCheck,
        href: "/studio", keywords: "代码开发台 代码辅助 漏洞扫描 安全加固 补丁 Diff 注入 分页",
        tagline: "选择文件定位问题，对比修复 Diff；需要补用例时，切到同一文件的单元测试。",
      },
      {
        id: "testing", label: "单元测试", english: "Unit Testing", icon: FlaskConical,
        href: "/studio?panel=testing", keywords: "测试草稿 自动生成测试 边界用例 断言验证 静态规则",
        tagline: "为当前文件生成测试草稿，用源码规则检查边界条件。这里不执行仓库测试套件。",
      },
    ],
  },
  {
    id: "architecture",
    label: "架构与接口",
    english: "Architecture & API",
    modules: [
      {
        id: "explore", label: "架构与依赖图", english: "Architecture & Graph", icon: Network,
        href: "/studio?panel=explore", keywords: "架构图谱 模块调用链 影响范围 3D 沙盘 Mermaid 时序图",
        tagline: "在 3D 沙盘中选择模块，查看上下游依赖；也可以切换到 2D 拓扑或 Mermaid 图。",
      },
      {
        id: "api", label: "API 调试与文档", english: "API & OpenAPI", icon: FileJson,
        href: "/studio?panel=api", keywords: "接口联调 契约预览 cURL Fetch OpenAPI",
        tagline: "从路由定位源码，构造请求契约与示例，或导出 OpenAPI 文档。本地预览不向目标服务发包。",
      },
    ],
  },
];

export function getStudioWorkspace(id: StudioModuleId) {
  return STUDIO_WORKSPACES.find((workspace) => workspace.modules.some((tool) => tool.id === id))!;
}

export function getStudioModuleSpec(id: StudioModuleId): StudioModuleSpec {
  return getStudioWorkspace(id).modules.find((tool) => tool.id === id)!;
}

export function studioModuleHref(id: StudioModuleId, file?: string | null, openSource = false) {
  const { href } = getStudioModuleSpec(id);
  if (!file) return href;
  const query = new URLSearchParams({ file });
  if (id !== "review" && !openSource) query.set("drawer", "closed");
  return `${href}${href.includes("?") ? "&" : "?"}${query}`;
}

export function resolveStudioModule(
  panel?: string | null,
  mode?: string | null,
): StudioModuleId {
  const p = (panel || "").trim().toLowerCase();
  const m = (mode || "").trim().toLowerCase();

  if (p === "explore" || p === "architecture" || m === "architecture") {
    return "explore";
  }
  if (p === "testing" || p === "tests" || m === "unit-tests" || m === "testing") {
    return "testing";
  }
  if (p === "api" || p === "api-docs" || m === "api-docs" || m === "api") {
    return "api";
  }
  return "review";
}
