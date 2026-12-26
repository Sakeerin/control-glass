import type { EmpiricalEvidenceArtifact } from "./control-glass.js";
import type { ReviewTier } from "./diff-reviewer.js";

export const TIER_WEIGHT: Readonly<Record<ReviewTier, number>> = { "Tier 0": 0, "Tier 1": 1, "Tier 2": 2 };

export const ROUTING = {
  blocked: "REVIEW BLOCKED: Diff or feature configuration is unavailable.",
  unchanged: "NO CHANGES: No merge approval was issued.",
  expert: "SENIOR / DOMAIN EXPERT REVIEW REQUIRED.",
  owner: "TASK OWNER REVIEW REQUIRED.",
  unverified: "REVIEW REQUIRED: UI formatting could not be verified from diff content.",
  historical: "REVIEW REQUIRED: Historical head differs from checkout.",
  eligible: "AUTO-MERGE ELIGIBLE: All required gates passed for this low-risk diff.",
  pending: "LOW-RISK CLASSIFICATION: All verification gates must pass before merge approval."
} as const;

export function isCriticalPath(file: string): boolean {
  return /^src\/(?:core|Core|harness)\//.test(file) || /(?:^|\/)contracts\.(?:ts|py|go)$/i.test(file) || file.endsWith("/Contracts.php") || file === ".control-glass/tdd-lock.json" || ["feature-map.json", "control-glass.config.json", "AGENTS.md", "package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json"].includes(file) || file.startsWith(".github/workflows/");
}

export const UI_PATH = /^(?:src\/ui|src\/components|components)\//;

export function isFormattingCandidate(file: string): boolean {
  return UI_PATH.test(file) && /\.tsx?$/.test(file) && !file.endsWith(".d.ts") &&
    !/[\\\0]/.test(file) && !file.split("/").some(part => !part || part === "." || part === "..");
}

function hasApprovalContext(p: EmpiricalEvidenceArtifact["provenance"]): boolean {
  if (!p.gitHead || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(p.gitHead)) return false;
  const range = !!p.baseCommit && !!p.mergeBase;
  if (p.snapshotVerified === true) {
    return range && p.workingTreeDirty === false && p.verifiedHead === p.gitHead &&
      (p.requestedHead === null || p.requestedHead === p.gitHead);
  }
  return p.snapshotVerified === false && p.workingTreeDirty === true && p.verifiedHead === null &&
    p.requestedHead === null && (range || (p.baseCommit === null && p.mergeBase === null));
}

export function consistentRouting(report: EmpiricalEvidenceArtifact): boolean {
  const { changedFiles, impactedFeatures, recommendedTier, routingDecision, status } = report.phase3Orchestration;
  const weight = TIER_WEIGHT[recommendedTier];
  if (impactedFeatures.some(feature => TIER_WEIGHT[feature.tier] > weight)) return false;
  if (weight < 2 && changedFiles.some(isCriticalPath)) return false;
  if (status === "unavailable") return recommendedTier === "Tier 2" && routingDecision === ROUTING.blocked;
  if (routingDecision === "review" && report.provenance.snapshotVerified === undefined) return true;
  if (changedFiles.length === 0) return recommendedTier === "Tier 0" && routingDecision === ROUTING.unchanged && impactedFeatures.length === 0;
  if (recommendedTier === "Tier 2") return routingDecision === ROUTING.expert;
  if (recommendedTier === "Tier 1") return routingDecision === ROUTING.owner;
  if (!changedFiles.every(isFormattingCandidate)) return false;
  if (routingDecision === ROUTING.eligible) return report.overallPassed && hasApprovalContext(report.provenance);
  return routingDecision === ROUTING.unverified || routingDecision === ROUTING.historical ||
    (routingDecision === ROUTING.pending && !report.overallPassed);
}
