import type { TuiActiveTrigger, TuiKeyAction, TuiLineBuffer, TuiPaletteCandidate } from './types';

type KeyKind = Exclude<TuiKeyAction['kind'], 'insert'>;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** 按 Unicode 字素簇切分文本，保证复合 ZWJ Emoji 与变体选择符作为整体移动或删除 */
export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const { segment } of graphemeSegmenter.segment(text)) {
    out.push(segment);
  }
  return out;
}

const keyKinds = new Map<string, KeyKind>([
  ['\x1b[Z', 'cycle-posture'],
  ['\x1b1', 'zone-local'],
  ['\x1b2', 'zone-remote'],
  ['\x1bz', 'zone-flip'],
  ['\x1bZ', 'zone-flip'],
  ['\x1b[A', 'up'], ['\x1bOA', 'up'],
  ['\x1b[B', 'down'], ['\x1bOB', 'down'],
  ['\x1b[C', 'right'], ['\x1bOC', 'right'],
  ['\x1b[D', 'left'], ['\x1bOD', 'left'],
  ['\x1b[H', 'home'], ['\x1bOH', 'home'], ['\x1b[1~', 'home'], ['\x1b[7~', 'home'], ['\x01', 'home'],
  ['\x1b[F', 'end'], ['\x1bOF', 'end'], ['\x1b[4~', 'end'], ['\x1b[8~', 'end'], ['\x05', 'end'],
  ['\x1b[5~', 'page-up'], ['\x1b[1;3A', 'page-up'],
  ['\x1b[6~', 'page-down'], ['\x1b[1;3B', 'page-down'],
  ['\x1b[3~', 'delete'],
  ['\r', 'submit'], ['\n', 'submit'], ['\t', 'tab'],
  ['\x7f', 'backspace'], ['\x08', 'backspace'],
  ['\x03', 'interrupt'], ['\x04', 'eof'], ['\x0c', 'clear-screen'],
  ['\x0f', 'toggle-details'], ['\x02', 'toggle-sidebar'], ['\x0b', 'open-palette'],
  ['\x15', 'clear-line'], ['\x17', 'delete-word'],
]);

const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';

/** 从引导符读到终结字节，未知功能键的参数、Alt 组合键和鼠标坐标也随整个序列消费。 */
function readEscapeEnd(text: string, offset: number): number {
  const introducer = text[offset + 1];
  if (introducer === '[' || introducer === 'O') {
    const body = offset + 2;
    // Linux 控制台旧式 F1–F5 使用 ESC [[A 至 ESC [[E。
    if (introducer === '[' && text[body] === '[' && /^[A-E]$/.test(text[body + 1] ?? '')) {
      return body + 2;
    }
    // X10 鼠标协议在 ESC [M 后还有三个编码字符。
    if (introducer === '[' && text[body] === 'M') {
      let end = body + 1;
      for (let i = 0; i < 3 && end < text.length; i++) {
        end += text.codePointAt(end)! > 0xffff ? 2 : 1;
      }
      return end;
    }
    const sequence = /[0-?]*[ -/]*[@-~]?/y;
    sequence.lastIndex = body;
    sequence.exec(text);
    return sequence.lastIndex;
  }
  // OSC 等控制串以 ST 结束，OSC 还可用 BEL 结束。
  if (introducer && ']PX^_'.includes(introducer)) {
    const terminator = introducer === ']' ? /\x07|\x1b\\|\x9c/g : /\x1b\\|\x9c/g;
    terminator.lastIndex = offset + 2;
    return terminator.exec(text) ? terminator.lastIndex : text.length;
  }
  // 单字符 Alt/Meta 组合键（如 Alt+1 / Alt+2 / Alt+z）整体消费，避免尾随字母误插入输入框。
  if (introducer && introducer !== '\x1b') {
    return offset + (text.codePointAt(offset + 1)! > 0xffff ? 3 : 2);
  }
  return offset + 1;
}

