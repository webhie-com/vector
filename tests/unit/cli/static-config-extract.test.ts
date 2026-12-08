// VEC-101: `generate`, `build` and `compile` read `routesDir` and `routeExcludePatterns` from the
// config source without running it (docs/cli-and-discovery.md). A value the source does not pin
// down must be reported as dynamic, so the command imports the config instead of shipping routes
// the running app would exclude.
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { extractStaticConfigMetadata, readStaticConfigMetadata } from '../../../src/cli/static-config-extract';
import { makeTempDir } from '../../helpers/tmp';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

const DYNAMIC_EXCLUDES = { routeExcludePatterns: undefined, routeExcludePatternsDynamic: true };
const DYNAMIC_ROUTES_DIR = { routesDir: undefined, routesDirDynamic: true };
const ALL_DYNAMIC = {
  ...DYNAMIC_ROUTES_DIR,
  ...DYNAMIC_EXCLUDES,
  checkpointEnabled: undefined,
  checkpointDynamic: true,
};

/** Asserts what the extractor reads from `source` for each field of `expected` (absent reads as `undefined`). */
function expectReads(source: string, expected: Record<string, unknown>): void {
  const meta: Record<string, unknown> = { ...extractStaticConfigMetadata(source) };
  const actual = Object.fromEntries(Object.keys(expected).map((field) => [field, meta[field]]));
  expect(actual, source).toEqual(expected);
}

/** The same config read only by its export: the literal is the value, so it stays static. */
const UNTOUCHED = `const cfg = { routesDir: './routes', routeExcludePatterns: ['a'] };
export default cfg;`;

function withStatements(statements: string): string {
  return `const cfg = { routesDir: './routes', routeExcludePatterns: ['a'] };
${statements}
export default cfg;`;
}

