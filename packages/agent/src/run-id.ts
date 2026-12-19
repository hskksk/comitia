import { writeFile } from "node:fs/promises";

/** Env var for inline run id (optional; file takes precedence when both set in proxy). */
export const COMITIA_RUN_ID_ENV = "COMITIA_RUN_ID";

/** Env var pointing at a file the parent rewrites each engine run. */
export const COMITIA_RUN_ID_FILE_ENV = "COMITIA_RUN_ID_FILE";

export function formatComitiaRunId(
  sessionId: string,
  runIndex: number,
): string {
  return `${sessionId}:${runIndex}`;
}

export async function publishComitiaRunId(
  runIdFile: string,
  runId: string,
): Promise<void> {
  await writeFile(runIdFile, runId, "utf8");
}