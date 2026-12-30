import { safeText, safeLine } from './text.js';
import { MESSAGE_FORMAT } from '../core/message.js';

export const REPORT_KINDS = Object.freeze(['bug', 'feature']);
export const MAX_REPORT_TEXT = 4000;
const SUBJECT_SUMMARY_CODE_POINTS = 60;

function requiredLine(name, value) {
  const line = safeLine(value).trim();
  if (!line) throw new RangeError(`report ${name} is empty`);
  return line;
}

function firstCodePoints(text, count) {
  return [...text].slice(0, count).join('');
}

export function buildReport({ kind, text, app, appVersion, platform, os }) {
  if (!REPORT_KINDS.includes(kind)) throw new RangeError('unknown report kind');
  const trimmed = safeText(text).trim();
  if (!trimmed) throw new RangeError('report text is empty');
  const reportText = firstCodePoints(trimmed, MAX_REPORT_TEXT);
  const appLine = requiredLine('app', app);
  const versionLine = requiredLine('appVersion', appVersion);
  const platformLine = requiredLine('platform', platform);
  const osLine = requiredLine('os', os);
  const firstLine = reportText.split('\n').map((line) => line.trim()).find(Boolean);
  const summary = firstCodePoints(safeLine(firstLine), SUBJECT_SUMMARY_CODE_POINTS);
  return {
    subject: `[${appLine} ${versionLine}] ${kind}: ${summary}`,
    body: [
      `Kind: ${kind}`,
      `App: ${appLine}`,
      `Version: ${versionLine}`,
      `Message format: ${MESSAGE_FORMAT}`,
      `Platform: ${platformLine}`,
      `OS: ${osLine}`,
      '',
      reportText,
    ].join('\n'),
  };
}
