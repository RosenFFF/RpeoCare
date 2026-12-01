"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { isView } from "@/shared/lib/navigation";
import { Workspace } from "./workspace";

/**
 * 持久挂载的工作区外壳调度器：
 * 位于静态路由组 `(workspace)/layout.tsx` 中，使 `/overview`、`/audit`、`/issues`、
 * `/pull-requests`、`/improvements`、`/local`、`/studio`、`/chat`、`/settings`
 * 之间切换时共享同一个 `<Workspace>` 实例，彻底消除左侧母轨与二级菜单重挂载闪烁。
 */
export function WorkspaceShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const segment = pathname?.split("/").filter(Boolean)[0] ?? "";
  if (!isView(segment)) {
    return <>{children}</>;
  }
  return (
    <>
      <Workspace view={segment} />
      {children}
    </>
  );
}
