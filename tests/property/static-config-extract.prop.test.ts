// Property/fuzz suite for `src/cli/static-config-extract.ts` (VEC-115).
// Verifies that:
// 1. Random literal configs (ESM default export, wrappers, variable export, CommonJS) round-trip
//    `routesDir`, `routeExcludePatterns`, and `checkpointEnabled` exactly.
// 2. Any mutation, alias, computed-key, escaped-key, spread, getter, or CommonJS escape pattern
//    classifies the affected metadata as dynamic so `generate`/`build`/`compile` import the config.
// 3. Arbitrary adversarial / malformed source strings never throw and always return a valid result.
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import {
  extractStaticConfigMetadata,
  extractStaticRouteExcludePatterns,
  extractStaticRoutesDir,
  shouldIncludeCheckpointGateway,
} from '../../src/cli/static-config-extract';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

type Quote = "'" | '"' | '`';

/** Encodes `value` as a JavaScript string or template literal with the requested quote. */
function encodeJsString(value: string, quote: Quote): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? '';
    const next = value[i + 1] ?? '';
    if (ch === '\\') out += '\\\\';
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\v') out += '\\v';
    else if (ch === '\0') out += /[0-9]/.test(next) ? '\\u0000' : '\\0';
    else if (ch === '\u2028') out += '\\u2028';
    else if (ch === '\u2029') out += '\\u2029';
    else if (quote === '`' && ch === '$') out += '\\$';
    else out += ch;
  }
  return `${quote}${out}${quote}`;
}

const quoteArb = fc.constantFrom<Quote>("'", '"', '`');

/** Arbitrary safe-to-embed literal string (including unicode, quotes, backslashes, globs, escapes). */
const literalStringArb = fc
  .array(
    fc.oneof(
      fc.constantFrom(
        'a',
        'z',
        '0',
        '/',
        '.',
        '-',
        '_',
        '*',
        '?',
        '[',
        ']',
        '{',
        '}',
        "'",
        '"',
        '`',
        '\\',
        '$',
        ' ',
        '\n',
        '\t',
        '\0',
        'é',
        '😀'
      ),
      fc.string({ minLength: 1, maxLength: 4 })
    ),
    { minLength: 0, maxLength: 8 }
  )
  .map((parts) => parts.join(''));

const nonEmptyRoutesDirArb = literalStringArb.filter((s) => s.length > 0);

const excludeListArb = fc.array(literalStringArb, { minLength: 0, maxLength: 6 });

type CheckpointSpec =
  | { kind: 'absent'; expected: false }
  | { kind: 'nullish'; token: 'null' | 'undefined' | 'false'; expected: false }
  | { kind: 'emptyObj'; expected: true }
  | { kind: 'explicit'; enabledToken: 'true' | 'false' | 'undefined'; expected: boolean };

const checkpointSpecArb: fc.Arbitrary<CheckpointSpec> = fc.oneof(
  fc.constant<CheckpointSpec>({ kind: 'absent', expected: false }),
  fc
    .constantFrom<'null' | 'undefined' | 'false'>('null', 'undefined', 'false')
    .map((token): CheckpointSpec => ({ kind: 'nullish', token, expected: false })),
  fc.constant<CheckpointSpec>({ kind: 'emptyObj', expected: true }),
  fc.constantFrom<'true' | 'false' | 'undefined'>('true', 'false', 'undefined').map(
    (enabledToken): CheckpointSpec => ({
      kind: 'explicit',
      enabledToken,
      expected: enabledToken !== 'false',
    })
  )
);

const varNameArb = fc.constantFrom('cfg', 'config', 'vectorConfig', '_myCfg', '$cfg1');

const noiseSnippetArb = fc.constantFrom(
  '',
  '// routesDir: "./comment-decoy"\n',
  '/* routeExcludePatterns: ["comment/**"] */\n',
  'const decoyRegex = /routesDir\\/[a-z]+/gi;\n',
  'interface FakeConfig { routesDir: string; checkpoint?: { enabled?: boolean }; }\n',
  'const helper = { routesDir: "./nested-decoy", checkpoint: { enabled: true } };\n'
);

