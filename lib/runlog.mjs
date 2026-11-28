// data/runs.jsonl: one short JSON line per real run (never for --dry-run or --status), capped so
// it can't grow forever. data/state.json: the little memory local sources need between runs.
// Both are git-ignored, written atomically, and passed through redact() first.

import fs from 'node:fs/promises';
import path from 'node:path';
import { redact } from './token.mjs';

export const RUN_LOG_CAP = 200;

async function writeAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, text);
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

export async function readRuns(file) {
  let text = '';
  try { text = await fs.readFile(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip a damaged line */ }
  }
  return out;
}

export async function appendRun(file, entry, { secrets = [], cap = RUN_LOG_CAP } = {}) {
  const runs = await readRuns(file);
  runs.push(entry);
  const lines = runs.slice(-cap).map((r) => redact(JSON.stringify(r), secrets));
  await writeAtomic(file, `${lines.join('\n')}\n`);
}

export async function readState(file) {
  try {
    const v = JSON.parse(await fs.readFile(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export const writeState = (file, state) => writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
