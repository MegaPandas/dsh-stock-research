import type { ArtifactRef, ISOTime, SourceRef } from "./data.js";

export const ARTIFACT_KINDS = [
  "collection",
  "analysis",
  "debate",
  "risk",
  "plan",
  "pricing",
  "digest",
  "decision_draft",
  "decision",
  "report",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export type NumberInput =
  | { kind: "local"; claimId: string }
  | { kind: "artifact"; artifact: ArtifactRef; claimId: string };

export type NumericClaim =
  | {
      id: string;
      kind: "observed";
      value: number;
      unit: string;
      source: SourceRef;
    }
  | {
      id: string;
      kind: "calculated";
      value: number;
      unit: string;
      operation: "simple_return";
      inputs: NumberInput[];
    }
  | {
      id: string;
      kind: "estimated";
      calculationId?: string;
      value: number;
      unit: string;
      method: string;
      assumptions: string[];
      evidence: SourceRef[];
    };

export interface ArtifactInput {
  kind: ArtifactKind;
  title: string;
  body: string;
  inputRefs: ArtifactRef[];
  claims: NumericClaim[];
  payload: Record<string, unknown>;
}

/** Fixed dependencies supplied by the producer after validating the business content. */
export interface ArtifactDependencies {
  inputRefs: ArtifactRef[];
  calculationIds: string[];
  evidenceRefs: Pick<SourceRef, "runId" | "evidenceId">[];
}

export interface ArtifactCommitInput {
  content: ArtifactInput;
  dependencies: ArtifactDependencies;
}

export interface DecisionDraftValidation {
  version: 2;
  computedReturn: number | null;
  warnings: string[];
}

export interface ArtifactVersion {
  ref: ArtifactRef;
  taskId: string;
  attempt: number;
  producerSessionId: string | null;
  createdAt: ISOTime;
  schemaVersion: 1;
  decisionValidation?: DecisionDraftValidation;
  content: ArtifactInput;
}
