import type { ResearchArtifactVersion } from "../contracts/artifact-payloads.js";
import type { ResearchScope } from "../contracts/data.js";
import type { MemoryAccess } from "../contracts/memory-service.js";
import type { RunReader } from "../contracts/run-access.js";
import type { RunInput } from "../contracts/runs.js";

const PRIOR_RESEARCH_INPUT = "stock-research:prior-research";

export interface PriorResearchCandidate {
  runId: string;
  scope: ResearchScope;
  status: string;
  completedAt: string | null;
}

export function capturePriorResearch(
  runs: Pick<RunReader, "readRunWithReports" | "readArtifact">,
  memory: Pick<MemoryAccess, "recall">,
  scope: ResearchScope,
  candidates: readonly PriorResearchCandidate[],
): RunInput | null {
  const prior = candidates
    .filter(
      (run) =>
        run.status === "completed" &&
        run.scope.security.id === scope.security.id &&
        run.scope.cutoff < scope.cutoff &&
        run.completedAt !== null &&
        run.completedAt <= scope.cutoff,
    )
    .sort(
      (left, right) =>
        right.scope.cutoff.localeCompare(left.scope.cutoff) ||
        right.completedAt!.localeCompare(left.completedAt!) ||
        left.runId.localeCompare(right.runId),
    )[0];
  if (prior === undefined) return null;
  const reports = runs.readRunWithReports(prior.runId)
    .reports as ResearchArtifactVersion[];
  const fundamentals = reports.find(
    ({ taskId }) => taskId === "analysis.fundamentals",
  )?.content;
  const analysis =
    fundamentals?.kind === "analysis" && "report" in fundamentals.payload
      ? fundamentals.payload.report.content
      : undefined;
  const decision = reports.find(
    ({ content }) => content.kind === "decision",
  )?.content;
  if (decision?.kind !== "decision") return null;
  const { targetPrice, basePrice, draftRef, rating, horizonEndDate } =
    decision.payload;
  const price = (input: typeof basePrice) => {
    if (input === null) return null;
    const artifact = runs.readArtifact(
      input.kind === "local" ? draftRef : input.artifact,
    );
    const claim = artifact.content.claims.find(
      ({ id }) => id === input.claimId,
    );
    return claim === undefined
      ? null
      : { value: claim.value, unit: claim.unit };
  };
  const baseline = analysis?.valuation?.methods[0];
  const decisionReport = decision.payload.report?.content;
  const [review] = memory.recall(scope, {
    runId: prior.runId,
    text: null,
    limit: 1,
  });
  return {
    name: PRIOR_RESEARCH_INPUT,
    content: {
      runId: prior.runId,
      researchDate: prior.scope.date,
      review:
        review === undefined
          ? null
          : {
              ref: { ...review.ref },
              recordedAt: review.content.recordedAt,
              outcome: review.content.outcome,
              note: review.content.note,
            },
      cutoff: prior.scope.cutoff,
      completedAt: prior.completedAt,
      forecasts: analysis?.operatingForecasts ?? [],
      legacyOutlook:
        analysis?.operatingForecasts === undefined
          ? (analysis?.outlook ?? null)
          : null,
      valuationBaseline:
        baseline?.valueRange == null
          ? null
          : { methodId: baseline.methodId, ...baseline.valueRange },
      referencePrice: price(basePrice),
      targetPrice: price(targetPrice),
      targetPriceBasis:
        decisionReport !== undefined && "valuation" in decisionReport
          ? (decisionReport.valuation?.targetPriceBasis ?? null)
          : null,
      rating,
      horizonEndDate,
    },
  };
}

export function readPriorResearch(
  runs: Pick<RunReader, "inputCatalog" | "readInput">,
  runId: string,
): RunInput["content"] {
  const input = runs
    .inputCatalog(runId)
    .inputs.find(({ name }) => name === PRIOR_RESEARCH_INPUT);
  return input === undefined
    ? null
    : runs.readInput<RunInput["content"]>(runId, input.ref);
}