type WrapperKind =
  | 'bare'
  | 'parens'
  | 'defineConfig'
  | 'Object.freeze'
  | 'Object.seal'
  | 'tsAngle'
  | 'asConst'
  | 'satisfies';

const wrapperKindArb = fc.constantFrom<WrapperKind>(
  'bare',
  'parens',
  'defineConfig',
  'Object.freeze',
  'Object.seal',
  'tsAngle',
  'asConst',
  'satisfies'
);

function wrapObjectLiteral(objLiteral: string, kind: WrapperKind): string {
  switch (kind) {
    case 'bare':
      return objLiteral;
    case 'parens':
      return `(${objLiteral})`;
    case 'defineConfig':
      return `defineConfig(${objLiteral})`;
    case 'Object.freeze':
      return `Object.freeze(${objLiteral})`;
    case 'Object.seal':
      return `Object.seal(${objLiteral})`;
    case 'tsAngle':
      return `<VectorConfigSchema>${objLiteral}`;
    case 'asConst':
      return `${objLiteral} as const`;
    case 'satisfies':
      return `${objLiteral} satisfies VectorConfigSchema`;
  }
}

function renderCheckpointExpr(spec: CheckpointSpec, quote: Quote): string | null {
  switch (spec.kind) {
    case 'absent':
      return null;
    case 'nullish':
      return spec.token;
    case 'emptyObj':
      return `{ storageDir: ${encodeJsString('.vector/checkpoints', quote)} }`;
    case 'explicit':
      return `{ storageDir: ${encodeJsString('.vector/checkpoints', quote)}, enabled: ${spec.enabledToken} }`;
  }
}

function renderObjectLiteral(
  routesDir: string | undefined,
  excludes: string[] | undefined,
  checkpoint: CheckpointSpec,
  quote: Quote,
  includeDecoyNested: boolean
): string {
  const fields: string[] = [];
  if (includeDecoyNested) {
    fields.push(`nested: { routesDir: './wrong', routeExcludePatterns: ['wrong/**'], checkpoint: { enabled: true } }`);
    fields.push(`pattern: /foo\\/bar[a-z]/g`);
  }
  if (routesDir !== undefined) {
    fields.push(`routesDir: ${encodeJsString(routesDir, quote)}`);
  }
  if (excludes !== undefined) {
    fields.push(`routeExcludePatterns: [${excludes.map((s) => encodeJsString(s, quote)).join(', ')}]`);
  }
  const ckptExpr = renderCheckpointExpr(checkpoint, quote);
  if (ckptExpr !== null) {
    fields.push(`checkpoint: ${ckptExpr}`);
  }
  return `{\n  ${fields.join(',\n  ')}\n}`;
}

