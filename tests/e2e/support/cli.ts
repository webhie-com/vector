// Small helpers shared by the e2e files that drive the built CLI.
import type { CliApp } from '../../harness';

/** A route module answering `{ version }`, for following reloads. */
export const versionRoute = (version: string) =>
  `export default async () => Response.json({ version: ${JSON.stringify(version)} });\n`;

/**
 * Start a CLI that must exit before becoming ready, and return what it reported. `startCli`
 * rejects with the exit code and the CLI's output when that happens; a CLI that becomes ready
 * instead is stopped and fails the test.
 */
export async function startupFailure(attempt: Promise<CliApp>): Promise<string> {
  let app: CliApp;
  try {
    app = await attempt;
  } catch (error) {
    return (error as Error).message;
  }
  await app.stop();
  throw new Error(`expected startup to fail, but the CLI is listening on ${app.url}:\n${app.output}`);
}
