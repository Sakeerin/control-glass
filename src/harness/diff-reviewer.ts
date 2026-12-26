import path from "node:path";
import { loadFeatureMap } from "./project-config.js";
import { readGit, readGitWorkingPaths, isDirectExecution } from "./runtime.js";
import { effectiveRefs, indexFlagError, matchesCheckout } from "./git-snapshot.js";
import { assessUiChange, type UiDiffContext } from "./ui-change-review.js";
import { isCriticalPath, ROUTING, TIER_WEIGHT, UI_PATH } from "./review-policy.js";

export type ReviewTier = "Tier 0" | "Tier 1" | "Tier 2";
export interface FeatureEntry {
  readonly id: string;
  readonly name: string;
  readonly tier: ReviewTier;
  readonly riskReason: string;
  readonly entrypoints: readonly string[];
  readonly contracts: readonly string[];
  readonly tests: readonly string[];
}
export interface DiffOptions {
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly gatesPassed?: boolean;
}
export interface DiffReviewReport {
  readonly changedFiles: readonly string[];
  readonly impactedFeatures: readonly Pick<FeatureEntry, "id" | "name" | "tier" | "riskReason">[];
  readonly recommendedTier: ReviewTier;
  readonly routingDecision: string;
  readonly status: "known" | "unavailable";
  readonly errors: readonly string[];
}

function readWorkingFiles(rootDir: string): { files: string[]; errors: string[] } {
  const status = readGitWorkingPaths(rootDir);
  return status.ok ? { files: [...status.value], errors: [] } : { files: [], errors: [status.error] };
}

function readChangedFiles(rootDir: string, options: DiffOptions): { files: string[]; errors: string[]; uiContext: UiDiffContext | null } {
  const useEnvironment = path.resolve(rootDir) === process.cwd();
  const { baseRef, headRef: requested } = effectiveRefs(rootDir, options);
  const headRef = requested ?? "HEAD";
  if (baseRef !== undefined) {
    if (baseRef.startsWith("-") || headRef.startsWith("-")) return { files: [], errors: ["INVALID_DIFF_REFERENCE"], uiContext: null };
    const diff = readGit(rootDir, ["diff", "--name-status", "-z", "--find-renames", baseRef + "..." + headRef, "--"]);
    if (!diff.ok) return { files: [], errors: ["DIFF_BASE_UNAVAILABLE"], uiContext: null };
    const fields = diff.value.split("\0");
    const files: string[] = [];
    for (let index = 0; index < fields.length;) {
      const status = fields[index++];
      if (!status) continue;
      const first = fields[index++];
      if (first) files.push(first);
      if (/^[RC]/.test(status)) {
        const second = fields[index++];
        if (second) files.push(second);
      }
    }
    const working = readWorkingFiles(rootDir);
    const changedFiles = [...files, ...working.files];
    return { files: changedFiles, errors: working.errors, uiContext: { baseRef, headRef, workingFiles: working.files, changedFiles } };
  }
  if (useEnvironment && process.env["CI"] === "true") return { files: [], errors: ["CI_REQUIRES_EXPLICIT_BASE_REF"], uiContext: null };
  if (requested !== undefined) return { files: [], errors: ["HEAD_REQUIRES_BASE_REF"], uiContext: null };
  const working = readWorkingFiles(rootDir);
  return { ...working, uiContext: working.errors.length > 0 ? null : { baseRef: "HEAD", workingFiles: working.files, changedFiles: working.files } };
}

export function analyzeDiffAndTier(rootDir: string = process.cwd(), explicitChangedFiles?: readonly string[], options: DiffOptions = {}): DiffReviewReport {
  const observed = readChangedFiles(rootDir, options);
  const changes = explicitChangedFiles === undefined ? observed : { files: [...explicitChangedFiles], errors: [], uiContext: observed.uiContext };
  const changedFiles = [...new Set(changes.files.map(file => file.replace(/\\/g, "/")))];
  let features: readonly FeatureEntry[] = [];
  try { features = loadFeatureMap(rootDir).features; }
  catch { changes.errors.push("INVALID_FEATURE_MAP"); }
  const requiresExpertReview = changes.errors.length > 0 || changedFiles.some(isCriticalPath);
  let highestTier: ReviewTier = requiresExpertReview ? "Tier 2" : "Tier 0";
  const impacted: DiffReviewReport["impactedFeatures"][number][] = [];
  let verifiedUiFormatting = explicitChangedFiles === undefined && changedFiles.length > 0;
  for (const file of changedFiles) {
    const critical = isCriticalPath(file);
    const ui = UI_PATH.test(file);
    const uiChange: ReturnType<typeof assessUiChange> = ui && !requiresExpertReview ? assessUiChange(rootDir, file, changes.uiContext) : "unavailable";
    const advisoryUi = explicitChangedFiles !== undefined && uiChange === "unavailable";
    if (!ui || uiChange !== "formatting") verifiedUiFormatting = false;
    let fileTier: ReviewTier = critical ? "Tier 2" : ui && (uiChange === "formatting" || advisoryUi) ? "Tier 0" : "Tier 1";
    for (const feature of features) {
      if (![...feature.entrypoints, ...feature.contracts, ...feature.tests].includes(file)) continue;
      if (!impacted.some(item => item.id === feature.id)) impacted.push({ id: feature.id, name: feature.name, tier: feature.tier, riskReason: feature.riskReason });
      if (TIER_WEIGHT[feature.tier] > TIER_WEIGHT[fileTier]) fileTier = feature.tier;
    }
    if (TIER_WEIGHT[fileTier] > TIER_WEIGHT[highestTier]) highestTier = fileTier;
  }
  if (verifiedUiFormatting && highestTier === "Tier 0" && options.gatesPassed === true) {
    const flagError = indexFlagError(rootDir);
    if (flagError) {
      changes.errors.push(flagError);
      highestTier = "Tier 2";
    }
  }
  const status = changes.errors.length === 0 ? "known" : "unavailable";
  const routingDecision = status === "unavailable" ? ROUTING.blocked
    : changedFiles.length === 0 ? ROUTING.unchanged
    : highestTier === "Tier 2" ? ROUTING.expert
    : highestTier === "Tier 1" ? ROUTING.owner
    : !verifiedUiFormatting ? ROUTING.unverified
    : options.gatesPassed && changes.uiContext?.headRef !== undefined && !matchesCheckout(rootDir, changes.uiContext.headRef) ? ROUTING.historical
    : options.gatesPassed === true ? ROUTING.eligible : ROUTING.pending;
  return { changedFiles, impactedFeatures: impacted, recommendedTier: highestTier, routingDecision, status, errors: changes.errors };
}

if (isDirectExecution(import.meta.url)) {
  const report = analyzeDiffAndTier();
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== "known") process.exitCode = 1;
}
