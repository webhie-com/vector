import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { runCheckpointCli } from '../../../src/checkpoint/cli';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'vendor', '.git', 'coverage', '.stryker-tmp', 'reports']);

interface BrokenLink {
  source: string;
  line: number;
  target: string;
  reason: string;
}

function findMarkdownFiles(rootDir: string): string[] {
  const results: string[] = [];

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) {
          walk(join(dir, entry.name));
        }
      } else if (entry.name.endsWith('.md')) {
        results.push(join(dir, entry.name));
      }
    }
  };

  walk(rootDir);
  return results;
}

function slugifyHeading(rawHeading: string): string {
  // Match GitHub/GFM heading slugification: strip inline markdown formatting,
  // lowercase, keep Unicode letters/digits/spaces/hyphens, replace spaces with hyphens.
  const stripped = rawHeading
    .trim()
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_~]/g, '');

  return stripped
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');
}

function extractHeadingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;

  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (!match) {
      continue;
    }
    const base = slugifyHeading(match[1] ?? '');
    if (!base) {
      continue;
    }
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }

  return anchors;
}

function checkRelativeMarkdownLinks(rootDir: string): BrokenLink[] {
  const files = findMarkdownFiles(rootDir);
  const anchorCache = new Map<string, Set<string>>();
  const broken: BrokenLink[] = [];

  const getAnchors = (filePath: string): Set<string> => {
    const cached = anchorCache.get(filePath);
    if (cached) {
      return cached;
    }
    const anchors = extractHeadingAnchors(readFileSync(filePath, 'utf8'));
    anchorCache.set(filePath, anchors);
    return anchors;
  };

  for (const filePath of files) {
    const content = readFileSync(filePath, 'utf8');
    const relSource = relative(rootDir, filePath);
    let inFence = false;

    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i] ?? '';
      if (/^\s*```/.test(rawLine)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        continue;
      }

      // Remove inline code spans before scanning for markdown links.
      const lineWithoutCode = rawLine.replace(/`[^`]*`/g, '');
      for (const match of lineWithoutCode.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const target = match[1] ?? '';
        if (
          target.startsWith('http://') ||
          target.startsWith('https://') ||
          target.startsWith('mailto:') ||
          target.startsWith('tel:')
        ) {
          continue;
        }

        const hashIndex = target.indexOf('#');
        const pathPart = hashIndex === -1 ? target : target.slice(0, hashIndex);
        const fragment = hashIndex === -1 ? '' : decodeURIComponent(target.slice(hashIndex + 1));

        const resolvedTarget = pathPart.length > 0 ? resolve(dirname(filePath), pathPart) : filePath;
        if (!existsSync(resolvedTarget)) {
          broken.push({ source: relSource, line: i + 1, target, reason: 'target file does not exist' });
          continue;
        }

        if (fragment.length > 0 && resolvedTarget.endsWith('.md')) {
          const anchors = getAnchors(resolvedTarget);
          if (!anchors.has(fragment)) {
            broken.push({ source: relSource, line: i + 1, target, reason: `anchor "#${fragment}" not found` });
          }
        }
      }
    }
  }

  return broken;
}

describe('Documentation relative links and checkpoint CLI parity (VEC-59)', () => {
  test('every relative markdown link and heading anchor across the repository resolves cleanly', () => {
    const broken = checkRelativeMarkdownLinks(REPO_ROOT);
    expect(broken).toEqual([]);
  });

  test('detects broken relative file links and broken heading anchors', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'vector-doc-links-'));
    try {
      writeFileSync(join(tempDir, 'existing.md'), '# Existing Guide\n\n## Valid Section\n', 'utf8');
      writeFileSync(
        join(tempDir, 'index.md'),
        [
          '# Index',
          '',
          '- [Ok](./existing.md#valid-section)',
          '- [Missing file](./does-not-exist.md)',
          '- [Missing anchor](./existing.md#no-such-heading)',
          '',
        ].join('\n'),
        'utf8'
      );

      const broken = checkRelativeMarkdownLinks(tempDir);
      expect(broken).toEqual([
        {
          source: 'index.md',
          line: 4,
          target: './does-not-exist.md',
          reason: 'target file does not exist',
        },
        {
          source: 'index.md',
          line: 5,
          target: './existing.md#no-such-heading',
          reason: 'anchor "#no-such-heading" not found',
        },
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('docs/checkpoints.md CLI help block matches live `vector checkpoint --help` output', async () => {
    const lines: string[] = [];
    const exitCode = await runCheckpointCli(['--help'], {
      log: (message) => {
        lines.push(message);
      },
    });
    expect(exitCode).toBe(0);

    const cliHelp = lines.join('\n').trim();
    const guide = readFileSync(join(REPO_ROOT, 'docs/checkpoints.md'), 'utf8');
    expect(guide).toContain(cliHelp);
  });

  // @behaviour CKPT-OPTIN-015
  test('SECURITY.md lists experimental features and checkpoint surfaces as out of scope until they graduate', () => {
    const security = readFileSync(join(REPO_ROOT, 'SECURITY.md'), 'utf8');
    expect(security).toContain('## Out of scope');
    expect(security).toContain('**Experimental features**, until they graduate');
    expect(security).toContain('`experimental` config block');
    expect(security).toContain('`checkpoint` config block');
    expect(security).toContain('`checkpointGateway` / `vector-framework/checkpoint`');
    expect(security).toContain('`vector checkpoint` CLI');
  });
});