describe('static config extraction: a config variable used anywhere but its export is dynamic', () => {
  it('control: the config variable read only by its export is static', () => {
    expectReads(UNTOUCHED, {
      routesDir: './routes',
      routesDirDynamic: false,
      routeExcludePatterns: ['a'],
      routeExcludePatternsDynamic: false,
    });
  });

  // @behaviour GEN-011
  it('.push() and other mutating calls on the config array', () => {
    for (const statements of [
      `cfg.routeExcludePatterns.push('internal/**');`,
      `cfg.routeExcludePatterns.unshift('internal/**');`,
      `cfg.routeExcludePatterns.splice(0, 0, 'internal/**');`,
      `cfg['routeExcludePatterns'].push('internal/**');`,
      `cfg?.routeExcludePatterns?.push('internal/**');`,
      `cfg.routeExcludePatterns.push(...['internal/**']);`,
      `if (process.env.LOCKDOWN) cfg.routeExcludePatterns.push('internal/**');`,
      `function lockDown() { cfg.routeExcludePatterns.push('internal/**'); }\nlockDown();`,
      `const lockDown = () => cfg.routeExcludePatterns.push('internal/**');\nlockDown();`,
      `const note = \`\${cfg.routeExcludePatterns.push('internal/**')}\`;`,
    ]) {
      const source = withStatements(statements);
      expectReads(source, DYNAMIC_EXCLUDES);
    }
  });

  // @behaviour GEN-011
  it('mutation through an alias of the config or of an object reachable from it', () => {
    for (const statements of [
      `const alias = cfg;\nalias.routeExcludePatterns.push('internal/**');`,
      `const list = cfg.routeExcludePatterns;\nlist.push('internal/**');`,
      `const { routeExcludePatterns } = cfg;\nrouteExcludePatterns.push('internal/**');`,
      `const copy = { ...cfg };\ncopy.routeExcludePatterns.push('internal/**');`,
      `const holder = { cfg };\nholder.cfg.routeExcludePatterns.push('internal/**');`,
      `[cfg][0].routeExcludePatterns.push('internal/**');`,
      `let alias;\nalias = cfg;\nalias.routeExcludePatterns.length = 0;`,
      `const c\\u0066gAlias = c\\u0066g;\ncfgAlias.routeExcludePatterns.push('internal/**');`,
    ]) {
      const source = withStatements(statements);
      expectReads(source, DYNAMIC_EXCLUDES);
    }

    // A string value is mutated through an alias of the object that holds it.
    const routesDirAlias = withStatements(`const alias = cfg;\nalias.routesDir = './internal';`);
    expectReads(routesDirAlias, DYNAMIC_ROUTES_DIR);
  });

  // @behaviour GEN-011
  it('mutation inside a function the config or one of its objects is passed to', () => {
    for (const statements of [
      `function lockDown(config) { config.routeExcludePatterns.push('internal/**'); }\nlockDown(cfg);`,
      `function lockDown(list) { list.push('internal/**'); }\nlockDown(cfg.routeExcludePatterns);`,
      `import { lockDown } from './lock-down';\nlockDown(cfg);`,
      `Array.prototype.push.call(cfg.routeExcludePatterns, 'internal/**');`,
      `Object.assign(cfg, { routeExcludePatterns: ['internal/**'] });`,
      `Reflect.set(cfg, 'routeExcludePatterns', ['internal/**']);`,
      `['internal/**'].forEach((pattern) => cfg.routeExcludePatterns.push(pattern));`,
      `await Promise.resolve(cfg).then((config) => config.routeExcludePatterns.push('internal/**'));`,
    ]) {
      const source = withStatements(statements);
      expectReads(source, DYNAMIC_EXCLUDES);
    }

    const routesDirInFunction = withStatements(
      `function relocate(config) { config.routesDir = './internal'; }\nrelocate(cfg);`
    );
    expectReads(routesDirInFunction, DYNAMIC_ROUTES_DIR);
  });

  // @behaviour GEN-011
  it('a checkpoint object held in a variable follows the same rule', () => {
    const untouched = `const ckpt = { enabled: false };\nexport default { checkpoint: ckpt };`;
    expectReads(untouched, { checkpointEnabled: false, checkpointDynamic: false });

    for (const statements of [
      `const alias = ckpt;\nalias.enabled = true;`,
      `enable(ckpt);`,
      `Object.assign(ckpt, { enabled: true });`,
    ]) {
      const source = `const ckpt = { enabled: false };\n${statements}\nexport default { checkpoint: ckpt };`;
      expectReads(source, {
        checkpointEnabled: undefined,
        checkpointDynamic: true,
      });
    }
  });

  // @behaviour GEN-011
  it('CommonJS: module.exports or exports used other than as a top-level property assignment', () => {
    const untouched = `module.exports = { routesDir: './routes', routeExcludePatterns: ['a'] };`;
    expectReads(untouched, {
      routesDir: './routes',
      routeExcludePatterns: ['a'],
      routeExcludePatternsDynamic: false,
    });

    for (const source of [
      `${untouched}\nmodule.exports.routeExcludePatterns.push('internal/**');`,
      `exports.routeExcludePatterns = ['a'];\nexports.routeExcludePatterns.push('internal/**');`,
      `${untouched}\nconst alias = module.exports;\nalias.routeExcludePatterns.push('internal/**');`,
      `${untouched}\nlockDown(module.exports);`,
      `${untouched}\nif (process.env.LOCKDOWN) { module.exports.routeExcludePatterns = ['internal/**']; }`,
      `function lockDown() { module.exports.routeExcludePatterns.push('internal/**'); }\n${untouched}\nlockDown();`,
    ]) {
      expectReads(source, DYNAMIC_EXCLUDES);
    }
  });

  // @behaviour GEN-011
  it('CommonJS: this, arguments, require, or module other than module.exports reach the exports', () => {
    const untouched = `exports.routeExcludePatterns = ['a'];`;
    expectReads(untouched, { routeExcludePatterns: ['a'], routeExcludePatternsDynamic: false });

    for (const statements of [
      `this.routeExcludePatterns.push('internal/**');`,
      `arguments[0].routeExcludePatterns.push('internal/**');`,
      `require('./vector.config.cjs').routeExcludePatterns.push('internal/**');`,
      `require.cache[__filename].exports.routeExcludePatterns.push('internal/**');`,
      `module['exports'].routeExcludePatterns.push('internal/**');`,
      `const m = module;\nm.exports.routeExcludePatterns.push('internal/**');`,
      `const note = \`\${this.routeExcludePatterns.push('internal/**')}\`;`,
    ]) {
      expectReads(`${untouched}\n${statements}`, ALL_DYNAMIC);
    }
  });

  // @behaviour GEN-011
  it('eval anywhere in the file makes every value dynamic', () => {
    for (const source of [
      `const cfg = { routeExcludePatterns: ['a'] };\neval("cfg.routeExcludePatterns.push('internal/**')");\nexport default cfg;`,
      `export default { routeExcludePatterns: ['a'] };\nconst run = eval;\nrun('0');`,
      `export default { routeExcludePatterns: ['a'] };\nconst note = \`\${eval('0')}\`;`,
      `module.exports = { routeExcludePatterns: ['a'] };\neval('0');`,
    ]) {
      expectReads(source, ALL_DYNAMIC);
    }

    // A property or key named `eval` is not the global function.
    expectReads(`const tools = { eval: 0 };\nexport default { routeExcludePatterns: ['a'], note: tools.eval };`, {
      routeExcludePatterns: ['a'],
      routeExcludePatternsDynamic: false,
    });
  });
});

