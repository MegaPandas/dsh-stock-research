import type { ArtifactInput, NumericClaim } from "./artifacts.js";
import type { ArtifactRef, DataGap, ResearchScope, SourceRef } from "./data.js";
import type { RunReferenceContext } from "./run-access.js";
import type { RunOperation } from "./runs.js";
import type { ValuationCalculation } from "./valuation.js";

export interface NumberChecker {
  checkNumbers(operation: RunOperation, target: NumberTarget): NumberCheck;
  checkNumbersBatch(
    operation: RunOperation,
    targets: readonly NumberTarget[],
    context?: NumberCheckContext,
  ): NumberCheck[];
}

/** Shared reads for one synchronous operation in the authorized run. */
export interface NumberCheckContext {
  references: RunReferenceContext;
  readCalculation: (id: string) => ValuationCalculation;
  readSavedCalculation: (id: string) => ValuationCalculation;
}

export type NumberTarget =
  | { kind: "pending"; contentId: string; content: ArtifactInput }
  | { kind: "artifact"; ref: ArtifactRef };
export type NumberTargetRef =
  | { kind: "pending"; contentId: string }
  | { kind: "artifact"; ref: ArtifactRef };
export type NumberIssueCode =
  | "reference"
  | "selector"
  | "value"
  | "unit"
  | "time"
  | "calculation"
  | "cycle"
  | "estimate";
export interface NumberIssue {
  code: NumberIssueCode;
  detail: string;
}
export interface NumberWarning {
  code: "source_gap" | "estimate" | "stale";
  detail: string;
  source?: SourceRef;
  gap?: DataGap;
}
export interface ClaimCheck {
  claim: NumericClaim;
  passed: boolean;
  issues: NumberIssue[];
  warnings: NumberWarning[];
}
export interface NumberCheck {
  checkerVersion: string;
  target: NumberTargetRef;
  scope: ResearchScope;
  passed: boolean;
  claims: ClaimCheck[];
}
