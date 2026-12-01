export function literal(source) {
  const [header, ...rows] = source.split('\n');
  if (header !== '|' && header !== '|-') throw new Error('unsupported header');
  const body = rows.map(row => row.replace(/^  /, '')).join('\n').replace(/\n+$/, '');
  return header === '|-' ? body : body + '\n';
}
