import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { ResearchScope } from "../../contracts/data.js";
import type { MemoryRef } from "../../contracts/memory.js";
import type { QueryMemoryReturns } from "../../contracts/memory-service.js";
import type { QueryPolicy } from "../../contracts/query.js";
import type { RunReader } from "../../contracts/run-access.js";
import type { SourceHealth } from "../../contracts/sources.js";
import { agentInput } from "../../host/agent-protocol/input.js";
import { createSubmission } from "../../host/agent-protocol/submission.js";
import { ArtifactInputs } from "../../services/artifact-inputs.js";
import { createReportReader } from "../report-reader.js";
import type { ReviewInput } from "../review-input.js";
import { ReviewSession, type ReviewSessionPorts } from "../review-session.js";
import { createReviewTools } from "./tools.js";
import {
  compareOperatingForecasts,
  renderOperatingComparisons,
} from "./operating.js";
import type { CollectionAccess } from "../../contracts/collection.js";
import type { ResearchArtifactVersion } from "../../contracts/artifact-payloads.js";

export interface ReviewRequestPorts {
  runs: Pick<
    RunReader,
    "readArtifact" | "readEvidence" | "readInputs" | "referenceContext"
  >;
  memory: ReviewSessionPorts["memory"];
  queryReturns: QueryMemoryReturns;
  collectFundamentals: (
    scope: ResearchScope,
    signal: AbortSignal,
  ) => ReturnType<CollectionAccess["collectNode"]>;
  sourceHealth(scope: ResearchScope): readonly SourceHealth[];
  policy: QueryPolicy;
  recallTool(): ToolDefinition;
  healthTool(): ToolDefinition;
}
export interface PreparedReview {
  scope: ResearchScope;
  tools: readonly ToolDefinition[];
  input: ReturnType<typeof agentInput>;
  result(): { ref: MemoryRef; outcome: string; note: string };
}

export async function prepareReviewRequest(
  ports: ReviewRequestPorts,
  input: ReviewInput,
  signal: AbortSignal,
): Promise<PreparedReview> {
  signal.throwIfAborted();
  const inputs = new ArtifactInputs(ports.runs);
  const fixedInputs = inputs.closure(input.outputRefs);
  const reports = fixedInputs.filter(
    ({ content }) => content.kind !== "collection",
  );
  const fundamentals = reports.find(
    ({ taskId }) => taskId === "analysis.fundamentals",
  ) as ResearchArtifactVersion | undefined;
  const content = fundamentals?.content;
  const forecasts =
    content?.kind === "analysis" && "report" in content.payload
      ? (content.payload.report.content.operatingForecasts ?? [])
      : [];
  const operatingComparisons =
    forecasts.length === 0
      ? []
      : compareOperatingForecasts(
          forecasts,
          inputs
            .closure(fundamentals!.content.inputRefs)
            .flatMap(({ content }) =>
              content.kind === "collection"
                ? content.payload.snapshot.packets.map(
                    ({ envelope }) => envelope.data,
                  )
                : [],
            ),
          forecasts.some(
            ({ forecast }) => forecast.periodEnd <= input.scope.date,
          )
            ? await ports.collectFundamentals(input.scope, signal)
            : null,
          input.scope,
        );
  const currentReports = input.outputRefs.map((ref) => inputs.artifact(ref));
  const reader = createReportReader(reports, []);
  const selectedDecision =
    currentReports.find(({ content }) => content.kind === "decision") ??
    currentReports.find(({ content }) => content.kind === "decision_draft");
  let referencePrice: { value: number; unit: string } | null = null;
  if (
    selectedDecision?.content.kind === "decision" ||
    selectedDecision?.content.kind === "decision_draft"
  ) {
    const { basePrice } = selectedDecision.content.payload;
    if (basePrice !== null) {
      const local =
        selectedDecision.content.kind === "decision"
          ? selectedDecision.content.payload.draftRef
          : selectedDecision.ref;
      const { claim } = inputs.number(basePrice, local);
      referencePrice = { value: claim.value, unit: claim.unit };
    }
  }
  const session = new ReviewSession(
    input,
    currentReports
      .filter(
        ({ content }) =>
          content.kind === "decision" || content.kind === "report",
      )
      .map(({ ref }) => ref),
    { memory: ports.memory, queryReturns: ports.queryReturns },
  );
  const submission = createSubmission("review", (report, exec) => {
    signal.throwIfAborted();
    return session.submit(
      report,
      exec.agent!.id,
      exec.callId,
      exec.signal,
      renderOperatingComparisons(operatingComparisons),
    );
  });
  return {
    scope: input.scope,
    tools: [
      ports.healthTool(),
      ports.recallTool(),
      ...createReviewTools(session, input.scope, ports.policy),
      reader.tool,
      submission.tool,
    ],
    input: agentInput({
      scope: input.scope,
      task: { role: "review", objective: input.question },
      context: {
        runId: input.runId,
        originalScope: input.originalScope,
        referencePrice,
        operatingComparisons,
        reportCatalog: reader.catalog,
        availableSources: ports
          .sourceHealth(input.scope)
          .filter((source) => source.capability !== null),
      },
    }),
    result() {
      const ref = submission.result();
      const entry = ports.memory.read(ref);
      return { ref, outcome: entry.outcome, note: entry.note };
    },
  };
}
