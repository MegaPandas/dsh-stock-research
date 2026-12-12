import { isDeepStrictEqual } from "node:util";
import { PRICING_SECTIONS } from "../../contracts/agent-reports.js";
import type {
  AgentReportContent,
  PricingForecastReference,
} from "../../contracts/agent-reports.js";
import type {
  ArtifactCommitInput,
  ArtifactVersion,
  DecisionDraftValidation,
} from "../../contracts/artifacts.js";
import type {
  ResearchArtifactInput,
  ResearchArtifactVersion,
} from "../../contracts/artifact-payloads.js";
import type { ArtifactRef, SourceRef } from "../../contracts/data.js";
import { ResearchError } from "../../contracts/errors.js";
import type { NumberCheck, NumberChecker } from "../../contracts/numbers.js";
import type { EvidenceData } from "../../contracts/query.js";
import type {
  ArtifactCommitResult,
  TaskOperation,
} from "../../contracts/runs.js";
import type { RegisteredEvidenceRecord } from "../../contracts/task-data.js";
import { parseArtifactInput } from "../../artifacts/schema.js";
import {
  fixedOperatingForecasts,
  isStageReport,
} from "../../artifacts/analysis-report.js";
import {
  artifactReferences,
  prepareArtifactCommit,
} from "../../artifacts/references.js";
import { EvidenceTimeError, verifyEvidence } from "../../evidence/checks.js";
import { readPointer, SelectorError } from "../../json/pointer.js";
import { referenceField } from "../../evidence/fields.js";
import { artifactKey } from "../../contracts/artifact-identity.js";
import type {
  RunCommands,
  RunReader,
  RunReferenceContext,
} from "../../contracts/run-access.js";
import type { ValuationCalculation } from "../../contracts/valuation.js";
import { ArtifactInputs } from "../artifact-inputs.js";
import {
  assessDecisionBasics,
  selectDecisionInputs,
} from "../decision-basics.js";
import { checkDecisionRequirements } from "./requirements.js";
import { validateOperatingForecasts } from "./operating-forecasts.js";
import { createValuationReader } from "../valuation/records.js";
import {
  validateCalculatedReport,
  validateCalculatedTarget,
} from "../valuation/reports.js";

function invalid(detail: string): never {
  throw new ResearchError("INVALID_ARTIFACT", detail);
}

function validatePricingForecasts(
  report: AgentReportContent<"decision_draft" | "pricing">,
  fixed: readonly ResearchArtifactVersion[],
) {
  const available = fixedOperatingForecasts(fixed);
  function check(path: string, references: PricingForecastReference[] = []) {
    if (available.length > 0 && references.length === 0)
      throw new ResearchError(
        "INVALID_INPUT",
        `${path}: cite at least one fixed operating forecast when pricing.`,
      );
    for (const reference of references)
      if (
        !available.some(
          ({ locator, artifact }) =>
            artifactKey(artifact) === artifactKey(reference.artifact) &&
            locator.taskId === reference.taskId &&
            locator.table === reference.table &&
            locator.field === reference.field &&
            locator.periodStart === reference.periodStart &&
            locator.periodEnd === reference.periodEnd,
        )
      )
        throw new ResearchError(
          "INVALID_INPUT",
          `${path}: each citation must match a forecast in the fixed fundamentals report.`,
        );
  }
  if (report.targetPrice !== null)
    check("pricingForecasts", report.pricingForecasts);
  else if (report.pricingForecasts?.length)
    throw new ResearchError(
      "INVALID_INPUT",
      "pricingForecasts: place conditional citations inside targetPriceScenarios when targetPrice is null.",
    );
  for (const [index, scenario] of (report.targetPriceScenarios ?? []).entries())
    check(
      `targetPriceScenarios[${index}].pricingForecasts`,
      scenario.pricingForecasts,
    );
}

export class ArtifactNumberError extends ResearchError {
  constructor(readonly checks: NumberCheck[]) {
    super(
      "NUMBER_MISMATCH",
      "Artifact numeric claims did not pass validation.",
    );
  }
}

export class ArtifactService {
  constructor(
    private readonly runs: Pick<
      RunReader,
      | "readDefinition"
      | "referenceContext"
      | "readEvidence"
      | "readArtifact"
      | "readInput"
      | "readInputs"
    > &
      Pick<RunCommands, "artifactForCall" | "commitArtifact">,
    private readonly numbers: Pick<NumberChecker, "checkNumbersBatch">,
  ) {}

  submitArtifact(
    operation: TaskOperation,
    contents: unknown,
    requestId: string,
  ): ArtifactCommitResult {
    const saved = this.runs.artifactForCall(operation, contents, requestId);
    if (saved !== null) return saved;
    const checked = this.validateArtifact(operation, contents, requestId);
    return this.runs.commitArtifact(
      operation,
      checked.artifacts,
      requestId,
      checked.decisionValidation,
    );
  }

