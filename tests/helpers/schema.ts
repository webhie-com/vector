import { type as arktype } from 'arktype';
import * as v from 'valibot';
import { z } from 'zod';
import type { StandardSchemaV1 } from '../../src/types';

/**
 * Minimal `StandardSchemaV1` fake: `validate` is the only behavior-under-test
 * surface; `version`/`vendor` carry the spec constants.
 */
export function standardSchema<TOutput = unknown>(
  validate: StandardSchemaV1<unknown, TOutput>['~standard']['validate']
): StandardSchemaV1<unknown, TOutput> {
  return {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate,
    },
  };
}

/** `z.object` builder shortcut for route schema fixtures. */
export function zodSchema<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape);
}

/** `v.object` builder shortcut for route schema fixtures. */
export function valibotSchema<T extends Record<string, v.GenericSchema>>(shape: T) {
  return v.object(shape);
}

/** `arktype` object-miteral builder shortcut for route schema fixtures. */
export function arktypeSchema(literal: string) {
  return arktype(literal as never);
}
