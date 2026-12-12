import type { AgentReportContent } from "../contracts/agent-reports.js";
import type {
  DecisionProposal,
  DecisionResult,
  GapSummary,
  ResearchArtifactInput,
  SupportedStatement,
} from "../contracts/artifact-payloads.js";
import type {
  ArtifactCommitInput,
  ArtifactDependencies,
  ArtifactInput,
  NumberInput,
} from "../contracts/artifacts.js";
import type { ArtifactRef, SourceRef } from "../contracts/data.js";

/** The producer supplies references adopted by the payload, alongside numeric claims. */
export function prepareArtifactCommit(
  content: ArtifactInput,
  calculationIds: readonly string[],
  sources: readonly SourceRef[] = [],
): ArtifactCommitInput {
  const evidence = new Map<
    string,
    ArtifactDependencies["evidenceRefs"][number]
  >();
  function adopt({ runId, evidenceId }: SourceRef) {
    evidence.set(JSON.stringify([runId, evidenceId]), { runId, evidenceId });
  }
  sources.forEach(adopt);
  for (const claim of content.claims) {
    if (claim.kind === "observed") adopt(claim.source);
    else if (claim.kind === "estimated") claim.evidence.forEach(adopt);
  }
  return {
    content,
    dependencies: {
      inputRefs: content.inputRefs,
      calculationIds: [...new Set(calculationIds)],
      evidenceRefs: [...evidence.values()],
    },
  };
}

export function bindArtifactNumber(
  input: NumberInput,
  local: ArtifactRef,
): Extract<NumberInput, { kind: "artifact" }> {
  return input.kind === "artifact"
    ? input
    : { kind: "artifact", artifact: local, claimId: input.claimId };
}

export function artifactCalculationIds(
  content: ResearchArtifactInput,
): string[] {
  const ids: string[] = [];
  for (const claim of content.claims)
    if (claim.kind === "estimated" && claim.calculationId !== undefined)
      ids.push(claim.calculationId);
  if ("report" in content.payload && content.payload.report !== undefined) {
    const report = content.payload.report;
    if ("valuation" in report.content && report.content.valuation != null)
      for (const method of report.content.valuation.methods)
        ids.push(
          ...method.calculations.map(({ calculationId }) => calculationId),
        );
    if (
      "targetPrice" in report.content &&
      report.content.targetPrice?.calculationId !== undefined
    )
      ids.push(report.content.targetPrice.calculationId);
    if ("targetPriceScenarios" in report.content)
      for (const scenario of report.content.targetPriceScenarios ?? [])
        if (scenario.targetPrice.calculationId !== undefined)
          ids.push(scenario.targetPrice.calculationId);
  }
  return ids;
}

export function artifactReferences(content: ResearchArtifactInput): {
  artifacts: ArtifactRef[];
  sources: SourceRef[];
  origins: SourceRef[];
  numbers: NumberInput[];
  calculations: string[];
} {
  const refs = {
    artifacts: [] as ArtifactRef[],
    sources: [] as SourceRef[],
    origins: [] as SourceRef[],
    numbers: [] as NumberInput[],
    calculations: artifactCalculationIds(content),
  };
  function statement(
    item: Pick<SupportedStatement, "evidence" | "numbers">,
    draft?: ArtifactRef,
  ): void {
    for (const ref of item.evidence) {
      if ("artifactId" in ref) refs.artifacts.push(ref);
      else refs.sources.push(ref);
    }
    refs.numbers.push(
      ...item.numbers.map((input): NumberInput =>
        draft !== undefined && input.kind === "local"
          ? { kind: "artifact", artifact: draft, claimId: input.claimId }
          : input,
      ),
    );
  }
  function pricing(report: AgentReportContent<"pricing" | "decision_draft">) {
    for (const { artifact } of report.pricingForecasts ?? [])
      refs.artifacts.push(artifact);
    for (const scenario of report.targetPriceScenarios ?? [])
      for (const { artifact } of scenario.pricingForecasts ?? [])
        refs.artifacts.push(artifact);
  }
  function proposal(item: DecisionProposal, draft?: ArtifactRef): void {
    if (item.report && !("rating" in item.report.content))
      pricing(item.report.content);
    for (const thesis of item.thesis) statement(thesis, draft);
    statement(
      {
        evidence: [],
        numbers: [
          ...(item.basePrice === null ? [] : [item.basePrice]),
          ...(item.targetPrice === null ? [] : [item.targetPrice]),
        ],
      },
      draft,
    );
  }
  function decision(item: DecisionResult): void {
    refs.artifacts.push(
      item.draftRef,
      ...item.inputRefs,
      ...item.validation.checkedRefs,
    );
    proposal(item, item.draftRef);
    gaps(item.validation.dataQuality);
  }
  function gaps(values: readonly GapSummary[]): void {
    for (const entry of values) {
      if (entry.kind === "artifact") refs.artifacts.push(entry.artifact);
      else refs.origins.push(entry.source);
    }
  }
  switch (content.kind) {
    case "analysis":
      if (!("schemaVersion" in content.payload))
        content.payload.findings.forEach((item) => statement(item));
      break;
    case "debate":
      if ("schemaVersion" in content.payload) break;
      content.payload.arguments.forEach((item) => statement(item));
      content.payload.rebuttals.forEach((item) => {
        refs.artifacts.push(item.target);
        statement(item);
      });
      break;
    case "risk":
      content.payload.issues.forEach((item) => statement(item));
      break;
    case "pricing":
      pricing(content.payload.report.content);
      break;
    case "plan":
      content.payload.thesis.forEach((item) => statement(item));
      break;
    case "digest":
      gaps(content.payload.gaps);
      refs.artifacts.push(...content.payload.upstreamRefs);
      refs.numbers.push(...content.payload.numbers);
      content.payload.facts.forEach((item) => statement(item));
      content.payload.risks.forEach((item) => statement(item));
      break;
    case "decision_draft":
      proposal(content.payload);
      break;
    case "decision":
      decision(content.payload);
      break;
    case "report":
      refs.artifacts.push(
        ...content.payload.sections,
        ...content.payload.digests,
      );
      decision(content.payload.decision);
      break;
  }
  return refs;
}
