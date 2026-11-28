// The "Recent days" section of README.md: the last 14 days of logs, newest first.
// It lives between two HTML comment markers, and only that part of the README is ever rewritten.

import fs from 'node:fs/promises';
import path from 'node:path';
import { addDays, isDateString } from './time.mjs';

export const START = '<!-- recent-days:start -->';
export const END = '<!-- recent-days:end -->';

export const logPath = (date) => `logs/${date.slice(0, 4)}/${date.slice(5, 7)}/${date}.md`;

// The **Summary:** line of a log (already Markdown-escaped when the log was written).
export function summaryOf(markdown) {
  const m = /^\*\*Summary:\*\* (.+)$/m.exec(String(markdown ?? ''));
  return m ? m[1].trim() : '';
}

// Every log file under logs/ -> [{ date, file, summary }], newest first.
export async function listLogs(appDir) {
  const out = [];
  const root = path.join(appDir, 'logs');
  let years = [];
  try { years = await fs.readdir(root); } catch { return out; }
  for (const y of years.filter((d) => /^\d{4}$/.test(d))) {
    let months = [];
    try { months = await fs.readdir(path.join(root, y)); } catch { continue; }
    for (const m of months.filter((d) => /^\d{2}$/.test(d))) {
      let files = [];
      try { files = await fs.readdir(path.join(root, y, m)); } catch { continue; }
      for (const f of files) {
        const date = f.replace(/\.md$/, '');
        if (!f.endsWith('.md') || !isDateString(date) || logPath(date) !== `logs/${y}/${m}/${f}`) continue;
        const text = await fs.readFile(path.join(root, y, m, f), 'utf8');
        out.push({ date, file: logPath(date), summary: summaryOf(text) });
      }
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

// The section body for the 14 days ending `today` (inclusive).
export function renderRecentDays(logs, today, days = 14) {
  const oldest = addDays(today, -(days - 1));
  const recent = logs.filter((l) => l.date >= oldest && l.date <= today).sort((a, b) => b.date.localeCompare(a.date));
  const lines = [START, ''];
  if (!recent.length) lines.push(`_No logs in the last ${days} days. That usually means every day had real activity elsewhere._`);
  for (const l of recent) lines.push(`- [${l.date}](${l.file}): ${l.summary || 'log'}`);
  lines.push('', END);
  return lines.join('\n');
}

// Swap the section into the README text. Refuses (throws) if the markers are missing or out of
// order, rather than guessing where the section should go.
export function updateReadme(readme, section) {
  const text = String(readme ?? '');
  const a = text.indexOf(START);
  const b = text.indexOf(END);
  if (a === -1 || b === -1 || b < a || text.indexOf(START, a + 1) !== -1 || text.indexOf(END, b + 1) !== -1) {
    throw new Error(`README.md needs exactly one "${START}" ... "${END}" block for the Recent days list.`);
  }
  return text.slice(0, a) + section + text.slice(b + END.length);
}
