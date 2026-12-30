const LANGUAGE_OF = {
  js: 'js', mjs: 'js', cjs: 'js', kt: 'kotlin', kts: 'kotlin', java: 'java',
  c: 'c', h: 'c', sh: 'sh', css: 'css', xml: 'xml', html: 'html',
};

const REGEX_MAY_FOLLOW_WORD = new Set([
  'return', 'typeof', 'case', 'in', 'delete', 'void', 'throw', 'new', 'do', 'else',
  'instanceof', 'default', 'extends',
]);
const SLASH_IS_UNCLEAR_AFTER_WORD = new Set(['of', 'yield', 'await', 'break', 'continue', 'debugger']);
const UNCLEAR_SLASH = {
  afterBrace: 'Slash after a closing brace: a regex or a division',
  afterWord: 'Slash after a word that may be a name: a regex or a division',
  afterNumber: 'Slash after a number that ends in a dot',
  afterIncrement: 'Slash after an increment: a regex or a division',
};
const REGEX_MAY_FOLLOW_PARENTHESES_OF = new Set(['if', 'while', 'for', 'with']);
const JAVA_ESCAPED_SYNTAX = /\\u+00(?:0a|0d|22|27|2a|2f|5c)/i;
const RAW_HTML_ELEMENTS = /^<(script|style|textarea|title|pre|noscript|iframe|xmp|noembed|noframes)(?=[\s/>])/i;
const LINE_BREAK = /[\n\r\u2028\u2029]/;

class SourceReader {
  constructor(text) {
    this.text = text;
    this.at = 0;
    this.segments = [];
    this.codeStart = 0;
  }

  get done() { return this.at >= this.text.length; }
  startsWith(prefix) { return this.text.startsWith(prefix, this.at); }

  match(pattern) {
    pattern.lastIndex = this.at;
    return pattern.exec(this.text);
  }

  fail(reason) {
    const line = this.text.slice(0, this.at).split('\n').length;
    throw Object.assign(new SyntaxError(`${reason} at line ${line}`), { reason, line });
  }

  closeCode() {
    if (this.codeStart < this.at) {
      this.segments.push({ kind: 'code', start: this.codeStart, end: this.at });
    }
  }

  take(kind, end) {
    this.closeCode();
    this.segments.push({ kind, start: this.at, end });
    this.at = end;
    this.codeStart = end;
  }

  takeMatch(kind, pattern, reason) {
    const found = this.match(pattern);
    if (!found) this.fail(reason);
    this.take(kind, this.at + found[0].length);
    return found[0];
  }

  finish() {
    this.closeCode();
    return this.segments;
  }
}

const BLOCK_COMMENT = /\/\*[^]*?\*\//y;
const LINE_COMMENT = /\/\/[^\n\r]*/y;
const SPLICED_LINE_COMMENT = /\/\/(?:\\[ \t]*\r?\n|[^\n\r])*/y;
const DOUBLE_QUOTED = /"(?:\\(?:\r\n|[^])|[^"\\\n\r])*"/y;
const SINGLE_QUOTED = /'(?:\\(?:\r\n|[^])|[^'\\\n\r])*'/y;
const SHEBANG = /#![^\n\r]*/y;

function takeShebang(reader) {
  if (reader.startsWith('#!')) reader.takeMatch('literal', SHEBANG);
}

function takeLineComment(reader, pattern = LINE_COMMENT) {
  const comment = reader.takeMatch('comment', pattern);
  if (/[\u2028\u2029]/.test(comment) || /^\r(?!\n)/.test(reader.text.slice(reader.at, reader.at + 2))) {
    reader.fail('Unusual line ending in a comment');
  }
}

function takeSlashComment(reader, linePattern) {
  if (reader.startsWith('/*')) {
    reader.takeMatch('comment', BLOCK_COMMENT, 'Unterminated comment');
    return true;
  }
  if (linePattern && reader.startsWith('//')) {
    takeLineComment(reader, linePattern);
    return true;
  }
  return false;
}

function takeQuoted(reader) {
  if (reader.startsWith('"')) reader.takeMatch('literal', DOUBLE_QUOTED, 'Unterminated string');
  else if (reader.startsWith("'")) reader.takeMatch('literal', SINGLE_QUOTED, 'Unterminated string');
  else return false;
  return true;
}

