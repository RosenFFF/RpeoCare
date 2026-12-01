export function enabled(namespace: string, patterns: string) {
  const entries = patterns.split(',');
  const matches = (pattern: string) => pattern === '*' || pattern === namespace
    || (pattern.endsWith(':*') && namespace.split(':').length === 2 && namespace.startsWith(pattern.slice(0, -1)));
  if (entries.some(entry => entry.startsWith('-') && matches(entry.slice(1)))) return false;
  return entries.some(matches);
}
