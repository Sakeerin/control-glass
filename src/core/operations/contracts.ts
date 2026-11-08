import { type Brand, type Result, ok, err } from "../contracts.js";

export const REPORT_SCHEMA_VERSION = "1.0.0";
export type RunId = Brand<string, "VerificationRunId">;

export function createRunId(raw: string): Result<RunId, "INVALID_RUN_ID"> {
  if (typeof raw !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw)) return err("INVALID_RUN_ID");
  return ok(raw.toLowerCase() as RunId);
}
