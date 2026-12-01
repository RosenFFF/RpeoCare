"use client";

import { Moon, Sun } from "lucide-react";
import type { Theme } from "@/shared/lib/appearance";
import { useAppearance } from "@/shared/lib/use-appearance";

export function ThemePicker({
  theme: controlledTheme,
  onChange,
}: {
  theme?: Theme;
  onChange?: (theme: Theme) => void;
} = {}) {
  const { appearance, updateAppearance } = useAppearance();
  const theme = controlledTheme ?? appearance.theme;
  const handleChange = onChange ?? ((next: Theme) => updateAppearance({ theme: next }));
  const dark = theme === "dark";
  const label = dark ? "切换到白天模式" : "切换到夜晚模式";
  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      aria-label={label}
      title={label}
      onClick={() => handleChange(dark ? "light" : "dark")}
    >
      {dark ? <Sun size={18} strokeWidth={1.7} /> : <Moon size={18} strokeWidth={1.7} />}
    </button>
  );
}
