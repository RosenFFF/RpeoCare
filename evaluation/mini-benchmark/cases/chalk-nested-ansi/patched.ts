export function style(text: string, open: number, close: number) {
  const start = '\x1b[' + open + 'm';
  const end = '\x1b[' + close + 'm';
  return start + text.split(end).join(start) + end;
}