describe('static config extraction: computed and escaped keys are dynamic', () => {
  // @behaviour GEN-011
  it('computed keys', () => {
    for (const source of [
      `export default { ['routeExcludePatterns']: ['internal/**'] };`,
      `export default { routeExcludePatterns: ['a'], [key]: ['internal/**'] };`,
      `export default { [\`routeExcludePatterns\`]: ['internal/**'] };`,
      `module.exports[key] = ['internal/**'];`,
    ]) {
      expectReads(source, ALL_DYNAMIC);
    }
  });

  // @behaviour GEN-011
  it('string keys with escapes', () => {
    for (const source of [
      `export default { 'routeExcludePattern\\x73': ['internal/**'] };`,
      `export default { "route\\u0045xcludePatterns": ['internal/**'] };`,
      `export default { 'route\\u{45}xcludePatterns': ['internal/**'] };`,
      `export default { routesDir: './routes', 'routes\\x44ir': './internal' };`,
      `export default { routeExcludePatterns: ['a'], 'unrelate\\x64': true };`,
      `export default { get 'routes\\x44ir'() { return './internal'; } };`,
      `module.exports['routeExcludePattern\\x73'] = ['internal/**'];`,
      `exports['routesDi\\u0072'] = './internal';`,
    ]) {
      expectReads(source, ALL_DYNAMIC);
    }
  });

  // @behaviour GEN-011
  it('identifier keys with unicode escapes', () => {
    for (const source of [
      `export default { r\\u006futesDir: './internal' };`,
      `export default { \\u{72}outeExcludePatterns: ['internal/**'] };`,
      `export default { routeExcludePatterns: ['a'], routeExcludePattern\\u0073: ['internal/**'] };`,
      `export default { get r\\u006futesDir() { return './internal'; } };`,
      `module.exports.r\\u006futesDir = './internal';`,
      `exports.routeExcludePattern\\u{73} = ['internal/**'];`,
    ]) {
      expectReads(source, ALL_DYNAMIC);
    }
  });

  // @behaviour GEN-011
  it('an escaped key inside the checkpoint object makes checkpoint dynamic', () => {
    for (const source of [
      `export default { checkpoint: { enabled: false, 'en\\x61bled': true } };`,
      `export default { checkpoint: { enabled: false, en\\u0061bled: true } };`,
    ]) {
      expectReads(source, {
        checkpointEnabled: undefined,
        checkpointDynamic: true,
      });
    }
  });
});

describe('static config extraction: string escapes', () => {
  // @behaviour GEN-011
  it('decodes \\x41, \\u0041 and \\u{41} to A', () => {
    for (const escape of ['\\x41', '\\u0041', '\\u{41}', '\\u{0041}', '\\u{000041}']) {
      for (const quote of ["'", '"', '`']) {
        const source = `export default { routesDir: ${quote}./${escape}${quote}, routeExcludePatterns: [${quote}${escape}/**${quote}] };`;
        expectReads(source, {
          routesDir: './A',
          routesDirDynamic: false,
          routeExcludePatterns: ['A/**'],
          routeExcludePatternsDynamic: false,
        });
      }
    }
  });

  // @behaviour GEN-011
  it('decodes every supported escape as JavaScript does', () => {
    const cases: Array<[string, string]> = [
      ['\\x2a.skip.ts', '*.skip.ts'],
      ['\\x2A.skip.ts', '*.skip.ts'],
      ['\\u002a.skip.ts', '*.skip.ts'],
      ['\\u{2a}.skip.ts', '*.skip.ts'],
      ['\\u{1F600}', '\u{1F600}'],
      ['\\uD83D\\uDE00', '\u{1F600}'],
      ['\\u{10FFFF}', '\u{10FFFF}'],
      ['a\\\\x41', 'a\\x41'],
      ['\\n\\r\\t\\b\\f\\v\\0', '\n\r\t\b\f\v\0'],
      ['\\\'\\"\\`', '\'"`'],
      ['\\a\\$\\/\\.', 'a$/.'],
      ['line\\\ncontinued', 'linecontinued'],
      ['line\\\r\ncontinued', 'linecontinued'],
      ['line\\\u2028continued', 'linecontinued'],
    ];
    for (const [escaped, decoded] of cases) {
      const source = `export default { routeExcludePatterns: ['${escaped}'] };`;
      expectReads(source, {
        routeExcludePatterns: [decoded],
        routeExcludePatternsDynamic: false,
      });
    }
  });

  // @behaviour GEN-011
  it('an unsupported or malformed escape makes the value dynamic', () => {
    for (const escaped of [
      '\\1.ts',
      '\\7.ts',
      '\\00.ts',
      '\\08.ts',
      '\\8.ts',
      '\\9.ts',
      '\\x4.ts',
      '\\xZZ.ts',
      '\\u12.ts',
      '\\u12G4.ts',
      '\\u{}.ts',
      '\\u{110000}.ts',
      '\\u{41.ts',
      '\\u{-1}.ts',
    ]) {
      const excludes = `export default { routeExcludePatterns: ['${escaped}'] };`;
      expectReads(excludes, DYNAMIC_EXCLUDES);
      const routesDir = `export default { routesDir: './${escaped}' };`;
      expectReads(routesDir, DYNAMIC_ROUTES_DIR);
    }
  });

  // @behaviour GEN-011
  it('property: every escape form of a code point decodes to the string JSON gives for it', () => {
    const hex = (value: number, width: number, upper: boolean): string => {
      const digits = value.toString(16).padStart(width, '0');
      return upper ? digits.toUpperCase() : digits;
    };
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: 0, max: 0x10ffff }),
          fc.constantFrom(0, 0x7f, 0xff, 0x100, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xffff, 0x10000, 0x10ffff)
        ),
        fc.boolean(),
        fc.constantFrom("'", '"', '`'),
        (codePoint, upper, quote) => {
          const units = String.fromCodePoint(codePoint);
          // JSON spells every code point as `\uHHHH` (a surrogate pair above U+FFFF).
          const utf16Form = [...Array(units.length).keys()]
            .map((index) => `\\u${hex(units.charCodeAt(index), 4, upper)}`)
            .join('');
          const expected = JSON.parse(`"${utf16Form}"`) as string;
          const forms = [utf16Form, `\\u{${hex(codePoint, 1, upper)}}`, `\\u{${hex(codePoint, 6, upper)}}`];
          if (codePoint <= 0xff) {
            forms.push(`\\x${hex(codePoint, 2, upper)}`);
          }
          for (const form of forms) {
            expectReads(`export default { routesDir: ${quote}./${form}.d${quote} };`, {
              routesDir: `./${expected}.d`,
              routesDirDynamic: false,
            });
          }
        }
      ),
      { numRuns }
    );
  });
});