  /** Validate a draft against a fixed task attempt without publishing or changing its lifecycle. */
  validateArtifact(
    operation: TaskOperation,
    contents: unknown,
    contentId: string,
  ): {
    artifacts: ArtifactCommitInput[];
    decisionValidation?: DecisionDraftValidation;
  } {
    if (!Array.isArray(contents) || contents.length === 0)
      invalid("A submission requires the complete artifact array.");
    const captured = structuredClone(contents.map(parseArtifactInput));
    const definition = this.runs.readDefinition(operation.runId);
    const task = definition.tasks.find(({ id }) => id === operation.taskId)!;
    const valuation = task.valuation;
    const context = this.runs.referenceContext(operation.runId);
    const calculations = createValuationReader(
      this.runs,
      operation.runId,
      context,
    );
    for (const content of captured) {
      if (content.kind === "analysis") {
        const report =
          "report" in content.payload
            ? content.payload.report.content
            : undefined;
        const forecasts = report?.operatingForecasts;
        if (
          task.id === "analysis.fundamentals" &&
          task.instructionVersion >= 3 &&
          forecasts === undefined
        )
          throw new ResearchError(
            "INVALID_INPUT",
            "Include operatingForecasts in the fundamentals report.",
          );
        if (forecasts !== undefined)
          validateOperatingForecasts(
            this.runs,
            context,
            operation,
            forecasts,
            report!.handoff.limitations,
          );
      }
      if (
        ((valuation === "research" && content.kind === "analysis") ||
          (valuation === "decision" && content.kind === "decision_draft")) &&
        !("report" in content.payload)
      )
        invalid(
          "This task requires a report referencing saved valuation calculation results.",
        );
      if (content.kind === "pricing") {
        validateCalculatedReport(
          calculations,
          content.payload.report,
          "pricing",
        );
        validatePricingForecasts(
          content.payload.report.content,
          new ArtifactInputs(this.runs).closure(
            context.attempt(operation.taskId, operation.attempt).inputRefs,
          ),
        );
      }
      if (content.kind === "analysis" && "report" in content.payload)
        validateCalculatedReport(
          calculations,
          content.payload.report,
          valuation,
        );
      if (
        content.kind === "decision_draft" &&
        content.payload.report !== undefined
      ) {
        if ("rating" in content.payload.report.content)
          invalid(
            "Decision submission requires the current calculated report contract.",
          );
        validateCalculatedReport(
          calculations,
          content.payload.report,
          valuation,
        );
        validateCalculatedTarget(
          content.payload,
          content.claims,
          definition.scope.security.currency,
        );
        if (valuation === "decision") {
          const report = content.payload.report.content;
          const questions = definition.brief?.questions ?? [];
          const answers = report.questionAnswers ?? [];
          if (
            questions.length !== answers.length ||
            answers.some(({ question }, index) => question !== questions[index])
          )
            throw new ResearchError(
              "INVALID_INPUT",
              "questionAnswers must cover the recorded research questions exactly once in order.",
            );
          const fixed = new ArtifactInputs(this.runs).closure(
            context.attempt(operation.taskId, operation.attempt).inputRefs,
          );
          const pricing = fixed.find(
            ({ content }) => content.kind === "pricing",
          )?.content;
          if (pricing?.kind === "pricing") {
            for (const key of PRICING_SECTIONS)
              if (
                !isDeepStrictEqual(
                  report[key],
                  pricing.payload.report.content[key],
                )
              )
                invalid(
                  `Decision ${key} must match the fixed pricing proposal.`,
                );
          } else validatePricingForecasts(report, fixed);
        }
      }
    }
    const artifacts = this.checkReferences(
      operation,
      captured,
      context,
      calculations.read,
    );
    const checks = this.numbers.checkNumbersBatch(
      operation,
      captured.flatMap((content, index) =>
        isStageReport(content) && content.claims.length === 0
          ? []
          : [
              {
                kind: "pending" as const,
                contentId: `${contentId}/${index}`,
                content,
              },
            ],
      ),
      {
        references: context,
        readCalculation: calculations.read,
        readSavedCalculation: calculations.readSaved,
      },
    );
    if (checks.some((check) => !check.passed))
      throw new ArtifactNumberError(checks);
    const draft = captured.find((content) => content.kind === "decision_draft");
    if (draft === undefined) return { artifacts };
    const pending: ResearchArtifactVersion = {
      ref: {
        runId: operation.runId,
        artifactId: "pending:decision-draft",
        revision: 1,
      },
      taskId: operation.taskId,
      attempt: operation.attempt,
      producerSessionId: operation.sessionId,
      createdAt: context.scope.cutoff,
      schemaVersion: 1,
      content: draft,
    };
    const inputs = new ArtifactInputs(this.runs, [pending]);
    const selected = selectDecisionInputs([
      pending,
      ...draft.inputRefs.map((ref) => inputs.artifact(ref)),
    ]);
    const basics = assessDecisionBasics(context.scope, selected, inputs);
    const warnings = [...basics.warnings];
    try {
      checkDecisionRequirements(
        definition.tasks,
        [...context.outputRefs.map((ref) => inputs.artifact(ref)), pending],
        inputs,
        context.scope.cutoff,
      );
    } catch (cause) {
      if (
        !(cause instanceof ResearchError) ||
        cause.code !== "DATA_INSUFFICIENT"
      )
        throw cause;
      warnings.push(cause.message);
    }
    return {
      artifacts,
      decisionValidation: {
        version: 2,
        computedReturn: basics.computedReturn,
        warnings: [...new Set(warnings)],
      },
    };
  }