describe('static-config-extract (property / fuzz)', () => {
  // @behaviour GEN-010 GEN-011
  it('random literal ESM configs (direct, wrapped, and variable-bound) round-trip exactly', () => {
    const scenario = fc.record({
      routesDir: fc.option(nonEmptyRoutesDirArb, { nil: undefined }),
      excludes: fc.option(excludeListArb, { nil: undefined }),
      checkpoint: checkpointSpecArb,
      quote: quoteArb,
      wrapper: wrapperKindArb,
      noise: noiseSnippetArb,
      viaVar: fc.boolean(),
      varName: varNameArb,
      varKind: fc.constantFrom('const', 'let', 'var'),
      includeDecoyNested: fc.boolean(),
      typedDecl: fc.boolean(),
    });

    fc.assert(
      fc.property(scenario, (s) => {
        const obj = renderObjectLiteral(s.routesDir, s.excludes, s.checkpoint, s.quote, s.includeDecoyNested);
        const wrapped = wrapObjectLiteral(obj, s.wrapper);
        const typeAnnotation = s.typedDecl ? ': Readonly<Record<string, unknown>>' : '';
        const source = s.viaVar
          ? `${s.noise}${s.varKind} ${s.varName}${typeAnnotation} = ${wrapped};\nexport default ${s.varName};\n`
          : `${s.noise}export default ${wrapped};\n`;

        const meta = extractStaticConfigMetadata(source);
        expect(meta).toEqual({
          routesDir: s.routesDir,
          routesDirDynamic: false,
          routeExcludePatterns: s.excludes,
          routeExcludePatternsDynamic: false,
          checkpointEnabled: s.checkpoint.expected,
          checkpointDynamic: false,
        });
        expect(extractStaticRoutesDir(source)).toBe(s.routesDir);
        expect(extractStaticRouteExcludePatterns(source)).toEqual(s.excludes);
        expect(shouldIncludeCheckpointGateway(meta)).toBe(s.checkpoint.expected);
      }),
      params
    );
  });

  // @behaviour GEN-010 GEN-011
  it('random literal CommonJS configs (module.exports and property assignments) round-trip exactly', () => {
    const scenario = fc.record({
      routesDir: fc.option(nonEmptyRoutesDirArb, { nil: undefined }),
      excludes: fc.option(excludeListArb, { nil: undefined }),
      checkpoint: checkpointSpecArb,
      quote: quoteArb,
      style: fc.constantFrom<'object' | 'props' | 'bracketProps'>('object', 'props', 'bracketProps'),
      useShortExports: fc.boolean(),
    });

    fc.assert(
      fc.property(scenario, (s) => {
        let source: string;
        if (s.style === 'object') {
          const obj = renderObjectLiteral(s.routesDir, s.excludes, s.checkpoint, s.quote, true);
          source = `module.exports = ${obj};\n`;
        } else {
          const target = s.useShortExports ? 'exports' : 'module.exports';
          const lines: string[] = [];
          const assign = (key: string, expr: string) =>
            s.style === 'props'
              ? `${target}.${key} = ${expr};`
              : `${target}[${encodeJsString(key, s.quote)}] = ${expr};`;
          if (s.routesDir !== undefined) {
            lines.push(assign('routesDir', encodeJsString(s.routesDir, s.quote)));
          }
          if (s.excludes !== undefined) {
            lines.push(
              assign('routeExcludePatterns', `[${s.excludes.map((v) => encodeJsString(v, s.quote)).join(', ')}]`)
            );
          }
          const ckptExpr = renderCheckpointExpr(s.checkpoint, s.quote);
          if (ckptExpr !== null) {
            lines.push(assign('checkpoint', ckptExpr));
          }
          if (lines.length === 0) {
            // Ensure at least one CommonJS assignment so the module is recognised as CommonJS.
            lines.push(assign('port', '3000'));
          }
          source = `${lines.join('\n')}\n`;
        }

        const meta = extractStaticConfigMetadata(source);
        expect(meta).toEqual({
          routesDir: s.routesDir,
          routesDirDynamic: false,
          routeExcludePatterns: s.excludes,
          routeExcludePatternsDynamic: false,
          checkpointEnabled: s.checkpoint.expected,
          checkpointDynamic: false,
        });
      }),
      params
    );
  });

  // @behaviour GEN-011
  it('any mutation or alias of a config variable classifies every field as dynamic', () => {
    const mutationOrAliasArb = fc.constantFrom<(v: string) => string>(
      (v) => `${v}.routeExcludePatterns.push('secret/**');`,
      (v) => `${v}.routeExcludePatterns.splice(0, 0, 'secret/**');`,
      (v) => `${v}['routeExcludePatterns'].unshift('secret/**');`,
      (v) => `${v}?.routeExcludePatterns?.push('secret/**');`,
      (v) => `${v}.routesDir = './other';`,
      (v) => `const alias = ${v}; alias.routesDir = './other';`,
      (v) => `let alias; alias = ${v};`,
      (v) => `const { routeExcludePatterns } = ${v}; routeExcludePatterns.push('x');`,
      (v) => `const copy = { ...${v} }; copy.routeExcludePatterns.push('x');`,
      (v) => `const box = { ref: ${v} }; box.ref.routesDir = './x';`,
      (v) => `[${v}][0].routesDir = './x';`,
      (v) => `mutate(${v});`,
      (v) => `Object.assign(${v}, { routesDir: './x' });`,
      (v) => `Reflect.set(${v}, 'routesDir', './x');`,
      (v) => `const tag = \`\${${v}.routesDir}\`;`,
      () => `eval("0");`
    );

    const scenario = fc.record({
      routesDir: nonEmptyRoutesDirArb,
      excludes: excludeListArb,
      checkpoint: checkpointSpecArb,
      quote: quoteArb,
      varName: varNameArb,
      mutation: mutationOrAliasArb,
    });

    fc.assert(
      fc.property(scenario, (s) => {
        const obj = renderObjectLiteral(s.routesDir, s.excludes, s.checkpoint, s.quote, false);
        const source = `const ${s.varName} = ${obj};\n${s.mutation(s.varName)}\nexport default ${s.varName};\n`;
        const meta = extractStaticConfigMetadata(source);
        expect(meta).toEqual({
          routesDir: undefined,
          routesDirDynamic: true,
          routeExcludePatterns: undefined,
          routeExcludePatternsDynamic: true,
          checkpointEnabled: undefined,
          checkpointDynamic: true,
        });
        expect(shouldIncludeCheckpointGateway(meta)).toBe(true);
      }),
      params
    );
  });

  // @behaviour GEN-011
  it('any computed key, escaped key, spread, or opaque getter in the exported object classifies it as dynamic', () => {
    const opaqueEntryArb = fc.constantFrom(
      `[dynamicKey]: 'override'`,
      `['routesDir']: './override'`,
      `[\`routeExcludePatterns\`]: ['override/**']`,
      `'routes\\x44ir': './override'`,
      `"route\\u0045xcludePatterns": ['override/**']`,
      `'checkpoin\\u{74}': { enabled: true }`,
      `r\\u006futesDir: './override'`,
      `\\u{72}outeExcludePatterns: ['override/**']`,
      `...extraConfig`,
      `get [dynamicKey]() { return 'override'; }`,
      `get 'routes\\x44ir'() { return './override'; }`,
      `get r\\u006futesDir() { return './override'; }`
    );

    const scenario = fc.record({
      routesDir: nonEmptyRoutesDirArb,
      excludes: excludeListArb,
      checkpoint: checkpointSpecArb,
      quote: quoteArb,
      opaque: opaqueEntryArb,
    });

    fc.assert(
      fc.property(scenario, (s) => {
        // Place the opaque entry AFTER the literal fields so it can override all of them in source order.
        const fields = [
          `routesDir: ${encodeJsString(s.routesDir, s.quote)}`,
          `routeExcludePatterns: [${s.excludes.map((v) => encodeJsString(v, s.quote)).join(', ')}]`,
        ];
        const ckptExpr = renderCheckpointExpr(s.checkpoint, s.quote);
        if (ckptExpr !== null) {
          fields.push(`checkpoint: ${ckptExpr}`);
        }
        fields.push(s.opaque);
        const source = `export default {\n  ${fields.join(',\n  ')}\n};\n`;

        const meta = extractStaticConfigMetadata(source);
        expect(meta).toEqual({
          routesDir: undefined,
          routesDirDynamic: true,
          routeExcludePatterns: undefined,
          routeExcludePatternsDynamic: true,
          checkpointEnabled: undefined,
          checkpointDynamic: true,
        });
      }),
      params
    );
  });

  // @behaviour GEN-011
  it('any computed/escaped key, spread, getter, alias, or mutation on checkpoint classifies checkpoint as dynamic', () => {
    const dynamicCheckpointArb = fc.constantFrom(
      `{ enabled: false, [k]: true }`,
      `{ enabled: false, 'en\\x61bled': true }`,
      `{ enabled: false, en\\u0061bled: true }`,
      `{ enabled: false, ...overrides }`,
      `{ enabled: false, get enabled() { return true; } }`,
      `{ enabled: false, get [k]() { return true; } }`,
      `{ enabled }`,
      `{ enabled: Boolean(process.env.CKPT) }`,
      `getCheckpointConfig()`
    );

    fc.assert(
      fc.property(
        nonEmptyRoutesDirArb,
        excludeListArb,
        quoteArb,
        dynamicCheckpointArb,
        (dir, excludes, quote, ckpt) => {
          const source = `export default {
  routesDir: ${encodeJsString(dir, quote)},
  routeExcludePatterns: [${excludes.map((v) => encodeJsString(v, quote)).join(', ')}],
  checkpoint: ${ckpt},
};\n`;
          const meta = extractStaticConfigMetadata(source);
          expect(meta.routesDir).toBe(dir);
          expect(meta.routesDirDynamic).toBe(false);
          expect(meta.routeExcludePatterns).toEqual(excludes);
          expect(meta.routeExcludePatternsDynamic).toBe(false);
          expect(meta.checkpointEnabled).toBeUndefined();
          expect(meta.checkpointDynamic).toBe(true);
          expect(shouldIncludeCheckpointGateway(meta)).toBe(true);
        }
      ),
      params
    );
  });

  // @behaviour GEN-010 GEN-011
  it('non-literal routeExcludePatterns or routesDir expressions are classified as dynamic without breaking sibling fields', () => {
    const dynamicRoutesDirExpr = fc.constantFrom(
      `''`,
      `dirVar`,
      `'./routes' + suffix`,
      `\`./routes/\${env}\``,
      `getRoutesDir()`
    );
    const dynamicExcludesExpr = fc.constantFrom(
      `[...base, '*.internal.ts']`,
      `['a', dynamicPattern]`,
      `['a', \`\${prefix}/*.ts\`]`,
      `['a'].concat(['b'])`,
      `excludesVar`
    );

    fc.assert(
      fc.property(dynamicRoutesDirExpr, dynamicExcludesExpr, (dirExpr, excExpr) => {
        const source = `export default { routesDir: ${dirExpr}, routeExcludePatterns: ${excExpr}, checkpoint: { enabled: false } };`;
        const meta = extractStaticConfigMetadata(source);
        expect(meta).toEqual({
          routesDir: undefined,
          routesDirDynamic: true,
          routeExcludePatterns: undefined,
          routeExcludePatternsDynamic: true,
          checkpointEnabled: false,
          checkpointDynamic: false,
        });
      }),
      params
    );
  });

  // @behaviour GEN-011 GEN-013
  it('arbitrary adversarial / malformed token sequences never throw and always return boolean dynamic flags', () => {
    const tokenPieceArb = fc.constantFrom(
      'export ',
      'default ',
      'module.exports',
      'exports',
      'const ',
      'let ',
      'cfg',
      'routesDir',
      'routeExcludePatterns',
      'checkpoint',
      'enabled',
      'get ',
      'true',
      'false',
      'null',
      'undefined',
      'eval',
      'this',
      'arguments',
      'require',
      'as ',
      'satisfies ',
      'defineConfig',
      'Object.freeze',
      '{',
      '}',
      '[',
      ']',
      '(',
      ')',
      '<',
      '>',
      ':',
      ',',
      ';',
      '.',
      '...',
      '=',
      '==',
      '===',
      '!=',
      '!==',
      '=>',
      '/',
      '// comment\n',
      '/* block',
      '*/',
      "'str'",
      '"str',
      '`tpl ${cfg}`',
      '\\u0061',
      '\\u{1F600}',
      '\\x41',
      '\\',
      '\n'
    );

    const fuzzSourceArb = fc.array(tokenPieceArb, { minLength: 0, maxLength: 40 }).map((parts) => parts.join(' '));

    fc.assert(
      fc.property(fuzzSourceArb, (source) => {
        const meta = extractStaticConfigMetadata(source);
        expect(typeof meta.routesDirDynamic).toBe('boolean');
        expect(typeof meta.routeExcludePatternsDynamic).toBe('boolean');
        expect(typeof meta.checkpointDynamic).toBe('boolean');
        if (meta.routesDir !== undefined) {
          expect(typeof meta.routesDir).toBe('string');
        }
        if (meta.routeExcludePatterns !== undefined) {
          expect(Array.isArray(meta.routeExcludePatterns)).toBe(true);
        }
      }),
      params
    );
  });
});
