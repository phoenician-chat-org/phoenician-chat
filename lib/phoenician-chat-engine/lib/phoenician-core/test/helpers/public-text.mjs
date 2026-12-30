import { loadPrivateNames } from './private-names.mjs';
import { commentsOnly, hasCommentSyntax } from './source-comments.mjs';

const PUBLIC_REPOS = new Set(['phoenician', 'phoenician-chat']);
const WHOLE_TEXT_IS_PROSE = new Set(['md', 'txt', 'spthy', 'yml', 'yaml', 'properties', 'pro']);

const oneOf = (names) => `(?:${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
const startOf = (name) => (name.startsWith('.') ? String.raw`(?<![\w$)\]?])` : String.raw`(?<!\w)`);
const anywhere = (names) => new RegExp(names.map((name) => `${startOf(name)}${oneOf([name])}(?!\\w)`).join('|'), 'i');

function privateNameRules(names) {
  if (!names) return { all: [], prose: [] };
  const repo = oneOf(names.repos);
  const unpublished = oneOf(names.repos.filter((name) => !names.publicPackages.includes(name)));
  return {
    all: [
      ['private repo path', new RegExp(String.raw`(?<![\w-]|\w/|:/)${repo}/(?![),;])`, 'i')],
      ['private folder', anywhere(names.folders)],
      ['private file', anywhere(names.files)],
      ['private branch', new RegExp(String.raw`(?<![\w-])${oneOf(names.branchFolders)}(?=[\w<*{])`)],
    ],
    prose: [
      ['private repo name', new RegExp([
        String.raw`(?<![\w.])(?:\.\./)+${repo}(?![\w-]|/)`,
        String.raw`(?<![\w-]|\w/)${repo}[\`"'*_]* (?:repo|repository|checkout|clone)\b`,
        String.raw`\b(?:repo|repository) [\`"'*_]*${repo}(?![\w-])`,
        String.raw`(?<![\w-]|\w/)${unpublished}(?![\w-]|/|#\d)`,
      ].join('|'), 'i')],
    ],
  };
}

const PRIVATE_NAME_RULES = privateNameRules(loadPrivateNames());

