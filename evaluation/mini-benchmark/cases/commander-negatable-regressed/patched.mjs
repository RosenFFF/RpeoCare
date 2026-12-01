export function colorOption(argv, preset = true) {
  if (argv.includes('--color')) return true;
  return !argv.includes('--no-color');
}