  private checkReferences(
    operation: TaskOperation,
    contents: ResearchArtifactInput[],
    context: RunReferenceContext,
    readCalculation: (id: string) => ValuationCalculation,
  ): ArtifactCommitInput[] {
    const attempt = context.attempt(operation.taskId, operation.attempt);
    const registered = new Set(
      context.artifacts.map((entry) => artifactKey(entry.ref)),
    );
    const artifacts = new Map<string, ArtifactVersion>();
    const evidence = new Map<string, RegisteredEvidenceRecord<EvidenceData>>();
    const checkedSources = new Set<string>();
    const commits: ArtifactCommitInput[] = [];
    const sourceRecord = (ref: SourceRef) => {
      if (ref.runId !== context.runId)
        invalid("Payload evidence must belong to the authorized run.");
      const entry = context.evidence.find(
        (entry) => entry.evidenceId === ref.evidenceId,
      );
      if (entry === undefined) invalid("Payload evidence is not registered.");
      let record = evidence.get(ref.evidenceId);
      if (record === undefined) {
        record = this.runs.readEvidence<EvidenceData>(ref);
        evidence.set(ref.evidenceId, record);
      }
      return { entry, record };
    };
    for (const content of contents) {
      const declared = new Set(content.inputRefs.map(artifactKey));
      const allowArtifact = (ref: ArtifactRef): ArtifactVersion => {
        if (ref.runId !== context.runId || !registered.has(artifactKey(ref)))
          invalid(
            "An artifact input must be registered in the authorized run.",
          );
        if (!declared.has(artifactKey(ref)))
          invalid(
            "Every adopted artifact version must be declared in inputRefs.",
          );
        const key = artifactKey(ref);
        let version = artifacts.get(key);
        if (version === undefined) {
          version = this.runs.readArtifact(ref);
          artifacts.set(key, version);
        }
        return version;
      };
      for (const ref of content.inputRefs) allowArtifact(ref);
      for (const ref of attempt.inputRefs)
        if (!declared.has(artifactKey(ref)))
          invalid(
            "The claimed default input version is missing from inputRefs.",
          );
      const claimIds = new Set(content.claims.map((claim) => claim.id));
      for (const match of content.body.matchAll(/\{\{number:([^{}]+)\}\}/g))
        if (!claimIds.has(match[1]!))
          invalid(`Body placeholder refers to missing claim ${match[1]}.`);
      if (
        /\{\{number\b/.test(
          content.body.replace(/\{\{number:([^{}]+)\}\}/g, ""),
        )
      )
        invalid("Malformed body number placeholder.");
      const refs = artifactReferences(content);
      for (const id of refs.calculations) readCalculation(id);
      for (const ref of refs.artifacts) allowArtifact(ref);
      if (content.kind === "digest") {
        const upstream = new Set(content.payload.upstreamRefs.map(artifactKey));
        if (
          upstream.size !== declared.size ||
          [...declared].some((key) => !upstream.has(key))
        )
          invalid("Digest upstreamRefs must match inputRefs.");
      }
      for (const input of refs.numbers) {
        if (input.kind === "local") {
          if (!claimIds.has(input.claimId))
            invalid(`Payload refers to missing local claim ${input.claimId}.`);
        } else {
          const version = allowArtifact(input.artifact);
          if (
            !version.content.claims.some((claim) => claim.id === input.claimId)
          )
            invalid(
              "Payload numeric input is absent from its fixed artifact version.",
            );
        }
      }
      for (const ref of refs.sources) {
        const key = JSON.stringify(ref);
        if (checkedSources.has(key)) continue;
        const { entry, record } = sourceRecord(ref);
        if (!context.attempt(entry.taskId, entry.attempt).current)
          invalid("Payload evidence belongs to a superseded attempt.");
        try {
          verifyEvidence(
            context.scope,
            record.envelope,
            ref,
            referenceField(record.envelope, ref.selector),
            [],
            record.snapshotAt,
          );
        } catch (cause) {
          if (
            !(cause instanceof SelectorError) &&
            !(cause instanceof EvidenceTimeError)
          )
            throw cause;
          throw new ResearchError(
            "INVALID_ARTIFACT",
            `Invalid payload evidence: ${cause.message}`,
            { cause },
          );
        }
        checkedSources.add(key);
      }
      for (const ref of refs.origins) {
        try {
          readPointer(sourceRecord(ref).record.envelope, ref.selector);
        } catch (cause) {
          if (!(cause instanceof SelectorError)) throw cause;
          throw new ResearchError("INVALID_ARTIFACT", cause.message, { cause });
        }
      }
      commits.push(
        prepareArtifactCommit(content, refs.calculations, refs.sources),
      );
    }
    return commits;
  }
}
