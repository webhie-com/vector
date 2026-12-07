import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const shims: ReadonlyArray<readonly [string, string]> = [
  ['dist/index.cjs', "module.exports = require('./index.mjs');\n"],
  ['dist/static.cjs', "module.exports = require('./static.js');\n"],
  ['dist/checkpoint/index.cjs', "module.exports = require('./index.js');\n"],
  ['dist/errors/index.cjs', "module.exports = require('./index.js');\n"],
  ['dist/types/index.cjs', "module.exports = require('./index.js');\n"],
  ['dist/cache/redis.cjs', "module.exports = require('./redis.js');\n"],
  ['dist/graphql/index.cjs', "module.exports = require('./index.mjs');\n"],
];

for (const [target, contents] of shims) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, 'utf-8');
}

console.log(`[build:shims] wrote ${shims.length} CJS shim(s).`);
