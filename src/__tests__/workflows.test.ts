import {describe, it, expect} from 'vitest';
import {readdirSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';

/**
 * The shape of the GitHub workflows.
 *
 * Actions are pinned to a commit SHA with the tag in a trailing comment: a tag
 * can be moved to different code, a SHA cannot. Dependabot's github-actions
 * entry moves SHA and comment together in one grouped PR a week.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DIR = resolve(ROOT, '.github/workflows');
const files = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));
const read = (f: string) => readFileSync(resolve(DIR, f), 'utf8');

const usesLines = (src: string) =>
  src.split('\n').filter((l) => /^\s*(- )?uses:/.test(l) && !/uses:\s*(\.\/|docker:\/\/)/.test(l));
const PINNED = /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # \S+$/;

describe('workflows', () => {
  it.each(files)('%s pins every action to a commit SHA, with the ref in a comment', (f) => {
    const uses = usesLines(read(f));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l, l).toMatch(PINNED);
  });

  it.each(files)('%s gives the workflow token read access only', (f) => {
    expect(read(f)).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(read(f)).not.toMatch(/:\s*write\b/);
  });

  it('Dependabot keeps the pinned actions current', () => {
    const cfg = readFileSync(resolve(ROOT, '.github/dependabot.yml'), 'utf8');
    expect(cfg).toMatch(/package-ecosystem: "github-actions"\n\s+directory: "\/"\n\s+schedule:\n\s+interval: "weekly"/);
  });
});
