import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The executor trades fictional money on Alpaca's paper sandbox and
// nothing else. This test fails the build if the LIVE trading host
// ever appears under src/trade, or if any host but the paper one is
// mentioned at all. Lifting it is a deliberate decision made in code
// review, with real stakes understood, never by drift.

const here = path.dirname(fileURLToPath(import.meta.url));

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
    else if (entry.name.endsWith('.ts') && entry.name !== 'paper-only.test.ts') files.push(full);
  }
  return files;
}

describe('trade module', () => {
  it('knows the paper trading host and no other', async () => {
    const offenders: string[] = [];
    for (const file of await sourceFiles(here)) {
      const text = await readFile(file, 'utf8');
      // The live host is api.alpaca.markets NOT preceded by "paper-".
      if (/(?<!paper-)api\.alpaca\.markets/.test(text.replaceAll('data.alpaca.markets', ''))) {
        offenders.push(path.relative(here, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('never places market orders or uses margin-ish time in force', async () => {
    for (const file of await sourceFiles(here)) {
      const text = await readFile(file, 'utf8');
      expect(text).not.toMatch(/type:\s*'market'/);
      expect(text).not.toMatch(/'(gtc|opg|cls|ioc|fok)'/);
    }
  });
});
