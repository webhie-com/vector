/**
 * Formats a thrown value for an error message without throwing: `String()` throws for a
 * null-prototype object and for one whose `toString`/`valueOf` are missing or throw.
 */
export function formatUnknownErrorValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null) {
    return 'null';
  }
  if (value === undefined) {
    return 'undefined';
  }
  if (typeof value === 'object') {
    if (Object.getPrototypeOf(value) === null) {
      return '[Object: null prototype]';
    }
    try {
      return String(value);
    } catch {
      return '[Object]';
    }
  }
  // A primitive cannot throw here, but a function can: its own `toString` may throw.
  try {
    return String(value);
  } catch {
    return typeof value;
  }
}
