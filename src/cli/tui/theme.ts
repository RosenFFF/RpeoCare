import { stripVTControlCharacters } from 'node:util';
import type { StudioTaskMode } from '../../contracts/studio';
import { flipWorkspaceZone, WORKSPACE_ZONE_META } from '../../contracts/zones';
import { splitGraphemes } from './keymap';
import type {
  TuiEffortLevel,
  TuiPostureMode,
  TuiRenderViewState,
  TuiToolStep,
  TuiTranscriptEntry,
} from './types';

/** 全屏与内联模式共用主题，按终端显示列宽排版中英文内容。 */

const ESC = '\x1b[';

export const ansi = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  italic: `${ESC}3m`,
  emerald: `${ESC}38;2;52;211;153m`,
  emeraldDeep: `${ESC}38;2;23;105;87m`,
  cyan: `${ESC}38;2;56;189;248m`,
  amber: `${ESC}38;2;251;191;36m`,
  coral: `${ESC}38;2;238;129;98m`,
  rose: `${ESC}38;2;248;113;113m`,
  violet: `${ESC}38;2;167;139;250m`,
  fg: `${ESC}38;2;236;241;247m`,
  fgSoft: `${ESC}38;2;196;205;218m`,
  muted: `${ESC}38;2;134;146;166m`,
  subtle: `${ESC}38;2;86;98;118m`,
  border: `${ESC}38;2;56;68;88m`,
  borderBright: `${ESC}38;2;78;96;122m`,
  bgHeader: `${ESC}48;2;18;24;34m`,
  bgSelected: `${ESC}48;2;26;46;44m`,
  bgBadge: `${ESC}48;2;24;32;44m`,
  bgEye: `${ESC}48;2;20;24;32m`,
  bgCode: `${ESC}48;2;18;23;32m`,
} as const;

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

const POSTURE_META: Record<
  TuiPostureMode,
  { label: string; title: string; color: string; borderColor: string; hint: string }
> = {
  explain: {
    label: '解读与规划',
    title: 'plan & explain',
    color: ansi.cyan,
    borderColor: ansi.cyan,
    hint: '只读源码检索与架构梳理',
  },
  brainstorm: {
    label: '灵感与共创',
    title: 'brainstorm & ideate',
    color: ansi.violet,
    borderColor: ansi.violet,
    hint: '讨论想法与设计取舍',
  },
  'review-guard': {
    label: '审查与护栏',
    title: 'review & guard',
    color: ansi.amber,
    borderColor: ansi.borderBright,
    hint: '检查源码与回归风险',
  },
  'draft-verify': {
    label: '受控草稿交付',
    title: 'draft & verify',
    color: ansi.emerald,
    borderColor: ansi.emerald,
    hint: '准备草稿与对照测试',
  },
};

const TASK_MODE_CN: Record<StudioTaskMode, string> = {
  chat: '源码解读',
  'code-review': '安全审查',
  architecture: '架构拓扑',
  'unit-tests': '单测分析',
  'api-docs': '接口契约',
};

