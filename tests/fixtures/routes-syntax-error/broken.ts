// VEC-23 (CKPT-17) fixture: intentionally broken syntax so `Bun.build` fails
// during `checkpoint publish` and the immutable publish can prove it leaves no
// `<version>/`, `.staging-*`, or `_archives/<version>.tar.gz` behind.
export const broken = (((;
