/**
 * 校验并规范化外部 HTTP(S) 链接，阻断 javascript: / data: / file: 等危险协议。
 */
export function safeExternalHttpUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * 在浏览器或 RepoCare Desktop 环境中安全打开外部 HTTP(S) 链接。
 */
export function openSafeExternalUrl(rawUrl?: string | null): boolean {
  const safe = safeExternalHttpUrl(rawUrl);
  if (!safe || typeof window === 'undefined') return false;
  if (window.repocareDesktop?.openExternal) {
    void window.repocareDesktop.openExternal(safe);
    return true;
  }
  window.open(safe, '_blank', 'noopener,noreferrer');
  return true;
}