const EFFORT_META: Record<TuiEffortLevel, { badge: string; label: string; color: string }> = {
  low: { badge: '○ low', label: '轻量', color: ansi.muted },
  medium: { badge: '◐ medium', label: '均衡', color: ansi.cyan },
  high: { badge: '● high', label: '深度', color: ansi.emerald },
};

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const wideCodePoint = /[\p{Ideographic}\u1100-\u115f\u2329\u232a\u2e80-\u3247\u3250-\u4dbf\u4e00-\ua4c6\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6b\uff01-\uff60\uffe0-\uffe6\u{1b000}-\u{1b2ff}\u{1f004}\u{1f0cf}\u{1f170}-\u{1f251}\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** 返回单个 Unicode 字素簇（含 ZWJ 复合 Emoji、变体选择符）占用的真实终端列数 */
export function graphemeWidth(segment: string): number {
  if (!segment) return 0;
  if (/^[\p{Mark}\p{Cc}\p{Cf}\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+$/u.test(segment)) return 0;
  if (segment.includes('\ufe0e') && !wideCodePoint.test(segment)) return 1;
  if (
    /\p{Emoji_Presentation}/u.test(segment) ||
    /\p{Regional_Indicator}/u.test(segment) ||
    (segment.includes('\ufe0f') && /\p{Emoji}/u.test(segment)) ||
    segment.includes('\u20e3') ||
    (segment.includes('\u200d') && /\p{Emoji}/u.test(segment))
  ) {
    return 2;
  }
  if (wideCodePoint.test(segment) && segment !== '\u303f') return 2;
  return 1;
}

/** 返回单个 Unicode 码点占用的终端列数。 */
export function codePointWidth(code: number): number {
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return 0;
  if ((code >= 0x0300 && code <= 0x036f) || (code >= 0xfe00 && code <= 0xfe0f) || code === 0x200d) return 0;
  return graphemeWidth(String.fromCodePoint(code));
}

/** 计算剥离 ANSI 控制码后的真实终端列宽（基于 Intl.Segmenter 字素簇） */
export function stringDisplayWidth(input: string): number {
  const plain = stripVTControlCharacters(input);
  if (/^[ -~]*$/.test(plain)) return plain.length;
  let width = 0;
  for (const { segment } of graphemeSegmenter.segment(plain)) {
    width += graphemeWidth(segment);
  }
  return width;
}

/**
 * 按指定终端列宽安全截断带 ANSI 颜色的字符串（按字素簇推进，不劈碎复合 Emoji）。
 * 默认用三个 ASCII 句点表示截断，以兼容 Windows 中文字体。
 */
export function truncateAnsi(input: string, maxWidth: number, ellipsis = '...'): string {
  if (maxWidth <= 0) return '';
  if (stringDisplayWidth(input) <= maxWidth) return input;
  const ellipsisWidth = stringDisplayWidth(ellipsis);
  if (maxWidth < ellipsisWidth) {
    let tiny = '';
    let used = 0;
    for (const { segment } of graphemeSegmenter.segment(stripVTControlCharacters(input))) {
      const w = graphemeWidth(segment);
      if (used + w > maxWidth) break;
      tiny += segment;
      used += w;
    }
    return tiny;
  }
  const budget = maxWidth - ellipsisWidth;
  const ansiRegex = /\x1b\[[0-9;]*m/g;
  let result = '';
  let used = 0;
  let lastIndex = 0;
  let hasAnsi = false;

  for (const match of input.matchAll(ansiRegex)) {
    const idx = match.index ?? 0;
    const chunk = input.slice(lastIndex, idx);
    for (const { segment } of graphemeSegmenter.segment(chunk)) {
      const w = graphemeWidth(segment);
      if (used + w > budget) {
        return result + ellipsis + (hasAnsi ? ansi.reset : '');
      }
      result += segment;
      used += w;
    }
    result += match[0];
    hasAnsi = true;
    lastIndex = idx + match[0].length;
  }

  for (const { segment } of graphemeSegmenter.segment(input.slice(lastIndex))) {
    const w = graphemeWidth(segment);
    if (used + w > budget) {
      return result + ellipsis + (hasAnsi ? ansi.reset : '');
    }
    result += segment;
    used += w;
  }
  return result + (hasAnsi ? ansi.reset : '');
}

/** 将带 ANSI 颜色的字符串右侧补齐空格至严格固定列宽 */
export function padAnsiRight(input: string, targetWidth: number): string {
  if (targetWidth <= 0) return '';
  const clipped = truncateAnsi(input, targetWidth);
  const current = stringDisplayWidth(clipped);
  return current >= targetWidth ? clipped : clipped + ' '.repeat(targetWidth - current);
}

/** 左右两端对齐拼接单行内容，严格输出为 totalWidth 列宽 */
export function joinLeftRight(left: string, right: string, totalWidth: number): string {
  if (totalWidth <= 0) return '';
  const rightWidth = stringDisplayWidth(right);
  if (rightWidth >= totalWidth) return padAnsiRight(right, totalWidth);
  const leftBudget = Math.max(0, totalWidth - rightWidth - 2);
  const clippedLeft = truncateAnsi(left, leftBudget);
  const gap = Math.max(1, totalWidth - stringDisplayWidth(clippedLeft) - rightWidth);
  return clippedLeft + ' '.repeat(gap) + right;
}

/** 按最大终端列宽对单段纯文本按字素簇自动折行 */
export function wrapPlainLine(line: string, maxWidth: number, continuationIndent = ''): string[] {
  const safeWidth = Math.max(8, maxWidth);
  if (!line) return [''];
  const out: string[] = [];
  let current = '';
  let width = 0;
  const indentWidth = stringDisplayWidth(continuationIndent);

  for (const { segment } of graphemeSegmenter.segment(line)) {
    if (segment === '\t') {
      const spaces = '  ';
      if (width + 2 > safeWidth && current) {
        out.push(current);
        current = continuationIndent + spaces;
        width = indentWidth + 2;
      } else {
        current += spaces;
        width += 2;
      }
      continue;
    }
    const w = graphemeWidth(segment);
    if (width + w > safeWidth && current) {
      out.push(current);
      current = continuationIndent + segment;
      width = indentWidth + w;
    } else {
      current += segment;
      width += w;
    }
  }
  out.push(current);
  return out;
}

/** 用半块字符将上下两个像素合成一个终端字符。 */
function renderHalfBlockPixelArt(
  grid: readonly string[],
  palette: Record<string, { fg: string; bg: string }>,
): string[] {
  const rows: string[] = [];
  for (let y = 0; y < grid.length; y += 2) {
    const topRow = grid[y] ?? '';
    const botRow = grid[y + 1] ?? '';
    const width = Math.max(topRow.length, botRow.length);
    let line = '';
    for (let x = 0; x < width; x++) {
      const t = palette[topRow[x] ?? '.'];
      const b = palette[botRow[x] ?? '.'];
      if (!t && !b) {
        line += ' ';
      } else if (t && !b) {
        line += `${t.fg}▀${ansi.reset}`;
      } else if (!t && b) {
        line += `${b.fg}▄${ansi.reset}`;
      } else if (t && b && topRow[x] === botRow[x]) {
        line += `${t.fg}█${ansi.reset}`;
      } else if (t && b) {
        line += `${t.fg}${b.bg}▀${ansi.reset}`;
      }
    }
    rows.push(line);
  }
  return rows;
}

const MASCOT_PALETTE_IDLE: Record<string, { fg: string; bg: string }> = {
  // 轮廓高光、主体与阴影
  H: { fg: `${ESC}38;2;110;231;183m`, bg: `${ESC}48;2;110;231;183m` },
  G: { fg: `${ESC}38;2;52;211;153m`, bg: `${ESC}48;2;52;211;153m` },
  D: { fg: `${ESC}38;2;21;128;100m`, bg: `${ESC}48;2;21;128;100m` },
  // 眼眶、眼部高光与瞳孔
  V: { fg: `${ESC}38;2;15;23;32m`, bg: `${ESC}48;2;15;23;32m` },
  W: { fg: `${ESC}38;2;240;253;250m`, bg: `${ESC}48;2;240;253;250m` },
  E: { fg: `${ESC}38;2;94;234;212m`, bg: `${ESC}48;2;94;234;212m` },
  // C 字开口处的圆点，忙碌时使用琥珀色
  S: { fg: `${ESC}38;2;56;189;248m`, bg: `${ESC}48;2;56;189;248m` },
  B: { fg: `${ESC}38;2;251;191;36m`, bg: `${ESC}48;2;251;191;36m` },
};

/** C 形吉祥物占 12 列、4 行，眼睛与圆点颜色随状态变化。 */
export function renderMascotLines(busy: boolean, paired: boolean): [string, string, string, string] {
  const spark = busy ? 'B' : paired ? 'H' : 'S';
  const eyeTop = busy ? 'B' : 'W';
  const eyeBot = busy ? 'W' : 'E';
  const grid = [
    `..HHHHHHHH..`,
    `.GG${eyeTop}GG${eyeTop}GGGG.`,
    `GGG${eyeBot}GG${eyeBot}..GG.`,
    `GGGG........`,
    `GGGG.....${spark}..`,
    `GGGG.....GG.`,
    `.GGGGGGGGGG.`,
    `..DD....DD..`,
  ];
  return renderHalfBlockPixelArt(grid, MASCOT_PALETTE_IDLE) as [string, string, string, string];
}

/** 为标题和正文预留边框列宽。 */
function renderRoundedBox(title: string, bodyRows: string[], totalWidth: number, borderColor: string = ansi.border): string[] {
  const safeTotal = Math.max(16, totalWidth);
  const innerWidth = safeTotal - 4; // "╭─ " ... " ─╮" -> left "│ " (2) + innerWidth + " │" (2)
  const cleanTitle = title ? ` ${truncateAnsi(title, safeTotal - 6)} ` : '';
  const titleVisual = cleanTitle ? `${ansi.fgSoft}${cleanTitle}${ansi.reset}` : '';
  const titleLen = stringDisplayWidth(cleanTitle);
  const topDashes = Math.max(1, safeTotal - 3 - titleLen);
  const out: string[] = [];
  out.push(`${borderColor}╭─${ansi.reset}${titleVisual}${borderColor}${'─'.repeat(topDashes)}╮${ansi.reset}`);
  for (const row of bodyRows) {
    out.push(`${borderColor}│${ansi.reset} ${padAnsiRight(row, innerWidth)} ${borderColor}│${ansi.reset}`);
  }
  out.push(`${borderColor}╰${'─'.repeat(safeTotal - 2)}╯${ansi.reset}`);
  return out;
}

/** 渲染终端友好的轻量 Markdown 与 Unified Diff 高亮行 */
export function renderRichContentLines(raw: string, maxWidth: number): string[] {
  const lines: string[] = [];
  const rawLines = raw.replace(/\r\n/g, '\n').split('\n');
  let inCodeBlock = false;

  for (const rawLine of rawLines) {
    const clean = stripVTControlCharacters(rawLine);
    const fence = /^```(\S*)\s*$/.exec(clean);
    if (fence) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        const codeLang = truncateAnsi(fence[1] || 'code', maxWidth - 9);
        const header = `╭─ ${codeLang} `;
        const fill = Math.max(2, Math.min(maxWidth - stringDisplayWidth(header) - 4, 48));
        lines.push(`   ${ansi.border}${header}${'─'.repeat(fill)}${ansi.reset}`);
      } else {
        inCodeBlock = false;
        lines.push(`   ${ansi.border}╰${'─'.repeat(Math.min(Math.max(8, maxWidth - 6), 54))}${ansi.reset}`);
      }
      continue;
    }

    if (inCodeBlock) {
      const codeWidth = Math.max(10, maxWidth - 7);
      for (const wrapped of wrapPlainLine(clean, codeWidth, '  ')) {
        if (wrapped.startsWith('+') && !wrapped.startsWith('+++')) {
          lines.push(`   ${ansi.border}│${ansi.reset} ${ansi.emerald}${wrapped}${ansi.reset}`);
        } else if (wrapped.startsWith('-') && !wrapped.startsWith('---')) {
          lines.push(`   ${ansi.border}│${ansi.reset} ${ansi.rose}${wrapped}${ansi.reset}`);
        } else if (wrapped.startsWith('@@')) {
          lines.push(`   ${ansi.border}│${ansi.reset} ${ansi.cyan}${wrapped}${ansi.reset}`);
        } else {
          lines.push(`   ${ansi.border}│${ansi.reset} ${ansi.fg}${wrapped}${ansi.reset}`);
        }
      }
      continue;
    }

    if (/^(?:\+\+\+|---|\+|-|@@ )/.test(clean) && (clean.startsWith('@@ ') || clean.startsWith('+++ ') || clean.startsWith('--- ') || /^[+-]\S/.test(clean))) {
      const color = clean.startsWith('+') ? ansi.emerald : clean.startsWith('-') ? ansi.rose : ansi.cyan;
      for (const wrapped of wrapPlainLine(clean, Math.max(10, maxWidth - 5), '  ')) {
        lines.push(`   ${color}${wrapped}${ansi.reset}`);
      }
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(clean);
    if (heading) {
      for (const wrapped of wrapPlainLine(heading[2], Math.max(10, maxWidth - 5))) {
        lines.push(`   ${ansi.bold}${ansi.emerald}${wrapped}${ansi.reset}`);
      }
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(clean);
    if (quote) {
      for (const wrapped of wrapPlainLine(quote[1], Math.max(10, maxWidth - 7))) {
        lines.push(`   ${ansi.borderBright}│${ansi.reset} ${ansi.muted}${ansi.italic}${wrapped}${ansi.reset}`);
      }
      continue;
    }

    const bullet = /^(\s*)[-*•]\s+(.+)$/.exec(clean);
    if (bullet) {
      const prefix = bullet[1].length >= 2 ? '     - ' : '   • ';
      const bodyWidth = Math.max(10, maxWidth - stringDisplayWidth(prefix));
      const wrapped = wrapPlainLine(bullet[2], bodyWidth);
      wrapped.forEach((seg, idx) => {
        const lead = idx === 0 ? `${ansi.cyan}${prefix}${ansi.reset}` : ' '.repeat(stringDisplayWidth(prefix));
        lines.push(lead + colorizeInlineSpans(seg));
      });
      continue;
    }

    for (const wrapped of wrapPlainLine(clean, Math.max(10, maxWidth - 4))) {
      lines.push('   ' + colorizeInlineSpans(wrapped));
    }
  }
  return lines;
}

function colorizeInlineSpans(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, `${ansi.bold}${ansi.fg}$1${ansi.reset}`)
    .replace(/`([^`]+)`/g, `${ansi.cyan}$1${ansi.reset}`)
    .replace(/(^|\s)(@[A-Za-z0-9_./-]+)(?=\s|$|[，。,.])/g, `$1${ansi.amber}$2${ansi.reset}`);
}

/** 按调用顺序显示工具记录，默认保留最近四步。 */
function renderToolSteps(steps: TuiToolStep[], showDetails: boolean, maxWidth: number): string[] {
  if (!steps.length) return [];
  const out: string[] = [];
  const visible = showDetails ? steps : steps.slice(-4);
  if (!showDetails && steps.length > visible.length) {
    out.push(truncateAnsi(`   ${ansi.subtle}已折叠 ${steps.length - visible.length} 步工具调用 · Ctrl+O 展开${ansi.reset}`, maxWidth));
  }
  for (const step of visible) {
    const icon = step.status === 'failed'
      ? `${ansi.rose}×${ansi.reset}`
      : step.status === 'running'
        ? `${ansi.amber}*${ansi.reset}`
        : `${ansi.emerald}●${ansi.reset}`;
    const duration = step.durationMs !== undefined ? ` ${ansi.subtle}(${step.durationMs}ms)${ansi.reset}` : '';
    out.push(truncateAnsi(`   ${icon} ${ansi.bold}${stripVTControlCharacters(step.title)}${ansi.reset}${duration}`, maxWidth));
    if (step.summary && (showDetails || step.status === 'failed' || steps.length <= 4)) {
      const summary = stripVTControlCharacters(step.summary);
      out.push(truncateAnsi(`     ${ansi.subtle}└─${ansi.reset} ${ansi.muted}${summary}${ansi.reset}`, maxWidth));
    }
  }
  return out;
}

/** 在吉祥物右侧显示版本、模型、仓库和项目记忆。 */
export function renderBrandBannerLines(state: TuiRenderViewState, maxWidth: number): string[] {
  const paired = state.pairedSource !== 'offline';
  const mascot = renderMascotLines(state.busy.active, paired);
  const isGit = state.git.isGitRepo !== false && state.git.branch !== 'none';
  const dirtyCount = state.git.stagedCount + state.git.modifiedCount + state.git.untrackedCount;

  const repoMeta = isGit
    ? `${ansi.fgSoft}${state.git.repoName}${ansi.reset} ${ansi.subtle}/${ansi.reset} ${ansi.cyan}${state.git.branch}${ansi.reset}${state.git.shortSha ? ` ${ansi.subtle}@ ${state.git.shortSha}${ansi.reset}` : ''}${dirtyCount > 0 ? ` ${ansi.amber}(+${dirtyCount} 变更)${ansi.reset}` : ''}`
    : `${ansi.muted}当前未进入 Git 仓库目录${ansi.reset}`;

  const memLabel = state.memory.sources.length
    ? `${ansi.emerald}Loaded ${state.memory.sources.map(s => s.path).join(', ')}${ansi.reset}`
    : `${ansi.muted}未加载项目记忆（/memory add 添加规则）${ansi.reset}`;

  const line1 = `  ${mascot[0]}   ${ansi.bold}${ansi.emerald}RepoCare${ansi.reset} ${ansi.bold}${ansi.fg}Code${ansi.reset} ${ansi.muted}v${state.version}${ansi.reset}  ${ansi.subtle}·${ansi.reset}  ${ansi.muted}开源维护与代码安全终端工作台${ansi.reset}`;
  const line2 = `  ${mascot[1]}   ${ansi.cyan}${state.activeModelLabel}${ansi.reset}  ${ansi.subtle}·${ansi.reset}  ${repoMeta}`;
  const line3 = `  ${mascot[2]}   ${ansi.muted}${stripVTControlCharacters(state.git.rootDir)}${ansi.reset}`;
  const line4 = `  ${mascot[3]}   ${memLabel}  ${ansi.subtle}·${ansi.reset}  ${ansi.cyan}/model${ansi.reset} ${ansi.muted}引擎${ansi.reset}  ${ansi.subtle}·${ansi.reset}  ${ansi.cyan}/help${ansi.reset} ${ansi.muted}指令${ansi.reset}`;

  return [
    truncateAnsi(line1, maxWidth),
    truncateAnsi(line2, maxWidth),
    truncateAnsi(line3, maxWidth),
    truncateAnsi(line4, maxWidth),
  ];
}

/** 欢迎卡固定为八行，按可用宽度排列快捷命令。 */
function renderWelcomeHeroCard(state: TuiRenderViewState, maxWidth: number): string[] {
  const cardWidth = Math.min(76, Math.max(36, maxWidth - 4));
  const innerWidth = cardWidth - 4;
  const colWidth = Math.floor((innerWidth - 2) / 2);

  const cell = (cmd: string, cmdColor: string, desc: string) =>
    padAnsiRight(`${padAnsiRight(`${cmdColor}${cmd}${ansi.reset}`, 14)}${ansi.muted}${desc}${ansi.reset}`, colWidth);

  const zoneHint = `${ansi.cyan}/zone${ansi.reset} ${ansi.muted}切换双域${ansi.reset}`;
  const bodyRows: string[] = [
    `${ansi.fgSoft}直接输入问题分析代码${ansi.reset}  ${zoneHint}`,
    '',
  ];

  if (innerWidth >= 56) {
    bodyRows.push(cell('/brainstorm', ansi.violet, '讨论设计') + '  ' + cell('/desktop', ansi.emerald, '打开桌面端'));
    bodyRows.push(cell('@文件路径', ansi.amber, '引用源码') + '  ' + cell('/studio', ansi.cyan, '查看代码结构'));
    bodyRows.push(cell('/audit', ansi.cyan, '仓库治理体检') + '  ' + cell('/verify', ansi.cyan, '复核测试证据'));
    bodyRows.push(cell('!<本地命令>', ansi.emerald, '运行本地命令') + '  ' + cell('/model', ansi.violet, '查看模型配置'));
  } else {
    bodyRows.push(`${ansi.amber}@文件路径${ansi.reset}       ${ansi.muted}引用源码${ansi.reset}`);
    bodyRows.push(`${ansi.cyan}/audit · /scan${ansi.reset}  ${ansi.muted}治理体检与安全扫描${ansi.reset}`);
    bodyRows.push(`${ansi.emerald}!<命令> · /diff${ansi.reset} ${ansi.muted}运行命令与查看差异${ansi.reset}`);
    bodyRows.push(`${ansi.cyan}/open studio${ansi.reset}    ${ansi.muted}打开代码工作台${ansi.reset}`);
  }

  const boxed = renderRoundedBox('Quick Start · 快捷工作流', bodyRows, cardWidth, ansi.border).map(line => '  ' + line);
  const isGit = state.git.isGitRepo !== false && state.git.branch !== 'none';
  if (!isGit) {
    boxed.push('');
    boxed.push(
      truncateAnsi(
        `  ${ansi.amber}当前目录未关联 Git。${ansi.reset}${ansi.muted}用 ${ansi.cyan}/local${ansi.muted} 打开本地工坊。${ansi.reset}`,
        maxWidth,
      ),
    );
  }
  return boxed;
}

/** 渲染主对话流的所有逻辑行（供全屏滚动视口与内联历史打印复用） */
export function renderTranscriptLines(state: TuiRenderViewState, maxWidth: number, viewportHeight = 0): string[] {
  const lines: string[] = [];

  if (state.entries.length === 0 && !state.busy.active) {
    const heroBlock = [
      ...renderBrandBannerLines(state, maxWidth),
      '',
      ...renderWelcomeHeroCard(state, maxWidth),
    ];
    // 全屏高度允许时，在欢迎卡上方留出最多三行。
    const topPad = viewportHeight > heroBlock.length + 3
      ? Math.min(3, Math.floor((viewportHeight - heroBlock.length) / 3))
      : 1;
    for (let i = 0; i < topPad; i++) lines.push('');
    lines.push(...heroBlock);
    return lines;
  }

  lines.push('');
  lines.push(...renderBrandBannerLines(state, maxWidth));
  lines.push(`  ${ansi.border}${'─'.repeat(Math.max(12, maxWidth - 4))}${ansi.reset}`);
  lines.push('');

  for (const entry of state.entries) {
    lines.push(...renderSingleEntryLines(entry, state.showDetails, maxWidth));
    lines.push('');
  }

  if (state.busy.active) {
    const spinner = SPINNER_FRAMES[state.busy.spinnerFrame % SPINNER_FRAMES.length];
    const elapsed = Math.max(0, (state.busy.nowMs - state.busy.startedAtMs) / 1000).toFixed(1);
    if (state.busy.liveSteps.length > 0) {
      lines.push(...renderToolSteps(state.busy.liveSteps, true, maxWidth));
    }
    const streamDraft = state.busy.streamingPreview?.trim();
    if (streamDraft) {
      lines.push(truncateAnsi(`  ${ansi.violet}✦${ansi.reset} ${ansi.fgSoft}实时流式回复…${ansi.reset}`, maxWidth));
      lines.push(...renderRichContentLines(streamDraft, maxWidth));
    }
    lines.push(
      truncateAnsi(
        `   ${ansi.coral}${spinner}${ansi.reset} ${ansi.bold}${ansi.fg}${stripVTControlCharacters(state.busy.label)}${ansi.reset} ${ansi.muted}(${elapsed}s · 按 Esc 中断)${ansi.reset}`,
        maxWidth,
      ),
    );
  }

  return lines;
}

/** 已定稿对话条目的按 (entry.id, maxWidth, showDetails) 渲染行缓存，消除 80ms 定时刷新时的重复排版开销 */
const entryRenderCache = new Map<string, { content: string; stepsCount: number; lines: string[] }>();

export function renderSingleEntryLines(entry: TuiTranscriptEntry, showDetails: boolean, maxWidth: number): string[] {
  const cacheKey = entry.id ? `${entry.id}::${maxWidth}::${showDetails ? 1 : 0}` : '';
  const stepsCount = entry.steps?.length ?? 0;
  if (cacheKey) {
    const cached = entryRenderCache.get(cacheKey);
    if (cached && cached.content === entry.content && cached.stepsCount === stepsCount) {
      return cached.lines;
    }
  }

  const out = computeSingleEntryLines(entry, showDetails, maxWidth);
  if (cacheKey) {
    if (entryRenderCache.size >= 300) {
      const oldest = entryRenderCache.keys().next().value;
      if (oldest !== undefined) entryRenderCache.delete(oldest);
    }
    entryRenderCache.set(cacheKey, { content: entry.content, stepsCount, lines: out });
  }
  return out;
}

function computeSingleEntryLines(entry: TuiTranscriptEntry, showDetails: boolean, maxWidth: number): string[] {
  const out: string[] = [];
  if (entry.role === 'user') {
    const paragraphs = stripVTControlCharacters(entry.content).replace(/\r\n/g, '\n').split('\n');
    let firstVisualLine = true;
    for (const paragraph of paragraphs) {
      const wrapped = wrapPlainLine(paragraph, Math.max(10, maxWidth - 6));
      for (const seg of wrapped) {
        const lead = firstVisualLine ? `  ${ansi.bold}${ansi.emerald}❯${ansi.reset} ` : '    ';
        firstVisualLine = false;
        out.push(lead + `${ansi.bold}${colorizeInlineSpans(seg)}${ansi.reset}`);
      }
    }
    if (entry.mentionedFiles?.length) {
      out.push(truncateAnsi(`    ${ansi.subtle}└─ 已挂载源码：${ansi.reset}${ansi.amber}${entry.mentionedFiles.map(f => `@${f}`).join('  ')}${ansi.reset}`, maxWidth));
    }
    return out;
  }

  if (entry.role === 'shell') {
    const meta = entry.shellMeta;
    const badgeColor = meta && meta.exitCode === 0 ? ansi.emerald : ansi.rose;
    const header = meta
      ? `  ${badgeColor}$ ${stripVTControlCharacters(meta.command)}${ansi.reset} ${ansi.subtle}(退出码 ${meta.exitCode} · ${meta.durationMs}ms)${ansi.reset}`
      : `  ${ansi.cyan}$ shell${ansi.reset}`;
    out.push(truncateAnsi(header, maxWidth));
    const rawOut = stripVTControlCharacters(entry.content).trimEnd();
    if (!rawOut) {
      out.push(`    ${ansi.subtle}└─ (无标准输出)${ansi.reset}`);
      return out;
    }
    const split = rawOut.split(/\r?\n/);
    if (showDetails) {
      // 展开态最多展示首尾共 80 行，兼顾启动上下文与末尾堆栈报错
      if (split.length <= 80) {
        for (const line of split) {
          out.push(truncateAnsi(`    ${ansi.border}│${ansi.reset} ${ansi.muted}${line}${ansi.reset}`, maxWidth));
        }
      } else {
        for (const line of split.slice(0, 40)) {
          out.push(truncateAnsi(`    ${ansi.border}│${ansi.reset} ${ansi.muted}${line}${ansi.reset}`, maxWidth));
        }
        out.push(truncateAnsi(`    ${ansi.subtle}├─ … 中间已省略 ${split.length - 80} 行输出 …${ansi.reset}`, maxWidth));
        for (const line of split.slice(-40)) {
          out.push(truncateAnsi(`    ${ansi.border}│${ansi.reset} ${ansi.muted}${line}${ansi.reset}`, maxWidth));
        }
      }
    } else {
      // 折叠态优先展示末尾 14 行关键报错与退出信息，而非只看开头
      const tailLimit = 14;
      if (split.length > tailLimit) {
        out.push(truncateAnsi(`    ${ansi.subtle}├─ 已折叠前 ${split.length - tailLimit} 行 · Ctrl+O 展开首尾详情${ansi.reset}`, maxWidth));
      }
      for (const line of split.slice(-tailLimit)) {
        out.push(truncateAnsi(`    ${ansi.border}│${ansi.reset} ${ansi.muted}${line}${ansi.reset}`, maxWidth));
      }
    }
    return out;
  }

  if (entry.role === 'system') {
    const toneColor = entry.tone === 'danger'
      ? ansi.rose
      : entry.tone === 'warning'
        ? ansi.amber
        : entry.tone === 'success'
          ? ansi.emerald
          : ansi.cyan;
    const body = renderRichContentLines(entry.content, maxWidth - 2);
    if (body.length > 0) {
      out.push(truncateAnsi(`  ${toneColor}◆${ansi.reset}${body[0].slice(2)}`, maxWidth));
      out.push(...body.slice(1));
    }
    return out;
  }

  if (entry.steps?.length) {
    out.push(...renderToolSteps(entry.steps, showDetails, maxWidth));
  }
  if (entry.modelBadge) {
    out.push(truncateAnsi(`  ${ansi.violet}✦${ansi.reset} ${ansi.fgSoft}${stripVTControlCharacters(entry.modelBadge)}${ansi.reset}`, maxWidth));
  }
  out.push(...renderRichContentLines(entry.content, maxWidth));
  if (entry.verifiedFiles?.length) {
    out.push(
      truncateAnsi(
        `   ${ansi.subtle}└─ 本轮查阅：${entry.verifiedFiles.slice(0, 5).join(' · ')}${entry.verifiedFiles.length > 5 ? ` 等 ${entry.verifiedFiles.length} 个文件` : ''}${ansi.reset}`,
        maxWidth,
      ),
    );
  }
  return out;
}

function renderZoneCards(state: TuiRenderViewState): string {
  const activeZone = state.activeZone ?? 'local';
  const activeBadge = `[${WORKSPACE_ZONE_META[activeZone].shortLabel}]`;
  return activeZone === 'local'
    ? `${ansi.bold}${ansi.emerald}${activeBadge}${ansi.reset} ${ansi.dim}${ansi.cyan}/ 远端${ansi.reset}`
    : `${ansi.dim}${ansi.emerald}本地 /${ansi.reset} ${ansi.bold}${ansi.cyan}${activeBadge}${ansi.reset}`;
}

/** 侧栏显示当前分区、会话、项目记忆与 Git 工作树状态。 */
function renderSidebarLines(state: TuiRenderViewState, width: number, height: number): string[] {
  const inner = Math.max(16, width - 4);
  const lines: string[] = [];
  const push = (text = '') => lines.push('  ' + padAnsiRight(text, inner) + '  ');
  const sectionHeader = (title: string) => {
    const fill = Math.max(2, inner - stringDisplayWidth(title) - 1);
    push(`${ansi.bold}${ansi.fgSoft}${title}${ansi.reset} ${ansi.border}${'─'.repeat(fill)}${ansi.reset}`);
  };
  const kv = (label: string, val: string) =>
    push(joinLeftRight(`${ansi.muted}${label}${ansi.reset}`, val, inner));

  const activeZone = state.activeZone ?? 'local';
  const standbyZone = flipWorkspaceZone(activeZone);
  const activeColor = activeZone === 'local' ? ansi.emerald : ansi.cyan;
  push('');
  sectionHeader('工作台态势');
  push(`${ansi.bold}${activeColor}▲ ${WORKSPACE_ZONE_META[activeZone].label} ●${ansi.reset}`);
  push(`${ansi.muted}▽ ${WORKSPACE_ZONE_META[standbyZone].label} (/zone)${ansi.reset}`);
  kv('专项模式', `${ansi.cyan}${TASK_MODE_CN[state.taskMode]}${ansi.reset}`);
  kv('推理深度', `${EFFORT_META[state.effort].color}${EFFORT_META[state.effort].label} (${state.effort})${ansi.reset}`);
  kv('会话累计', `${ansi.fgSoft}${state.totalTurns} 轮 · ${state.totalToolCalls} 次工具${ansi.reset}`);
  if (state.webUrl && state.pairedSource !== 'offline') {
    push(`${ansi.subtle}${state.webUrl}${ansi.reset}`);
  }
  push('');

  sectionHeader('上下文与记忆');
  if (state.memory.sources.length) {
    for (const src of state.memory.sources.slice(0, 3)) {
      kv(`✓ ${src.path}`, `${ansi.subtle}${src.lineCount} 行${ansi.reset}`);
    }
  } else {
    push(`${ansi.subtle}○ 暂无项目记忆文件${ansi.reset}`);
  }
  if (state.pinnedFiles.length) {
    for (const file of state.pinnedFiles.slice(-3)) {
      push(`${ansi.amber}@${file}${ansi.reset}`);
    }
  }
  push('');

  sectionHeader('版本库状态');
  const isGit = state.git.isGitRepo !== false && state.git.branch !== 'none';
  if (!isGit) {
    push(`${ansi.subtle}○ 未绑定 Git 仓库${ansi.reset}`);
    push(`${ansi.subtle}  /local 打开本地工坊${ansi.reset}`);
  } else {
    kv('当前分支', `${ansi.cyan}${state.git.branch}${ansi.reset}${state.git.shortSha ? ` ${ansi.subtle}${state.git.shortSha}${ansi.reset}` : ''}`);
    const hasChanges = state.git.stagedCount + state.git.modifiedCount + state.git.untrackedCount > 0;
    if (hasChanges) {
      push(`${ansi.emerald}+${state.git.stagedCount} 暂存${ansi.reset} · ${ansi.amber}~${state.git.modifiedCount} 修改${ansi.reset} · ${ansi.muted}?${state.git.untrackedCount}${ansi.reset}`);
    } else {
      push(`${ansi.emerald}✓ 工作树干净${ansi.reset}`);
    }
  }
  push('');

  sectionHeader('快捷键速查');
  const shortcuts: [string, string][] = [
    ['Alt+1/2/Z', '切换双域'],
    ['Shift+Tab', '切换协作姿态'],
    ['@文件路径', '引用源码'],
    ['!<cmd>', '运行本地命令'],
    ['Ctrl+O', state.showDetails ? '折叠工具详情' : '展开工具详情'],
    ['Ctrl+B', '收起此侧边栏'],
    ['滚轮/PgUp', '翻阅对话历史'],
    ['Esc', '中断推理/关弹层'],
  ];
  for (const [key, desc] of shortcuts) {
    if (lines.length >= height - 1) break;
    push(`${ansi.cyan}${padAnsiRight(key, 10)}${ansi.reset} ${ansi.muted}${desc}${ansi.reset}`);
  }

  while (lines.length < height) push('');
  return lines.slice(0, height);
}

/** 渲染悬浮补全菜单（/ 斜杠命令面板 或 @ 文件模糊选择器） */
function renderPaletteLines(state: TuiRenderViewState, width: number): string[] {
  if (!state.palette.open || state.palette.items.length === 0) return [];
  const boxWidth = Math.max(24, width - 2);
  const innerWidth = boxWidth - 4;
  const maxVisible = 7;
  const total = state.palette.items.length;
  const selected = Math.max(0, Math.min(state.palette.selectedIndex, total - 1));
  const windowStart = Math.max(0, Math.min(selected - Math.floor(maxVisible / 2), Math.max(0, total - maxVisible)));
  const slice = state.palette.items.slice(windowStart, windowStart + maxVisible);

  const bodyRows: string[] = [];
  for (let i = 0; i < slice.length; i++) {
    const item = slice[i];
    const active = windowStart + i === selected;
    const pointer = active ? `${ansi.emerald}▸${ansi.reset}` : ' ';
    const labelColor = active ? `${ansi.bold}${ansi.emerald}` : item.kind === 'slash' ? ansi.cyan : ansi.amber;
    const leftPart = `${pointer} ${labelColor}${item.label}${ansi.reset}${item.hint ? ` ${ansi.subtle}${item.hint}${ansi.reset}` : ''}`;
    const descWidth = innerWidth - stringDisplayWidth(leftPart) - 2;
    const desc = item.description && descWidth > 3 ? truncateAnsi(item.description, descWidth) : '';
    const row = desc ? joinLeftRight(leftPart, `${ansi.muted}${desc}${ansi.reset}`, innerWidth) : leftPart;
    bodyRows.push(active ? `${ansi.bgSelected}${padAnsiRight(row, innerWidth)}${ansi.reset}` : row);
  }

  const title = `${state.palette.title} (${selected + 1}/${total} · ↑↓ 选择 · Tab 补全 · Esc 关闭)`;
  return renderRoundedBox(title, bodyRows, boxWidth, ansi.cyan).map(line => ' ' + line + ' ');
}

/** 输入框的边框颜色区分本地命令、斜杠命令与当前协作姿态。 */
export function renderComposerBlock(
  state: TuiRenderViewState,
  width: number,
): { lines: string[]; cursorRowOffset: number; cursorCol: number } {
  const safeWidth = Math.max(28, width);
  const boxWidth = safeWidth - 2; // 左右各留 1 列空格：" ╭───...───╮ "
  const innerWidth = boxWidth - 4; // " ╭" -> " │ " (col 1..3 = 3 cols) + innerWidth + " │ "
  const posture = POSTURE_META[state.posture];
  const effort = EFFORT_META[state.effort];

  const isShell = state.buffer.text.startsWith('!');
  const isSlash = state.buffer.text.trimStart().startsWith('/');
  const boxBorder = isShell ? ansi.emerald : isSlash ? ansi.cyan : posture.borderColor;
  const lineBreaks = (state.buffer.text.match(/\n/g) ?? []).length;
  const multilineTag = lineBreaks > 0 ? ` ${ansi.amber}(${lineBreaks + 1} 行粘贴)${ansi.reset}` : '';
  const rawPodTitle = (isShell
    ? `${ansi.emerald}Shell 本地命令${ansi.reset}`
    : isSlash
      ? `${ansi.cyan}斜杠命令${ansi.reset}`
      : `${posture.color}${posture.label}${ansi.reset} ${ansi.subtle}· ${posture.hint}${ansi.reset}`) + multilineTag;
  const podTitle = truncateAnsi(rawPodTitle, Math.max(4, boxWidth - 6));
  const podTitleWidth = stringDisplayWidth(podTitle);
  const topDashes = Math.max(1, boxWidth - 5 - podTitleWidth);
  const topBorder = ` ${boxBorder}╭─ ${ansi.reset}${podTitle}${boxBorder} ${'─'.repeat(topDashes)}╮${ansi.reset} `;
  const bottomBorder = ` ${boxBorder}╰${'─'.repeat(boxWidth - 2)}╯${ansi.reset} `;

  const graphemes = splitGraphemes(state.buffer.text);
  const cursorIdx = Math.max(0, Math.min(state.buffer.cursor, graphemes.length));
  const promptPrefix = isShell
    ? `${ansi.bold}${ansi.emerald}!${ansi.reset} `
    : `${ansi.bold}${posture.color}❯${ansi.reset} `;
  const prefixWidth = 2; // "❯ " 或 "! "
  const contentBudget = Math.max(8, innerWidth - prefixWidth);
  const cellWidth = (seg: string) => seg === '\n' ? 1 : graphemeWidth(seg);

  let innerContent: string;
  let cursorOffsetInInner: number;

  if (graphemes.length === 0) {
    innerContent = promptPrefix + `${ansi.subtle}${truncateAnsi(state.placeholder, contentBudget)}${ansi.reset}`;
    cursorOffsetInInner = prefixWidth;
  } else {
    let startIdx = 0;
    let beforeWidth = 0;
    for (let i = 0; i < cursorIdx; i++) beforeWidth += cellWidth(graphemes[i]);
    while (beforeWidth >= contentBudget - 2 && startIdx < cursorIdx) {
      beforeWidth -= cellWidth(graphemes[startIdx]);
      startIdx++;
    }
    let visible = '';
    let visWidth = 0;
    for (let i = startIdx; i < graphemes.length; i++) {
      const seg = graphemes[i];
      const w = cellWidth(seg);
      if (visWidth + w > contentBudget) break;
      visible += seg === '\n' ? '\u0000' : seg;
      visWidth += w;
    }
    const styledVisible = colorizeInlineSpans(visible).replaceAll('\u0000', `${ansi.amber}↵${ansi.reset}`);
    innerContent = promptPrefix + styledVisible;
    cursorOffsetInInner = prefixWidth + beforeWidth;
  }

  const inputRow = ` ${boxBorder}│${ansi.reset} ${padAnsiRight(innerContent, innerWidth)} ${boxBorder}│${ansi.reset} `;
  // 光标列坐标（1-based）：左侧 " │ " 占 3 列，因此起始输入点在第 4 列 + cursorOffsetInInner
  const cursorCol = Math.min(safeWidth - 2, 3 + cursorOffsetInInner + 1);

  const leftFooter =
    `  ${posture.color}⏵⏵ ${ansi.bold}${posture.title}${ansi.reset} ` +
    `${ansi.muted}(shift+tab 切换)${ansi.reset} ${ansi.subtle}·${ansi.reset} ` +
    `${ansi.muted}@ 挂载源码 · / 命令面板${ansi.reset}` +
    (state.scrollOffset > 0 ? ` ${ansi.subtle}·${ansi.reset} ${ansi.amber}↑ 历史回滚 -${state.scrollOffset} 行${ansi.reset}` : '');

  const rightFooter =
    `${effort.color}${effort.badge}${ansi.reset} ${ansi.muted}· /effort${ansi.reset}  ` +
    `${ansi.subtle}│${ansi.reset}  ${ansi.muted}${state.rendererMode} · /tui${ansi.reset}  `;

  const footerLine = joinLeftRight(leftFooter, rightFooter, safeWidth);
  const lines = [padAnsiRight(topBorder, safeWidth), padAnsiRight(inputRow, safeWidth), padAnsiRight(bottomBorder, safeWidth), footerLine];

  if (state.statusBanner) {
    const bannerColor = state.statusBanner.tone === 'danger'
      ? ansi.rose
      : state.statusBanner.tone === 'warning'
        ? ansi.amber
        : state.statusBanner.tone === 'success'
          ? ansi.emerald
          : ansi.cyan;
    lines.push(padAnsiRight(`  ${bannerColor}▸ ${stripVTControlCharacters(state.statusBanner.text)}${ansi.reset}`, safeWidth));
  }

  return { lines, cursorRowOffset: 1, cursorCol };
}

/**
 * 渲染 Fullscreen 全屏独占画布的完整单帧字符串与精确光标位置（1-based row/col）。
 */
export function renderFullscreenFrame(state: TuiRenderViewState): {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  maxScrollOffset: number;
} {
  const width = Math.max(48, state.width);
  const height = Math.max(14, state.height);

  // 分区与工作台连接分别显示，切换分区不改变连接状态。
  const compactHeader = width < 64;
  const pairedBadge = state.pairedSource === 'desktop'
    ? `${ansi.emerald}● Desktop${compactHeader ? '' : ' 已连接'}${state.desktopPid && !compactHeader ? ` (PID ${state.desktopPid})` : ''}${ansi.reset}`
    : state.pairedSource === 'remote'
      ? `${ansi.cyan}● Web ${compactHeader ? '令牌' : '已配置令牌'}${ansi.reset}`
      : `${ansi.amber}○ 独立运行${ansi.reset}`;
  const isGit = state.git.isGitRepo !== false && state.git.branch !== 'none';
  const locationTag = isGit
    ? `${ansi.fgSoft}${state.git.repoName}${ansi.reset} ${ansi.cyan}(${state.git.branch})${ansi.reset}`
    : `${ansi.muted}${state.git.repoName} (普通目录)${ansi.reset}`;
  const brand = `  ${ansi.bold}${ansi.emerald}RepoCare TUI${ansi.reset}  ${ansi.subtle}│${ansi.reset}  `;
  const statusWidth = width - stringDisplayWidth(brand);
  const topRight = `${renderZoneCards(state)} ${pairedBadge} `;
  const topBar = `${ansi.bgHeader}${brand}${padAnsiRight(joinLeftRight(locationTag, topRight, statusWidth), statusWidth)}${ansi.reset}`;

  // 输入区的高度决定对话视口的可用行数。
  const composer = renderComposerBlock(state, width);
  const paletteLines = renderPaletteLines(state, width);
  const bodyHeight = Math.max(4, height - 1 - composer.lines.length);

  // 至少 110 列时可并排显示会话与侧栏。
  const sidebarActive = state.showSidebar && width >= 110;
  const sidebarWidth = sidebarActive ? 34 : 0;
  const mainWidth = sidebarActive ? width - sidebarWidth - 1 : width;

  const allTranscript = renderTranscriptLines(state, mainWidth, bodyHeight);
  const maxScrollOffset = Math.max(0, allTranscript.length - bodyHeight);
  const clampedOffset = Math.max(0, Math.min(state.scrollOffset, maxScrollOffset));
  const endIdx = Math.max(0, allTranscript.length - clampedOffset);
  const startIdx = Math.max(0, endIdx - bodyHeight);
  const viewportLines = allTranscript.slice(startIdx, endIdx);
  while (viewportLines.length < bodyHeight) {
    viewportLines.push('');
  }

  // 当对话内容超出视口高度时，在主视口最右侧绘制 1 列简洁滚动条指示器
  const hasScrollbar = maxScrollOffset > 0 && mainWidth >= 16;
  const thumbSize = hasScrollbar
    ? Math.max(1, Math.min(bodyHeight, Math.round((bodyHeight / Math.max(1, allTranscript.length)) * bodyHeight)))
    : 0;
  const thumbTop = hasScrollbar
    ? Math.round(((maxScrollOffset - clampedOffset) / Math.max(1, maxScrollOffset)) * Math.max(0, bodyHeight - thumbSize))
    : 0;

  const sidebarLines = sidebarActive ? renderSidebarLines(state, sidebarWidth, bodyHeight) : [];
  const bodyRows: string[] = [];
  for (let row = 0; row < bodyHeight; row++) {
    let leftCell: string;
    if (hasScrollbar) {
      const isThumb = row >= thumbTop && row < thumbTop + thumbSize;
      const barGlyph = isThumb ? `${ansi.cyan}┃${ansi.reset}` : `${ansi.subtle}┆${ansi.reset}`;
      leftCell = padAnsiRight(viewportLines[row] ?? '', mainWidth - 1) + barGlyph;
    } else {
      leftCell = padAnsiRight(viewportLines[row] ?? '', mainWidth);
    }
    if (sidebarActive) {
      bodyRows.push(`${leftCell}${ansi.border}│${ansi.reset}${sidebarLines[row] ?? ' '.repeat(sidebarWidth)}`);
    } else {
      bodyRows.push(leftCell);
    }
  }

  // 补全菜单自输入框上沿向上覆盖对话区。
  if (paletteLines.length > 0) {
    const overlayCount = Math.min(paletteLines.length, bodyRows.length);
    const startRow = bodyRows.length - overlayCount;
    for (let i = 0; i < overlayCount; i++) {
      bodyRows[startRow + i] = padAnsiRight(paletteLines[paletteLines.length - overlayCount + i], width);
    }
  }

  const frameLines = [topBar, ...bodyRows, ...composer.lines].slice(0, height);
  const composerStartRow = 1 + bodyRows.length + 1;
  const cursorRow = Math.min(height, composerStartRow + composer.cursorRowOffset);

  return {
    lines: frameLines,
    cursorRow,
    cursorCol: composer.cursorCol,
    maxScrollOffset,
  };
}

/**
 * 渲染 Classic 内联模式的底部动态交互区（圆角输入舱 + 悬浮面板 + 状态栏）。
 */
export function renderClassicBottomRegion(state: TuiRenderViewState): {
  lines: string[];
  cursorRowFromTop: number;
  cursorCol: number;
} {
  const width = Math.max(48, state.width);
  const paletteLines = renderPaletteLines(state, width);
  const composer = renderComposerBlock(state, width);
  const lines = [...paletteLines, ...composer.lines];
  return {
    lines,
    cursorRowFromTop: paletteLines.length + composer.cursorRowOffset,
    cursorCol: composer.cursorCol,
  };
}