/** 清理 Bracketed Paste 文本中的控制序列，保留换行符 \n 以保护多行代码与单行注释语义 */
function pasteText(text: string): string {
  const parts: string[] = [];
  let start = 0;
  let escape = text.indexOf('\x1b');
  while (escape !== -1) {
    parts.push(text.slice(start, escape));
    start = readEscapeEnd(text, escape);
    escape = text.indexOf('\x1b', start);
  }
  parts.push(text.slice(start));
  return parts.join('')
    .replace(/\r\n|[\r\u0085\u2028\u2029]/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

/** 解析一次 stdin 数据事件，连续文本与带边界的粘贴各自形成一次插入。 */
export function parseTerminalKeyChunk(input: Buffer | string): TuiKeyAction[] {
  const decoded = typeof input === 'string' ? input : input.toString('utf8');
  // 将 C1 形式的引导符展开为等价的 ESC 序列，共用同一套终结字节规则。
  const text = decoded.replace(/[\x8f\x90\x98\x9b\x9d-\x9f]/g,
    char => '\x1b' + String.fromCharCode(char.charCodeAt(0) - 0x40));
  if (text === '\x1b' || text === '\x1b\x1b') return [{ kind: 'escape' }];

  const actions: TuiKeyAction[] = [];
  const printable = /[^\x00-\x1f\x7f-\x9f]+/y;
  let offset = 0;
  while (offset < text.length) {
    printable.lastIndex = offset;
    const run = printable.exec(text);
    if (run) {
      actions.push({ kind: 'insert', text: run[0] });
      offset = printable.lastIndex;
      continue;
    }

    let key = text[offset++];
    if (key === '\x1b') {
      const start = offset - 1;
      offset = readEscapeEnd(text, start);
      key = text.slice(start, offset);
      if (key === pasteStart) {
        const end = text.indexOf(pasteEnd, offset);
        actions.push({ kind: 'insert', text: pasteText(text.slice(offset, end < 0 ? text.length : end)) });
        offset = end < 0 ? text.length : end + pasteEnd.length;
        continue;
      }
      const sgrMouse = /^\x1b\[<(\d+);\d+;\d+([Mm])$/.exec(key);
      if (sgrMouse) {
        const button = Number(sgrMouse[1]);
        if ((button & 64) !== 0 && sgrMouse[2] === 'M') {
          actions.push({ kind: (button & 1) === 0 ? 'scroll-up' : 'scroll-down' });
        }
        continue;
      }
    } else if (key === '\r' && text[offset] === '\n') {
      offset++;
    }

    const kind = keyKinds.get(key);
    if (kind) actions.push({ kind } as TuiKeyAction);
  }
  return actions;
}

function clampIndex(index: number, length: number): number {
  return Math.max(0, Math.min(Math.trunc(index) || 0, length));
}

/** 所有编辑区间都采用字素簇（grapheme）下标，包括插入后光标的增量。 */
function replaceRange(graphemes: string[], start: number, end: number, text: string): TuiLineBuffer {
  return {
    text: graphemes.slice(0, start).join('') + text + graphemes.slice(end).join(''),
    cursor: start + splitGraphemes(text).length,
  };
}

export function applyActionToLineBuffer(buffer: TuiLineBuffer, action: TuiKeyAction): TuiLineBuffer {
  const graphemes = splitGraphemes(buffer.text);
  const cursor = clampIndex(buffer.cursor, graphemes.length);
  switch (action.kind) {
    case 'insert': return replaceRange(graphemes, cursor, cursor, action.text);
    case 'backspace': return replaceRange(graphemes, Math.max(0, cursor - 1), cursor, '');
    case 'delete': return replaceRange(graphemes, cursor, cursor + 1, '');
    case 'left': return { ...buffer, cursor: Math.max(0, cursor - 1) };
    case 'right': return { ...buffer, cursor: Math.min(graphemes.length, cursor + 1) };
    case 'home': return { ...buffer, cursor: 0 };
    case 'end': return { ...buffer, cursor: graphemes.length };
    case 'clear-line': return { text: '', cursor: 0 };
    case 'delete-word': {
      let start = cursor;
      while (start > 0 && /\s/.test(graphemes[start - 1])) start--;
      while (start > 0 && !/[\s/@]/.test(graphemes[start - 1])) start--;
      return replaceRange(graphemes, start, cursor, '');
    }
    default: return buffer;
  }
}

export function detectActiveTrigger(buffer: TuiLineBuffer): TuiActiveTrigger | null {
  const graphemes = splitGraphemes(buffer.text);
  const cursor = clampIndex(buffer.cursor, graphemes.length);
  let start = cursor;
  while (start > 0 && !/\s/.test(graphemes[start - 1])) start--;
  if (start === cursor) return null;

  const marker = graphemes[start];
  if (marker !== '@' && marker !== '/') return null;
  if (marker === '/' && graphemes.slice(0, start).some(char => !/\s/.test(char))) return null;
  return {
    kind: marker === '/' ? 'slash' : 'file',
    query: graphemes.slice(start + 1, cursor).join(''),
    startIndex: start,
    endIndex: cursor,
  };
}

export function acceptPaletteCandidate(
  buffer: TuiLineBuffer,
  trigger: TuiActiveTrigger,
  candidate: TuiPaletteCandidate,
): TuiLineBuffer {
  const graphemes = splitGraphemes(buffer.text);
  const start = clampIndex(trigger.startIndex, graphemes.length);
  const end = Math.max(start, clampIndex(trigger.endIndex, graphemes.length));
  const value = candidate.kind === 'slash' ? candidate.value : '@' + candidate.value.replace(/^@/, '');
  return replaceRange(graphemes, start, end, value + ' ');
}