const RULES_FOR_ALL_TEXT = [
  ...PRIVATE_NAME_RULES.all,
  ['repo issue', /(?<=(?<![\w./-]|\]\()_{0,3})(?!PKCS#)[a-z][\w-]*#[1-9]\d{0,4}(?![a-z0-9-])/i],
  ['drive path', /(?<![\w\\])[A-Za-z]:(?:\\{1,2}[\w.<%]|\/(?!\/)[\w.<%])|\/mnt\/[a-z]\//],
  ['SSH remote', /\bgit@[\w.-]+:|\bssh:\/\//],
];

const RULES_FOR_PROSE = [
  ...PRIVATE_NAME_RULES.prose,
  ['founder', /\bfounders?\b/i],
  ['plans/', /\bplans\//],
  ['**verify**', /\*\*verify\*\*/i],
  ['pull request', /\b(?:PRs?|pull requests?) #?\d+/i],
  ['plan id', /\b(?:[Pp]lan|[Ss]tep|[Dd]ecision)s? [A-Z]{1,2}\d{1,3}[a-z]?\b/],
  ['home folder', /(?<![\w.-])\/(?:(?:home|Users)\/[\w.-]+|[a-z]\/phoenician-chat(?![\w-]))/],
];

const BARE_ISSUE = /(?<![A-Za-z0-9/&#]|\]\(|PKCS ?)#([1-9]\d{0,4})(?![A-Za-z0-9-])/g;
const NAMES_A_COLOUR = /\b(?:colou?rs?|background|fill|stroke|border|outline|shadow|gr[ae]y)\b[^#]*$/i;
const REPEATED_DIGIT = /^(\d)\1\1$/;
const NAMES_AN_ISSUE = /(?:\(|\b(?:clos|fix|resolv|issue|see|ref|PR)\w* )$/i;

function bareIssue(line) {
  for (const { 0: match, 1: digits, index } of line.matchAll(BARE_ISSUE)) {
    const before = line.slice(0, index);
    const isColour = /^\d{3,4}$/.test(digits)
      && (NAMES_A_COLOUR.test(before) || (REPEATED_DIGIT.test(digits) && !NAMES_AN_ISSUE.test(before)));
    if (!isColour) return match;
  }
  return null;
}

const ORG_REPO = /\bphoenician-chat-org\/([\w.-]*\w)/g;
const LINK_TARGET = /\]\(\s*<?([^)\s>#?]+\.(?:md|spthy))(?=[)\s>#?])/g;
const WEB_ADDRESS = /\b[a-z][a-z+.-]*:\/\/[^\s)>\]"'`]+/gi;
const EMPHASIS = /(?<![\w*])(\*{1,3}|_{1,3})(?=[\w./`[])(.*?\S)\1(?![\w*])/g;
const NAMED_FILE = /(?<![\w.*/<>{}$@~-])((?:\.{0,2}\/)*(?:[\w.@-]+\/)*[\w-][\w.-]*\.(?:md|spthy))(?![\w-]|\.\w)/g;
const JSON_STRING = /"(?:\\.|[^"\\])*"(\s*:)?/g;

const extensionOf = (path) => /\.(\w+)$/.exec(path)?.[1].toLowerCase() ?? '';
const blank = (text) => text.replace(/[^\n]/g, ' ');

function normalizedPath(path) {
  const parts = [];
  for (const part of path.split('/')) {
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

function problemLines(text, matchIn) {
  return text.split('\n').flatMap((lineText, index) => {
    const match = matchIn(lineText);
    return match ? [{ line: index + 1, match }] : [];
  });
}

function jsonValuesOnly(text) {
  let values = '';
  let end = 0;
  for (const { 0: string, 1: isKey, index } of text.matchAll(JSON_STRING)) {
    values += blank(text.slice(end, index));
    values += isKey ? blank(string) : string.replace(/\\[bfnrt]/g, '  ');
    end = index + string.length;
  }
  return values + blank(text.slice(end));
}

function proseOf({ path, text }) {
  const extension = extensionOf(path);
  if (WHOLE_TEXT_IS_PROSE.has(extension)) return text;
  if (extension === 'json') return jsonValuesOnly(text);
  return hasCommentSyntax(extension) ? commentsOnly(text, extension) : '';
}

function missingFile(line, folder, paths) {
  const local = line.replace(WEB_ADDRESS, '');
  const inFolder = (target) => normalizedPath(`${folder}/${target}`);
  const deadLink = [...local.matchAll(LINK_TARGET)].find(([, target]) => !paths.includes(inFolder(target)));
  if (deadLink) return deadLink[1];
  const prose = local.replace(LINK_TARGET, '](').replace(EMPHASIS, '$2');
  const deadName = [...prose.matchAll(NAMED_FILE)].find(([, name]) => {
    const target = normalizedPath(name);
    return !paths.includes(inFolder(name))
      && (target.startsWith('..') || !paths.some((path) => path === target || path.endsWith(`/${target}`)));
  });
  return deadName?.[1];
}

function privateOrgRepo(line) {
  return [...line.matchAll(ORG_REPO)].find(([, repo]) => !PUBLIC_REPOS.has(repo.replace(/\.git$/, '')))?.[0];
}

function readProse(file, report) {
  try {
    return proseOf(file);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const match = file.text.split('\n')[error.line - 1].trim();
    report(`unreadable comments: ${error.reason}`, [{ line: error.line, match }]);
    return '';
  }
}

function fileProblems(file, paths) {
  const { path, text } = file;
  const problems = [];
  const report = (rule, found) => problems.push(...found.map(({ line, match }) => ({ path, line, rule, match })));
  const reportPattern = (rule, pattern, source) => report(rule, problemLines(source, (line) => pattern.exec(line)?.[0]));

  for (const [rule, pattern] of RULES_FOR_ALL_TEXT) reportPattern(rule, pattern, text);
  report('private org repo', problemLines(text, privateOrgRepo));
  report('carriage return', problemLines(text, (line) => (line.includes('\r') ? '\r' : null)).slice(0, 1));

  const prose = readProse(file, report);
  for (const [rule, pattern] of RULES_FOR_PROSE) reportPattern(rule, pattern, prose);
  report('issue number', problemLines(prose, bareIssue));
  const folder = path.split('/').slice(0, -1).join('/');
  report('missing file', problemLines(prose, (line) => missingFile(line, folder, paths)));
  return problems.sort((a, b) => a.line - b.line);
}

export function publicTextProblems(files, { exempt = [] } = {}) {
  const paths = files.map(({ path }) => path);
  const stale = exempt.filter((path) => !paths.includes(path));
  return [
    ...stale.map((path) => ({ path, line: 0, rule: 'stale exemption', match: path })),
    ...files.filter(({ path }) => !exempt.includes(path)).flatMap((file) => fileProblems(file, paths)),
  ];
}