describe('readStaticConfigMetadata: a config file it cannot read is left to ConfigLoader', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function metadataOf(file: string, contents: string | null): Promise<Record<string, unknown>> {
    const dir = await makeTempDir('vec-static-config-');
    dirs.push(dir);
    if (contents === null) {
      await mkdir(join(dir, file));
    } else {
      await writeFile(join(dir, file), contents);
    }
    const { exists, resolvedPath, ...meta } = readStaticConfigMetadata(file, dir);
    expect({ exists, resolvedPath }).toEqual({ exists: true, resolvedPath: join(dir, file) });
    return { ...ALL_STATIC_FIELDS, ...meta };
  }

  /** Every field, so a missing key and an `undefined` one compare equal. */
  const ALL_STATIC_FIELDS = {
    routesDir: undefined,
    routeExcludePatterns: undefined,
    checkpointEnabled: undefined,
  };

  it('control: a JSON object with string and string-array values is read statically', async () => {
    expect(
      await metadataOf('vector.config.json', `{"routesDir":"./api","routeExcludePatterns":["internal/**"]}`)
    ).toEqual({
      routesDir: './api',
      routesDirDynamic: false,
      routeExcludePatterns: ['internal/**'],
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
  });

  // @behaviour GEN-013
  it('malformed JSON, JSON that is not an object, and a directory at the config path are all dynamic', async () => {
    for (const [file, contents] of [
      ['vector.config.json', `{"routeExcludePatterns":["internal/**"],}`],
      ['vector.config.json', `{"routeExcludePatterns":["internal/**"]`],
      ['vector.config.json', ''],
      ['vector.config.json', `["internal/**"]`],
      ['vector.config.json', `"internal/**"`],
      ['vector.config.json', 'null'],
      ['vector.config.json', '42'],
      ['vector.config.ts', null],
      ['vector.config.json', null],
    ] as const) {
      expect(await metadataOf(file, contents), `${file}: ${contents}`).toEqual(ALL_DYNAMIC);
    }
  });

  // @behaviour GEN-013
  it('a JSON value of the wrong type is dynamic', async () => {
    for (const contents of [
      `{"routeExcludePatterns":"internal/**"}`,
      `{"routeExcludePatterns":["internal/**", 1]}`,
      `{"routeExcludePatterns":null}`,
      `{"routeExcludePatterns":{"0":"internal/**"}}`,
    ]) {
      expect(await metadataOf('vector.config.json', contents), contents).toMatchObject(DYNAMIC_EXCLUDES);
    }
    for (const contents of [`{"routesDir":5}`, `{"routesDir":null}`, `{"routesDir":["./api"]}`]) {
      expect(await metadataOf('vector.config.json', contents), contents).toMatchObject(DYNAMIC_ROUTES_DIR);
    }
  });
});
