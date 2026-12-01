import { LayoutDashboard, MessageSquareText, ScanLine, CircleDot, GitPullRequest, Files, SlidersHorizontal, Code2, FolderGit2 } from "lucide-react";
import type { WorkspaceZone } from "@/contracts/zones";

export const navigation = [
  { id: "chat", label: "智能体对话", english: "Assistant", href: "/chat", icon: MessageSquareText },
  { id: "local", label: "工作树与安检", english: "Working tree", href: "/local", icon: FolderGit2 },
  { id: "overview", label: "项目概览", english: "Overview", href: "/overview", icon: LayoutDashboard },
  { id: "audit", label: "项目体检", english: "Project audit", href: "/audit", icon: ScanLine },
  { id: "issues", label: "Issue 分诊", english: "Issue triage", href: "/issues", icon: CircleDot },
  { id: "pull-requests", label: "PR 检查", english: "Pull requests", href: "/pull-requests", icon: GitPullRequest },
  { id: "improvements", label: "草稿与交付", english: "Drafts and delivery", href: "/improvements", icon: Files },
  { id: "studio", label: "代码审查与架构", english: "Code & Architecture", href: "/studio", icon: Code2 },
  { id: "settings", label: "工作区设置", english: "Settings", href: "/settings", icon: SlidersHorizontal },
] as const;
export type ViewId = typeof navigation[number]["id"];
export function isView(value: string): value is ViewId { return navigation.some(item => item.id === value); }

/** 根据当前路由视图与 URL 查询参数推断所属分区；settings 保持用户当前停留分区 */
export function resolveViewZone(view: ViewId, zoneParam?: string | null, fallbackZone: WorkspaceZone = "remote"): WorkspaceZone {
  if (zoneParam === "local" || zoneParam === "remote") return zoneParam;
  if (view === "chat" || view === "local" || view === "studio") return "local";
  if (view === "overview" || view === "issues" || view === "pull-requests" || view === "improvements") return "remote";
  return fallbackZone;
}
