/** Parse a JSON response body with a typed result. */
export async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}
