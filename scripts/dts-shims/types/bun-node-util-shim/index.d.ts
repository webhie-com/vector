// Bun 1.4+ globals reference `import("node:util").TextEncoderEncodeIntoResult`,
// which @types/node 24 does not declare. tsc hides this behind skipLibCheck, but
// dts-bundle-generator resolves every referenced symbol. This augmentation makes
// the symbol resolvable; it never reaches the generated bundles.
export {};

declare module 'node:util' {
  export interface TextEncoderEncodeIntoResult {
    read: number;
    written: number;
  }
}