const SPLIT_COMMENT_MARK = /[/*](?:\\[ \t]*\r?\n)+[/*]/;
const INCLUDE_WITH_COMMENT_MARK = /^[ \t]*#[ \t]*include[ \t]*<[^>\n]*\/[/*]/m;

function refuseUnusualC(reader) {
  if (reader.text.includes('??/')) reader.fail('Trigraph');
  if (SPLIT_COMMENT_MARK.test(reader.text)) reader.fail('Comment mark split over lines');
  if (INCLUDE_WITH_COMMENT_MARK.test(reader.text)) reader.fail('Comment mark in an include');
}

function scanC(reader) {
  refuseUnusualC(reader);
  while (!reader.done) {
    const wordBefore = /[\w.]*$/.exec(reader.text.slice(Math.max(0, reader.at - 80), reader.at))[0];
    if (reader.startsWith("'") && /^\.?\d/.test(wordBefore)) reader.fail('Quote inside a number');
    if (reader.startsWith('"') && /^(?:u8|[uUL])?R$/.test(wordBefore)) reader.fail('Raw string');
    const comment = reader.startsWith('//') && reader.match(SPLICED_LINE_COMMENT)[0];
    if (comment && /\\[ \t]+\r?(?:\n|$)/.test(comment)) reader.fail('Spaces after a backslash in a comment');
    if (!takeSlashComment(reader, SPLICED_LINE_COMMENT) && !takeQuoted(reader)) reader.at++;
  }
}

function scanJava(reader) {
  if (JAVA_ESCAPED_SYNTAX.test(reader.text)) reader.fail('Escaped Java syntax');
  while (!reader.done) {
    if (takeSlashComment(reader, LINE_COMMENT)) continue;
    if (reader.startsWith('"""')) {
      reader.takeMatch('literal', /"""(?:\\[^]|[^\\])*?"""/y, 'Unterminated text block');
    } else if (!takeQuoted(reader)) reader.at++;
  }
}

const ESCAPED_CSS_FUNCTION = /\\[^](?:[\w-]|\\[^]|(?<=\\[\da-f]{1,6})\s)*\(/iy;

function scanCss(reader) {
  if (reader.text.includes('\f')) reader.fail('Form feed');
  while (!reader.done) {
    if (takeSlashComment(reader) || takeQuoted(reader)) continue;
    if (reader.startsWith('\\')) {
      if (reader.match(ESCAPED_CSS_FUNCTION)) reader.fail('Escape in a function name');
      reader.take('literal', reader.at + 2);
    } else if (reader.match(/(?<![\w-])url\(\s*(?!["'\s])/iy)) {
      reader.takeMatch('literal', /url\((?:\\[^]|[^\\)])*\)/iy, 'Unterminated url');
    } else reader.at++;
  }
}

const TEMPLATE_PART = /(?:\\[^]|\$(?!\{)|[^\\`$])*(?:`|\$\{)/y;
const REGEX_LITERAL = /\/(?:\\[^\n\r]|\[(?:\\[^\n\r]|[^\]\\\n\r])*\]|[^\\/[\n\r])+\/[\p{ID_Continue}$]*/uy;
const JS_WORD = /[\p{ID_Continue}$#\u200c\u200d]+/uy;
const JS_NUMBER = /0x[\da-f_]+n?|0b[01_]+n?|0o[0-7_]+n?|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[+-]?[\d_]+)?n?/iy;

function scanJs(reader) {
  const braces = [];
  const parentheses = [];
  let slashStarts = 'regex';
  let word = '';
  let afterDot = false;
  let startsLine = true;

  const takeTemplatePart = () => {
    const part = reader.takeMatch('literal', TEMPLATE_PART, 'Unterminated template');
    if (part.endsWith('${')) braces.push('template');
    slashStarts = part.endsWith('${') ? 'regex' : 'division';
  };

  takeShebang(reader);
  while (!reader.done) {
    const char = reader.text[reader.at];
    if (/\s/.test(char)) {
      startsLine ||= LINE_BREAK.test(char);
      reader.at++;
      continue;
    }
    const commentStart = reader.at;
    if (takeSlashComment(reader, LINE_COMMENT)) {
      startsLine ||= LINE_BREAK.test(reader.text.slice(commentStart, reader.at));
      continue;
    }
    if (reader.startsWith('<!--') || (startsLine && reader.startsWith('-->'))) reader.fail('HTML comment in a script');
    if (char === '\\') reader.fail('Escape in a name');

    const previousWord = word;
    const previousAfterDot = afterDot;
    const previousSlashStarts = slashStarts;
    const followsLineBreak = startsLine;
    startsLine = false;
    word = '';
    afterDot = char === '.';

    if (takeQuoted(reader)) slashStarts = 'division';
    else if (char === '`') {
      reader.take('literal', reader.at + 1);
      takeTemplatePart();
    } else if (char === '/') {
      if (UNCLEAR_SLASH[slashStarts]) reader.fail(UNCLEAR_SLASH[slashStarts]);
      if (slashStarts === 'regex') {
        const regex = reader.takeMatch('literal', REGEX_LITERAL, 'Unterminated regex');
        if (/v[a-z]*$/.test(regex.slice(regex.lastIndexOf('/')))) reader.fail('Regex with the v flag');
        slashStarts = 'division';
      } else {
        reader.at++;
        slashStarts = 'regex';
      }
    } else if (reader.startsWith('...')) {
      reader.at += 3;
      afterDot = false;
      slashStarts = 'regex';
    } else if (reader.match(JS_NUMBER)) {
      const number = reader.match(JS_NUMBER)[0];
      if (/^0[\d_]+\./.test(number)) reader.fail('Dot after a number that starts with zero');
      reader.at += number.length;
      afterDot = false;
      slashStarts = number.endsWith('.') ? 'afterNumber' : 'division';
    } else if (reader.match(JS_WORD)) {
      const name = reader.match(JS_WORD)[0];
      reader.at += name.length;
      afterDot = previousAfterDot;
      word = name === 'await' && previousWord === 'for' && !afterDot ? 'for' : name;
      if (afterDot) slashStarts = 'division';
      else if (SLASH_IS_UNCLEAR_AFTER_WORD.has(name)) slashStarts = 'afterWord';
      else slashStarts = REGEX_MAY_FOLLOW_WORD.has(name) ? 'regex' : 'division';
    } else if (reader.startsWith('++') || reader.startsWith('--')) {
      reader.at += 2;
      slashStarts = previousSlashStarts === 'division' && !followsLineBreak ? 'division' : 'afterIncrement';
    } else {
      reader.at++;
      slashStarts = 'regex';
      if (char === '(') {
        parentheses.push(!previousAfterDot && REGEX_MAY_FOLLOW_PARENTHESES_OF.has(previousWord));
      } else if (char === ')') {
        if (!parentheses.length) reader.fail('Unmatched closing parenthesis');
        slashStarts = parentheses.pop() ? 'regex' : 'division';
      } else if (char === ']') slashStarts = 'division';
      else if (char === '{') braces.push('code');
      else if (char === '}') {
        const opened = braces.pop();
        if (!opened) reader.fail('Unmatched closing brace');
        slashStarts = 'afterBrace';
        if (opened === 'template') takeTemplatePart();
      }
    }
  }
  if (braces.length || parentheses.length) reader.fail('Unclosed bracket');
}

const KOTLIN_STRING_PART = /(?:\\[^\n\r]|\$(?!\{)|[^\\"$\n\r])*(?:"|\$\{)/y;
const KOTLIN_RAW_STRING_PART = /(?:\$(?!\{)|"(?!"")|[^"$])*(?:"{3,}|\$\{)/y;

function kotlinCommentEnd(reader) {
  let depth = 0;
  const marks = /\/\*|\*\//g;
  marks.lastIndex = reader.at;
  for (let mark = marks.exec(reader.text); mark; mark = marks.exec(reader.text)) {
    depth += mark[0] === '/*' ? 1 : -1;
    if (depth === 0) return marks.lastIndex;
  }
  return reader.fail('Unterminated comment');
}

function scanKotlin(reader) {
  const braces = [];
  const takeStringPart = (pattern) => {
    const part = reader.takeMatch('literal', pattern, 'Unterminated string');
    if (part.includes('$`')) reader.fail('Quoted name in a string');
    if (part.endsWith('${')) braces.push(pattern);
  };

  takeShebang(reader);
  while (!reader.done) {
    const char = reader.text[reader.at];
    if (reader.startsWith('/*')) reader.take('comment', kotlinCommentEnd(reader));
    else if (reader.startsWith('//')) takeLineComment(reader);
    else if (reader.startsWith('$"')) reader.fail('String with its own interpolation mark');
    else if (reader.startsWith('"""')) {
      reader.take('literal', reader.at + 3);
      takeStringPart(KOTLIN_RAW_STRING_PART);
    } else if (char === '"') {
      reader.take('literal', reader.at + 1);
      takeStringPart(KOTLIN_STRING_PART);
    } else if (char === "'") reader.takeMatch('literal', SINGLE_QUOTED, 'Unterminated character');
    else if (char === '`') reader.takeMatch('literal', /`[^`\n\r]+`/y, 'Unterminated name');
    else {
      reader.at++;
      if (char === '{') braces.push(null);
      if (char === '}') {
        if (!braces.length) reader.fail('Unmatched closing brace');
        const interruptedString = braces.pop();
        if (interruptedString) takeStringPart(interruptedString);
      }
    }
  }
  if (braces.length) reader.fail('Unclosed brace');
}

const HEREDOC_START = /<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\[^\n]|[^\s'"\\`$;&|<>()])+)(?=[\s;&|<>()]|$)/y;
const UNCLOSED_SUBSCRIPT = /\w\[[^\]\n]*$/;
const PLAIN_SHELL = /^#![^\n]*\b(?:sh|dash)\b/;
const GROUPING_CONTEXTS = new Set(['(', '"', '${']);

function heredocEnd(reader, start, { delimiter, indented, quoted, substituted }) {
  let continuedText = null;
  for (let at = start; at < reader.text.length;) {
    const newline = reader.text.indexOf('\n', at);
    const lineEnd = newline < 0 ? reader.text.length : newline;
    const rawLine = reader.text.slice(at, lineEnd);
    const line = indented ? rawLine.replace(/^\t+/, '') : rawLine;
    const joined = (continuedText ?? '') + line;
    if (continuedText !== null && (line === delimiter || joined === delimiter)) {
      reader.fail('Heredoc end after a continued line');
    }
    if (line === delimiter) return lineEnd;
    if (substituted && line.startsWith(delimiter) && /^\s*\)/.test(line.slice(delimiter.length))) {
      reader.fail('Heredoc end before a parenthesis');
    }
    const continues = !quoted && /\\*$/.exec(line)[0].length % 2 === 1;
    continuedText = continues ? joined.slice(0, -1) : null;
    at = lineEnd + 1;
  }
  return reader.fail('Unterminated heredoc');
}

function takeHeredocBodies(reader, heredocs) {
  let end = reader.at - 1;
  for (const heredoc of heredocs) end = heredocEnd(reader, end + 1, heredoc);
  reader.take('literal', end);
}

function takeShellSingleQuoted(reader) {
  const [beforeDollar, before] = [reader.text[reader.at - 2], reader.text[reader.at - 1]];
  const ansi = before === '$';
  if (ansi && /[\\$]/.test(beforeDollar ?? '')) reader.fail('Quote after an escaped or doubled dollar');
  const quoted = reader.takeMatch('literal', ansi ? /'(?:\\[^]|[^'\\])*'/y : /'[^']*'/y, 'Unterminated string');
  if (ansi && quoted.includes("\\'") && PLAIN_SHELL.test(reader.text)) reader.fail('Escaped quote that sh reads differently');
  return quoted;
}

function scanSh(reader) {
  const contexts = [];
  let heredocs = [];
  let wordStart = 'yes';

  const innermostCommand = () => contexts.findLast((context) => !GROUPING_CONTEXTS.has(context));
  const refuseHeredocBefore = (text) => {
    if (heredocs.length && text.includes('\n')) reader.fail('Line break in quotes after a heredoc starts');
  };
  const refuseInSubscript = () => {
    const lineStart = reader.text.lastIndexOf('\n', reader.at - 1) + 1;
    if (UNCLOSED_SUBSCRIPT.test(reader.text.slice(lineStart, reader.at))) reader.fail('Mark that may be in a subscript');
  };
  const takeBackticks = () => {
    refuseHeredocBefore(reader.takeMatch('literal', /`[^`"'#\\]*`/y, 'Backticks with quotes or marks inside'));
  };

  if (reader.text.includes('\r')) reader.fail('Carriage return');
  takeShebang(reader);
  while (!reader.done) {
    const char = reader.text[reader.at];
    const context = contexts.at(-1);
    const inQuotes = context === '"';
    const inParameter = context === '${';
    const inArithmetic = /^\$?\(\($/.test(innermostCommand() ?? '');

    if (char === '\\') {
      const continuation = reader.startsWith('\\\n');
      if (!continuation) wordStart = 'no';
      if (continuation && !inQuotes && !inParameter) reader.at += 2;
      else reader.take('literal', Math.min(reader.at + 2, reader.text.length));
    } else if (reader.startsWith('$((')) {
      reader.take('literal', reader.at + 3);
      contexts.push('$((');
    } else if (reader.startsWith('$(')) {
      reader.take('literal', reader.at + 2);
      contexts.push('$(');
      wordStart = 'unclear';
    } else if (reader.startsWith('${')) {
      if (reader.match(/\$\{[\s|]/y)) reader.fail('Command in a parameter expansion');
      reader.take('literal', reader.at + (reader.startsWith('${#') ? 3 : 2));
      contexts.push('${');
    } else if (char === '"') {
      reader.take('literal', reader.at + 1);
      if (inQuotes) contexts.pop();
      else contexts.push('"');
      wordStart = 'no';
    } else if (inQuotes) {
      refuseHeredocBefore(char);
      if (char === '`') takeBackticks();
      else reader.take('literal', reader.at + 1);
    } else if (char === "'") {
      if (inParameter && contexts.includes('"')) reader.fail('Single quote in a quoted parameter');
      refuseHeredocBefore(takeShellSingleQuoted(reader));
      wordStart = 'no';
    } else if (inParameter) {
      refuseHeredocBefore(char);
      if (char === '`') reader.fail('Backticks in a parameter expansion');
      reader.take('literal', reader.at + 1);
      if (char === '}') {
        contexts.pop();
        wordStart = 'no';
      }
    } else if (reader.startsWith('$[')) reader.fail('Old arithmetic expansion');
    else if (/^\$?\(\($/.test(context) && char === ')') {
      if (!reader.startsWith('))')) reader.fail('Double parenthesis that may open a subshell');
      reader.at += 2;
      wordStart = contexts.pop() === '((' ? 'unclear' : 'no';
    } else if (char === '`') {
      takeBackticks();
      wordStart = 'no';
    } else if (char === '#' && wordStart !== 'no' && !inArithmetic) {
      if (wordStart === 'unclear') reader.fail('Mark that may be part of a word');
      if (/^(?:\[\[|glob)$/.test(innermostCommand() ?? '')) reader.fail('Mark that may be part of a pattern');
      refuseInSubscript();
      reader.takeMatch('comment', /#[^\n]*/y);
    } else if (char === '\n') {
      reader.at++;
      wordStart = 'yes';
      if (heredocs.some(({ depth }) => depth !== contexts.length)) reader.fail('Bracket opened after a heredoc starts');
      if (heredocs.length) takeHeredocBodies(reader, heredocs);
      heredocs = [];
    } else if (reader.startsWith('<<<')) {
      reader.at += 3;
      wordStart = 'unclear';
    } else if (reader.startsWith('<<') && !inArithmetic) {
      const start = reader.match(HEREDOC_START);
      if (!start) reader.fail('Unreadable heredoc');
      refuseInSubscript();
      heredocs.push({
        indented: start[1] === '-',
        delimiter: start[2].replace(/["'\\]/g, ''),
        quoted: /["'\\]/.test(start[2]),
        substituted: contexts.includes('$('),
        depth: contexts.length,
      });
      reader.take('literal', reader.at + start[0].length);
      wordStart = 'no';
    } else if (wordStart !== 'no' && reader.match(/\[\[(?=\s)/y)) {
      reader.at += 2;
      contexts.push('[[');
      wordStart = 'no';
    } else if (context === '[[' && wordStart === 'yes' && reader.match(/\]\](?=[\s;&|)]|$)/y)) {
      reader.at += 2;
      contexts.pop();
      wordStart = 'no';
    } else {
      if (wordStart !== 'no' && contexts.includes('$(') && reader.match(/case\s/y)) reader.fail('Case inside a command substitution');
      const opensPattern = char === '(' && !inArithmetic && /[@?*+!]/.test(reader.text[reader.at - 1] ?? '');
      reader.at++;
      if (/[ \t;&|]/.test(char)) wordStart = 'yes';
      else wordStart = /[\s()<>]/.test(char) ? 'unclear' : 'no';
      if (char === '(') {
        const arithmeticCommand = reader.startsWith('(') && !inArithmetic && !opensPattern;
        if (arithmeticCommand) {
          reader.at++;
          contexts.push('((');
        } else contexts.push(opensPattern ? 'glob' : '(');
      }
      if (char === ')' && /^(?:\(|\$\(|glob)$/.test(context)) {
        contexts.pop();
        if (heredocs.some(({ depth }) => depth > contexts.length)) reader.fail('Bracket closed before a heredoc body');
        wordStart = context === '$(' ? 'no' : 'unclear';
      }
    }
  }
  if (contexts.length || heredocs.length) reader.fail('Unclosed quote, bracket or heredoc');
}

function takeAttributeValue(reader) {
  if (!reader.match(/["']/y)) return false;
  reader.takeMatch('literal', /"[^"]*"|'[^']*'/y, 'Unterminated attribute');
  return true;
}

function takeDeclaration(reader) {
  if (!reader.match(/<!doctype[^[>]*>/iy)) reader.fail('Unreadable declaration');
  while (!reader.startsWith('>')) if (!takeAttributeValue(reader)) reader.at++;
  reader.at++;
}

function takeTag(reader) {
  while (!reader.done && !reader.startsWith('>')) {
    const quotedValueStart = reader.match(/=\s*(?=["'])/y);
    const plainValue = reader.match(/=\s*[^\s"'`=<>][^\s"'`<>]*/y);
    if (quotedValueStart) {
      reader.at += quotedValueStart[0].length;
      takeAttributeValue(reader);
    } else if (plainValue) reader.at += plainValue[0].length;
    else if (reader.match(/["'`]|=\s*[=<`]/y)) reader.fail('Unusual attribute');
    else reader.at++;
  }
  if (reader.done) reader.fail('Unterminated tag');
  reader.at++;
}

function takeRawElement(reader, name) {
  const content = reader.takeMatch('literal', new RegExp(`[^]*?</${name}(?=[\\s/>])`, 'iy'), 'Unterminated element');
  if (/<!--[^]*<script/i.test(content)) reader.fail('Script inside a comment in a script');
}

function scanMarkup(reader, isHtml) {
  const tagStart = isHtml ? /<\/?[a-z]/iy : /<\/?[a-z_:\u0080-\uffff]/iy;
  while (!reader.done) {
    if (reader.startsWith('<!--')) {
      const comment = reader.takeMatch('comment', /<!--[^]*?-->/y, 'Unterminated comment');
      if (/^<!---?>|--!>/.test(comment)) reader.fail('Comment that parsers end early');
    } else if (!isHtml && reader.startsWith('<![CDATA[')) {
      reader.takeMatch('literal', /<!\[CDATA\[[^]*?\]\]>/y, 'Unterminated CDATA');
    } else if (!isHtml && reader.startsWith('<?')) {
      reader.takeMatch('literal', /<\?[^]*?\?>/y, 'Unterminated instruction');
    } else if (reader.startsWith('<!')) takeDeclaration(reader);
    else if (reader.match(tagStart)) {
      const rawElement = isHtml && RAW_HTML_ELEMENTS.exec(reader.text.slice(reader.at, reader.at + 12));
      if (isHtml && reader.match(/<plaintext/iy)) reader.fail('Text without an end');
      takeTag(reader);
      if (rawElement) takeRawElement(reader, rawElement[1]);
    } else if (reader.startsWith('<')) {
      if (!isHtml || reader.match(/<[/?]/y)) reader.fail('Unreadable markup');
      reader.take('literal', reader.at + 1);
    } else {
      reader.at += reader.match(/\s*/y)[0].length;
      const words = reader.match(/[^\s<]+(?:\s+[^\s<]+)*/y);
      if (words) reader.take('literal', reader.at + words[0].length);
    }
  }
}

const SCANNERS = {
  js: scanJs,
  kotlin: scanKotlin,
  java: scanJava,
  c: scanC,
  sh: scanSh,
  css: scanCss,
  xml: (reader) => scanMarkup(reader, false),
  html: (reader) => scanMarkup(reader, true),
};

function languageOf(extension) {
  const name = extension.replace(/^\./, '').toLowerCase();
  return Object.hasOwn(LANGUAGE_OF, name) ? LANGUAGE_OF[name] : null;
}

function scan(text, extension) {
  const language = languageOf(extension);
  if (!language) throw new TypeError(`No comment syntax known for ${JSON.stringify(extension)}`);
  const reader = new SourceReader(text);
  SCANNERS[language](reader);
  return reader.finish();
}

export function hasCommentSyntax(extension) {
  return languageOf(extension) !== null;
}

export function commentsOnly(text, extension) {
  return scan(text, extension)
    .map(({ kind, start, end }) => {
      const part = text.slice(start, end);
      return kind === 'comment' ? part : part.replace(/[^\n]/g, ' ');
    })
    .join('');
}

class StrippedLines {
  constructor(isMarkup) {
    this.isMarkup = isMarkup;
    this.output = '';
    this.line = '';
    this.literalEnd = 0;
    this.previousLineContinues = false;
    this.skipSpaces = false;
  }

  addCode(code) {
    const text = this.skipSpaces ? code.replace(/^[ \t]+/, '') : code;
    if (text) this.skipSpaces = false;
    const lines = text.split(/(?<=\n)/);
    for (const line of lines) {
      this.line += line;
      if (line.endsWith('\n')) this.endLine();
    }
  }

  addLiteral(literal) {
    this.skipSpaces = false;
    this.line += literal;
    this.literalEnd = this.line.length;
  }

  trimLine() {
    this.line = this.line.slice(0, this.literalEnd) + this.line.slice(this.literalEnd).replace(/[ \t]+$/, '');
  }

  endLine() {
    const ending = /\r?\n$/.exec(this.line)?.[0] ?? '';
    this.line = this.line.slice(0, this.line.length - ending.length);
    this.trimLine();
    if (this.line || this.previousLineContinues) this.output += this.line + ending;
    this.previousLineContinues = this.line.endsWith('\\');
    this.line = '';
    this.literalEnd = 0;
    this.skipSpaces = false;
  }

  removeComment(comment, following) {
    const code = this.line.slice(this.literalEnd);
    const startsLine = !this.literalEnd && !code.trim();
    const endsLine = /^[ \t]*(?:\r?\n|$)/.test(following);
    if (endsLine) return;
    if (startsLine || (this.isMarkup && /[ \t]$/.test(code))) this.skipSpaces = true;
    else if (this.isMarkup) return;
    else if (LINE_BREAK.test(comment)) this.addLiteral('/*\n*/');
    else if (/^[)\]},;]/.test(following)) this.trimLine();
    else if (/[ \t([{,;]$/.test(code)) this.skipSpaces = true;
    else if (!/^[ \t]/.test(following)) this.addLiteral('/**/');
  }

  finish() {
    if (this.line) this.endLine();
    return this.output;
  }
}

export function stripComments(text, extension) {
  const lines = new StrippedLines(/^(?:xml|html)$/.test(languageOf(extension)));
  for (const { kind, start, end } of scan(text, extension)) {
    const part = text.slice(start, end);
    if (kind === 'comment') lines.removeComment(part, text.slice(end));
    else if (kind === 'literal') lines.addLiteral(part);
    else lines.addCode(part);
  }
  return lines.finish();
}
