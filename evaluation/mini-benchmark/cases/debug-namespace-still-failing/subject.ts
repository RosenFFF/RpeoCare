export function enabled(namespace: string, patterns: string) {
  const entries = patterns.split(',');
  const matches = (pattern: string) => pattern === '*' || pattern === namespace;
  if (entries.some(entry => entry.startsWith('-') && matches(entry.slice(1)))) return false;
  return entries.some(matches);
}
