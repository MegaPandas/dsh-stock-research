import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import fs from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";

const samples = 7;
const replayIterations = 10;
const taskCounts = [1, 7, 16];
const timestamp = "2024-01-03T00:00:00.000Z";
const scope = {
  security: {
    id: "US:NVDA",
    market: "US",
    symbol: "NVDA",
    exchange: "NASDAQ",
    currency: "USD",
    timeZone: "America/New_York",
  },
  date: "2024-01-02",
  cutoff: "2024-01-02T21:00:00.000Z",
};

function measure(action, iterations = 1) {
  const read = fs.readFileSync;
  let manifestReads = 0;
  let manifestBytes = 0;
  fs.readFileSync = function (path, ...args) {
    const result = read.call(this, path, ...args);
    if (String(path).endsWith("/manifest.json")) {
      manifestReads++;
      manifestBytes += Buffer.byteLength(result);
    }
    return result;
  };
  let result;
  const start = performance.now();
  try {
    for (let i = 0; i < iterations; i++) result = action();
    return {
      result,
      ms: (performance.now() - start) / iterations,
      manifestReads: manifestReads / iterations,
      manifestBytes: manifestBytes / iterations,
    };
  } finally {
    fs.readFileSync = read;
  }
}

function summarize(values) {
  const median = (items) => items.sort((a, b) => a - b)[items.length >> 1];
  return {
    medianMs: median(values.map(({ ms }) => ms)),
    manifestReadCounts: [
      ...new Set(values.map(({ manifestReads }) => manifestReads)),
    ],
    medianManifestBytes: median(
      values.map(({ manifestBytes }) => manifestBytes),
    ),
  };
}

async function benchmark(directory) {
  const {
    DataRoot,
    RunStore,
    createRunService,
    ArtifactService,
    NumberService,
    DigestService,
    CollectionRunService,
    ExecutionControl,
  } = await import(pathToFileURL(join(directory, "core.mjs")).href);
  const { DispatchBridge } = await import(
    pathToFileURL(join(directory, "runtime.mjs")).href
  );
  const results = [];
  for (const tasks of taskCounts) {
    const path = fs.mkdtempSync(join(tmpdir(), "dsh-execution-control-bench-"));
    const root = new DataRoot(path);
    let control;
    try {
      const store = new RunStore(root);
      const runs = createRunService(store, () => timestamp);
      const artifacts = new ArtifactService(runs, new NumberService(runs));
      const unexpectedWork = () => {
        throw new Error("Recovery must not start a model, source or role");
      };
      const digests = new DigestService(runs, artifacts, unexpectedWork);
      const collections = new CollectionRunService(runs, {
        collectNode: unexpectedWork,
      });
      control = new ExecutionControl(runs, [digests, collections]);
      const resident = new Set();
      new DispatchBridge(
        {
          on: () => () => {},
          agents: { get: (id) => (resident.has(id) ? { id } : undefined) },
        },
        runs,
        {},
        unexpectedWork,
        control,
      );
      const fresh = [];
      const replay = [];
      const live = [];
      // The first fixture warms the exact storage and owner paths outside samples.
      for (let sample = -1; sample < samples; sample++) {
        const definitions = Array.from({ length: tasks + 1 }, (_, i) => ({
          id: `role.${i}`,
          executor: { kind: "role", role: "analyst", specialty: "benchmark" },
          dependsOn: [],
          inputTasks: [],
          outputKinds: ["analysis"],
          dataRequirements: [],
          instructionVersion: 1,
        }));
        const { runId } = runs.open(
          "benchmark",
          {
            definition: { scope, mode: "deep", tasks: definitions },
            versions: {
              plugin: "benchmark",
              mode: "benchmark",
              prompts: {},
              skills: {},
              adapters: {},
              normalization: {},
            },
            inputs: [],
          },
          `open-${sample}`,
        );
        const operation = { runId, identity: "benchmark" };
        const claims = definitions.map(({ id }) => {
          const claim = runs.claim(operation, id, `claim-${id}`);
          runs.bindTaskSession({
            ...claim,
            identity: operation.identity,
            sessionId: `${runId}:${id}`,
          });
          return claim;
        });
        const targets = claims.slice(0, tasks).map(({ taskId, attempt }) => ({
          taskId,
          attempt,
        }));
        const independent = runs.readAttempt(claims.at(-1));
        const before = store.read(runId);
        const liveId = `${runId}:${targets.at(-1).taskId}`;
        resident.add(liveId);
        const blocked = measure(() => {
          try {
            control.recoverInterrupted(operation, targets, "recover");
          } catch (cause) {
            return cause;
          }
          throw new Error("A live session must block the entire recovery");
        }, replayIterations);
        assert.equal(blocked.result.code, "STALE_ATTEMPT");
        assert.deepEqual(store.read(runId), before);
        resident.delete(liveId);
        const recovered = measure(() =>
          control.recoverInterrupted(operation, targets, "recover"),
        );
        assert.deepEqual(recovered.result, { runId, failedAttempts: targets });
        const saved = store.read(runId);
        for (const target of targets) {
          const attempt = runs.readAttempt({ runId, ...target });
          assert.equal(attempt.status, "failed");
          assert.equal(attempt.failure.code, "HOST_INTERRUPTED");
        }
        assert.deepEqual(runs.readAttempt(claims.at(-1)), independent);
        const replayed = measure(
          () => control.recoverInterrupted(operation, targets, "recover"),
          replayIterations,
        );
        assert.deepEqual(replayed.result, recovered.result);
        assert.deepEqual(store.read(runId), saved);
        if (sample >= 0) {
          fresh.push(recovered);
          replay.push(replayed);
          live.push(blocked);
        }
      }
      results.push({
        tasks,
        liveRejection: summarize(live),
        recovery: summarize(fresh),
        receiptReplay: summarize(replay),
      });
    } finally {
      try {
        await control?.close();
      } finally {
        root.close();
        fs.rmSync(path, { recursive: true, force: true });
      }
    }
  }
  return { directory, results };
}

const directories = process.argv.slice(2);
if (directories.length === 0) directories.push("dist");
const builds = [];
for (const directory of directories)
  builds.push(await benchmark(resolve(directory)));
console.log(
  JSON.stringify(
    {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model,
      samples,
      replayIterations,
      workload:
        "real run storage and execution control; host session liveness stub; one unaffected task; no source or model calls",
      builds,
    },
    null,
    2,
  ),
);
