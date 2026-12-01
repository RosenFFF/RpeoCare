import type { Metadata } from "next";
import Script from "next/script";
import { DesktopChromeBridge } from "@/shared/components/desktop-chrome-bridge";
import { appearanceBootstrap } from "@/shared/lib/appearance";
import "./globals.css";
import "./appearance.css";
import "./refinement.css";

export const metadata: Metadata = {
  icons: { icon: "/icon.svg", shortcut: "/icon.svg" },
  title: "RepoCare · 让好的项目，一直生长",
  description: "RepoCare，你的开源维护与代码开发搭档。理清反馈、梳理变更、照料日常。",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Extensions may add body attributes before hydration. Keep this escape hatch
  // on the body only; descendant content must still match its server render.
  return <html lang="zh-CN" suppressHydrationWarning><head><Script id="appearance-bootstrap" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: appearanceBootstrap }} /></head><body suppressHydrationWarning><DesktopChromeBridge />{children}</body></html>;
}
