export type ArchitectureFileRole = 'ui' | 'entry' | 'service' | 'security' | 'test' | 'other';

export function architectureFileRole(path: string, hasEndpoint = false): ArchitectureFileRole {
  const normalized = path.replace(/\\/g, '/');
  const parts = normalized.split('/');
  const filename = parts.pop() || '';
  const stem = filename.replace(/\.[^.]+$/, '').replace(/([a-z])([A-Z])/g, '$1-$2');
  const words = stem.toLowerCase().split(/[._-]+/);
  const directories = parts.map(part => part.toLowerCase());
  const inDirectory = (...names: string[]) => directories.some(part => names.includes(part));
  const named = (...names: string[]) => words.some(word => names.includes(word));
  if (inDirectory('__tests__', 'test', 'tests', 'spec', 'specs', 'e2e') || named('test', 'spec', 'tests', 'specs')) return 'test';
  if (hasEndpoint) return 'entry';
  if (named('config', 'lock') || /(?:\.d\.[cm]?ts|\.(?:json|ya?ml|toml|md|lock))$/i.test(filename)) return 'other';
  if (inDirectory('api')) return 'entry';
  if (/\.(tsx|jsx|vue|svelte|html?|css|scss|sass|less)$/i.test(filename) || inDirectory('components', 'views', 'pages', 'templates')) return 'ui';
  if (inDirectory('routers', 'routes') || named('route', 'routes', 'router')) return 'entry';
  const security = ['security', 'auth', 'authentication', 'authorization', 'permissions', 'guard', 'guards', 'crypto', 'sanitize'];
  if (inDirectory(...security) || named(...security)) return 'security';
  const business = ['service', 'services', 'store', 'stores', 'cache', 'model', 'models', 'crud', 'repository', 'repositories'];
  if (inDirectory(...business) || named(...business)) return 'service';
  return 'other';
}
