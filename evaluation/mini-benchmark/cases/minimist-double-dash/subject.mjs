export function parse(argv, alias = 'v') {
  const result = Object.assign(Object.create(null), { _: [], verbose: false });
  for (const [index, token] of argv.entries()) {
    if (token === '--') {
      result._.push(...argv.slice(index + 1));
      return result;
    }
    if (token === '--verbose' || token === '-' + alias) result.verbose = true;
    else result._.push(token);
  }
  result[alias] = result.verbose;
  return result;
}
