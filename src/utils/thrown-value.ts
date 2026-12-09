// Helpers for values caught from user code, which can be anything: a null-prototype object, an object
// whose toString/valueOf are missing or throw, an Error whose `message` getter throws, or a Proxy
// (revoked, or with throwing traps) that throws on `instanceof` and property reads. The helpers never
// throw, whatever the value.

/** Formats a thrown value for an error message. */
export function formatUnknownErrorValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === null) {
      return '[Object: null prototype]';
    }
    return String(value);
  } catch {
    return typeof value === 'function' ? 'function' : '[Object]';
  }
}

/** The message of a thrown `Error`, or the thrown value formatted. */
export function formatThrownMessage(error: unknown): string {
  try {
    if (error instanceof Error) {
      return formatMessageOf(error);
    }
  } catch {
    // A Proxy that throws on `instanceof`.
  }
  return formatUnknownErrorValue(error);
}

/**
 * `error.message`, formatted when it is not a string, or `error` formatted when reading it throws.
 * For any object: a VectorError from another bundle copy can be a plain object with the brand.
 */
export function formatMessageOf(error: object): string {
  try {
    const message: unknown = (error as { message?: unknown }).message;
    return typeof message === 'string' ? message : formatUnknownErrorValue(message);
  } catch {
    return formatUnknownErrorValue(error);
  }
}

/** `value instanceof Response`, or `false` when the check throws. */
export function isResponse(value: unknown): value is Response {
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}
