import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { capturePriorResearch } from "../../src/app/prior-research.js";
import { RunStore } from "../../src/runs/store.js";
import { DataRoot } from "../../src/storage/data-root.js";
import { createRunService } from "../../src/services/run/index.js";
import {
  copyCompletedV4Run,
  COMPLETED_V4_RUN_ID,
} from "../fixtures/completed-run.js";

it("reads only matching manifests and propagates errors for the requested security", () => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-prior-research-"));
  const root = new DataRoot(directory);
  try {
    const manifest = copyCompletedV4Run(directory);
    const runs = createRunService(
      new RunStore(root),
      () => "2024-02-01T00:00:00.000Z",
    );
    const { scope } = runs.readRunView(COMPLETED_V4_RUN_ID);
    expect(runs.priorResearchCandidates(scope)).toMatchObject([
      { runId: COMPLETED_V4_RUN_ID },
    ]);
    writeFileSync(manifest, "unreadable");
    expect(
      runs.priorResearchCandidates({
        ...scope,
        security: { ...scope.security, id: "US:MSFT", symbol: "MSFT" },
      }),
    ).toEqual([]);
    expect(() => runs.priorResearchCandidates(scope)).toThrowError(
      expect.objectContaining({ code: "STORAGE_FAILED" }),
    );
  } finally {
    root.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("excludes a past scope whose decision only became available after the new cutoff", () => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-prior-research-"));
  const root = new DataRoot(directory);
  try {
    copyCompletedV4Run(directory);
    const runs = createRunService(
      new RunStore(root),
      () => "2024-02-01T00:00:00.000Z",
    );
    const run = runs.readRunView(COMPLETED_V4_RUN_ID);
    const candidates = [
      {
        ...run,
        completedAt: "2024-01-04T00:00:00.000Z",
      },
    ];
    expect(
      capturePriorResearch(
        runs,
        { recall: () => [] },
        { ...run.scope, cutoff: "2024-01-03T23:59:59.999Z" },
        candidates,
      ),
    ).toBeNull();
    expect(
      capturePriorResearch(
        runs,
        { recall: () => [] },
        {
          ...run.scope,
          date: "2024-02-01",
          cutoff: "2024-02-01T00:00:00.000Z",
        },
        candidates,
      ),
    ).toMatchObject({
      name: "stock-research:prior-research",
      content: {
        runId: COMPLETED_V4_RUN_ID,
        forecasts: [],
        review: null,
        referencePrice: { value: 100, unit: "USD/share" },
        targetPrice: { value: 120, unit: "USD/share" },
      },
    });
  } finally {
    root.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
