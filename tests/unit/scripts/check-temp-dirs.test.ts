import { describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listTempEntries, main, newTempEntries } from '../../../scripts/check-temp-dirs';
import { tempDir } from '../../helpers/tmp';

describe('check-temp-dirs', () => {
  test('lists only vec-* entries, sorted', async () => {
    await using tmp = await tempDir('vector-temp-guard-');
    for (const name of ['vec-b', 'other', 'vec-a', 'vector-1000']) {
      mkdirSync(join(tmp.path, name));
    }
    writeFileSync(join(tmp.path, 'vec-file'), '');

    expect(listTempEntries(tmp.path)).toEqual(['vec-a', 'vec-b', 'vec-file']);
  });

  test('new entries are the ones missing from the snapshot, whatever the counts', () => {
    expect(newTempEntries(['vec-a', 'vec-b'], ['vec-a', 'vec-b'])).toEqual([]);
    expect(newTempEntries(['vec-a'], ['vec-a', 'vec-b'])).toEqual(['vec-b']);
    // An entry removed while another was added is still a leak, though the count did not grow.
    expect(newTempEntries(['vec-a'], ['vec-b'])).toEqual(['vec-b']);
    expect(newTempEntries(['vec-a', 'vec-b'], [])).toEqual([]);
  });

  test('check exits 1 naming each entry created after the snapshot, and 0 when there is none', async () => {
    await using root = await tempDir('vector-temp-guard-');
    const temp = join(root.path, 'tmp');
    const snapshot = join(root.path, 'before.json');
    mkdirSync(join(temp, 'vec-existing'), { recursive: true });
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(main(['snapshot', snapshot], temp)).toBe(0);
      expect(main(['check', snapshot], temp)).toBe(0);

      mkdirSync(join(temp, 'vec-leaked'));
      expect(main(['check', snapshot], temp)).toBe(1);
      expect(error.mock.calls.flat().join('\n')).toContain(join(temp, 'vec-leaked'));
      expect(error.mock.calls.flat().join('\n')).not.toContain('vec-existing');
      expect(log.mock.calls.flat().join('\n')).toContain('1 before, 2 after, 1 new');

      expect(main(['check'], temp)).toBe(2);
      expect(main(['other', snapshot], temp)).toBe(2);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});
