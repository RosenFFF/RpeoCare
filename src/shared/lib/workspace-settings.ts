'use client';

import { useEffect, useState } from 'react';

export interface WorkspacePreferences {
  projectName: string;
  language: 'zh-CN' | 'en';
  keepOriginal: boolean;
}

export const WORKSPACE_SETTINGS_STORAGE_KEY = 'repocare.workspace.settings.v1';
export const LEGACY_WORKSPACE_SETTINGS_STORAGE_KEY = 'openbridge.workspace.settings.v1';

export const DEFAULT_WORKSPACE_PREFERENCES: WorkspacePreferences = {
  projectName: 'RepoCare',
  language: 'zh-CN',
  keepOriginal: true,
};

/** 解析并校验浏览器本地存储的工作区界面与双语偏好 */
export function parseWorkspacePreferences(value: unknown): WorkspacePreferences {
  if (!value || typeof value !== 'object') return DEFAULT_WORKSPACE_PREFERENCES;
  const candidate = value as Partial<WorkspacePreferences>;
  return {
    projectName:
      typeof candidate.projectName === 'string' && candidate.projectName.trim()
        ? candidate.projectName.trim().slice(0, 64)
        : DEFAULT_WORKSPACE_PREFERENCES.projectName,
    language: candidate.language === 'en' ? 'en' : 'zh-CN',
    keepOriginal: typeof candidate.keepOriginal === 'boolean' ? candidate.keepOriginal : true,
  };
}

/** 从当前浏览器读取工作区界面与双语偏好 */
export function readStoredWorkspacePreferences(): WorkspacePreferences {
  if (typeof window === 'undefined') return DEFAULT_WORKSPACE_PREFERENCES;
  try {
    const raw =
      window.localStorage.getItem(WORKSPACE_SETTINGS_STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_WORKSPACE_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_WORKSPACE_PREFERENCES;
    return parseWorkspacePreferences(JSON.parse(raw));
  } catch {
    return DEFAULT_WORKSPACE_PREFERENCES;
  }
}

/** 响应式订阅工作区界面与双语偏好变更 */
export function useWorkspacePreferences(): WorkspacePreferences {
  const [prefs, setPrefs] = useState<WorkspacePreferences>(DEFAULT_WORKSPACE_PREFERENCES);

  useEffect(() => {
    const sync = () => setPrefs(readStoredWorkspacePreferences());
    sync();
    window.addEventListener('repocare-settings-change', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('repocare-settings-change', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  return prefs;
}
