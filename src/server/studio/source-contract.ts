import ts from 'typescript';
import type { StudioProjectFile } from '../../contracts/studio';

export function parseScript(file: StudioProjectFile) {
  return ts.createSourceFile(file.path, file.content, ts.ScriptTarget.Latest, true);
}

export function exportedFunctions(source: ts.SourceFile) {
  const functions: { name: string; line: number; endLine: number; signature: string; defaultExport: boolean }[] = [];
  for (const statement of source.statements) {
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (!modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
    for (const declaration of declarations) {
      const fn = ts.isFunctionDeclaration(declaration) ? declaration : ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
      if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn))) continue;
      const name = ts.isVariableDeclaration(declaration) || ts.isFunctionDeclaration(declaration) ? declaration.name : undefined;
      if (!name || !ts.isIdentifier(name)) continue;
      functions.push({ name: name.text, signature: name.text + '(' + fn.parameters.map(param => param.getText(source)).join(', ') + ')',
        line: source.getLineAndCharacterOfPosition(statement.getStart(source)).line + 1,
        endLine: source.getLineAndCharacterOfPosition(statement.end).line + 1,
        defaultExport: modifiers.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword) });
    }
  }
  return functions;
}

export function inspectSourceContract(file: StudioProjectFile): { preview?: string; error?: string } {
  if (!file.content.trim()) return { error: '文件为空' };
  if (['typescript', 'javascript'].includes(file.language)) {
    const source = parseScript(file);
    const diagnostic = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics[0];
    const statement = source.statements.find(item => ts.isDeclarationStatement(item) || ts.isVariableStatement(item) || ts.isImportDeclaration(item) || ts.isExportDeclaration(item) || ts.isExportAssignment(item));
    const preview = exportedFunctions(source)[0]?.signature ?? statement?.getText(source).split('\n')[0];
    return { preview, error: diagnostic ? '源码语法错误：' + ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ') : preview ? undefined : '未识别到模块声明' };
  }
  const code = file.content.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*|\/\/[^\n]*/g, token => token.replace(/[^\n]/g, ' '));
  const symbol = /^\s*(?:(?:async\s+)?def|class|func|(?:pub\s+)?fn|impl|type|public)\s+\w+[^\n]*/m.exec(code) ?? /^\s*(?:from\s+\w+|import\s+\w+|\w+\s*=)[^\n]*/m.exec(code);
  let preview = symbol && file.content.slice(symbol.index, symbol.index + symbol[0].length).trim();
  if (file.language === 'python' && symbol && /^(?:async\s+)?(?:def|class)\s+/.test(symbol[0].trim())) {
    let depth = 0;
    let colon = -1;
    for (let index = symbol.index; index < code.length; index++) {
      const char = code[index];
      if ('([{'.includes(char)) depth++;
      if (')]}'.includes(char)) depth--;
      if (depth === 0 && char === ':') { colon = index; break; }
      if (depth === 0 && char === '\n' && code.slice(symbol.index, index).trim()) break;
    }
    if (colon < 0) return { preview: preview ?? undefined, error: '声明缺少完整的参数边界或冒号' };
    preview = file.content.slice(symbol.index, colon).trim();
  }
  const stack: string[] = [];
  const opening: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  for (const char of code) {
    if ('([{'.includes(char)) stack.push(char);
    if (opening[char] && stack.pop() !== opening[char]) return { error: '括号不匹配' };
  }
  return { preview: preview || undefined, error: stack.length ? '括号未闭合' : preview ? undefined : '未识别到模块声明' };
}
