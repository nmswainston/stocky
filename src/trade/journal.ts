// Append-only trade journal: one JSON line per event, so every
// decision and submission is reconstructable after the fact. Nothing
// here is ever rewritten.

import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export interface JournalEntry {
  at: string;
  kind: 'plan' | 'submit' | 'error';
  [key: string]: unknown;
}

export async function appendJournal(directory: string, entry: JournalEntry): Promise<void> {
  await mkdir(directory, { recursive: true });
  await appendFile(path.join(directory, 'journal.jsonl'), `${JSON.stringify(entry)}\n`);
}
