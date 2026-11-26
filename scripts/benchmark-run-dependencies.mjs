import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import fs from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";

assert.equal(
  process.argv.length,
  4,
  "Usage: node scripts/benchmark-run-dependencies.mjs <baseline-core> <candidate-core>",
);
const paths = {
  baseline: resolve(process.argv[2]),
  candidate: resolve(process.argv[3]),
};
const cores = Object.fromEntries(
  await Promise.all(
    Object.entries(paths).map(async ([name, path]) => [
      name,
      await import(pathToFileURL(path).href),
    ]),
  ),
);
const samples = 5;
const warmups = 1;
const chainIds = Array.from({ length: 21 }, (_, i) => `analysis.${i}`);
const independentId = "analysis.independent";
const taskIds = [...chainIds, independentId];
const now = "2024-01-03T00:00:00.000Z";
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
const observation = {
  envelope: {
    dataset: "market",
    data: {
      currency: "USD",
      adjustment: "split_adjusted",
      bars: [
        {
          date: scope.date,
          asOf: scope.cutoff,
          availableAt: scope.cutoff,
          sessionComplete: true,
          open: 100,
          high: 101,
          low: 99,
          close: 100,
          volume: 1000,
        },
      ],
    },
    asOf: scope.cutoff,
    availableAt: scope.cutoff,
    retrievedAt: scope.cutoff,
    cutoff: scope.cutoff,
    ageMs: 0,
    stale: false,
    historicalKnowledge: "verified",
    source: {
      provider: "fixture",
      url: "https://example.invalid/market",
      adapterVersion: "1",
      normalizationVersion: "1",
    },
  },
  candidates: [],
};

function measure(action) {
  const original = fs.readFileSync;
  const reads = {
    manifest: { count: 0, bytes: 0 },
    artifact: { count: 0, bytes: 0 },
    otherContent: { count: 0, bytes: 0 },
  };
  fs.readFileSync = function (path, ...args) {
    const value = original.call(this, path, ...args);
    const filename = String(path);
    const category = filename.endsWith("/manifest.json")
      ? "manifest"
      : /\/artifacts\/.*\.json$/.test(filename)
        ? "artifact"
        : /\/(?:inputs|evidence)\/.*\.json$/.test(filename)
          ? "otherContent"
          : null;
    if (category !== null) {
      reads[category].count++;
      reads[category].bytes += Buffer.byteLength(value);
    }
    return value;
  };
  try {
    const start = performance.now();
    const result = action();
    return { result, ms: performance.now() - start, reads };
  } finally {
    fs.readFileSync = original;
  }
}

function summarize(values) {
  function distribution(numbers) {
    const sorted = numbers.toSorted((a, b) => a - b);
    return {
      median: sorted[Math.floor(sorted.length / 2)],
      range: [sorted[0], sorted.at(-1)],
    };
  }
  return {
    ms: distribution(values.map((value) => value.ms)),
    manifestBytes: distribution(values.map((value) => value.manifestBytes)),
    reads: Object.fromEntries(
      ["manifest", "artifact", "otherContent"].map((category) => [
        category,
        Object.fromEntries(
          ["count", "bytes"].map((metric) => [
            metric,
            distribution(values.map((value) => value.reads[category][metric])),
          ]),
        ),
      ]),
    ),
  };
}

function definition() {
  return {
    scope,
    mode: "quick",
    tasks: taskIds.map((id, i) => {
      // Alternate static edges and edges disclosed only by artifact content.
      const upstream =
        i > 0 && i < chainIds.length && i % 2 === 1 ? [chainIds[i - 1]] : [];
      return {
        id,
        executor: { kind: "role", role: "analyst", specialty: "benchmark" },
        dependsOn: upstream,
        inputTasks: upstream,
        outputKinds: ["analysis"],
        dataRequirements: [],
        instructionVersion: 1,
      };
    }),
  };
}

function normalizer(run) {
  const identifiers = new Map([[run.runId, "run"]]);
  identifiers.set(run.definitionRef.id, "definition");
  for (const input of run.inputs)
    identifiers.set(input.ref.id, `input:${input.name}`);
  for (const artifact of run.artifacts)
    identifiers.set(artifact.ref.artifactId, `artifact:${artifact.taskId}`);
  for (const evidence of run.evidence)
    identifiers.set(evidence.evidenceId, `evidence:${evidence.taskId}`);
  function normalize(value) {
    if (typeof value === "string") {
      for (const [id, label] of identifiers)
        value = value.replaceAll(id, label);
      return value;
    }
    if (Array.isArray(value)) return value.map(normalize);
    if (value !== null && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, normalize(child)]),
      );
    return value;
  }
  return normalize;
}

function snapshot(store, runs, runId, runDirectory) {
  const manifest = store.read(runId);
  const normalize = normalizer(manifest);
  const {
    runId: id,
    revision,
    scope: runScope,
    mode,
    definition: runDefinition,
    inputs,
    status,
    tasks,
    evidence,
    versions,
    createdAt,
    updatedAt,
    completedAt,
    blockReasons,
    lineage,
  } = manifest;
  const observable = {
    runId: id,
    revision,
    scope: runScope,
    mode,
    definition: runDefinition,
    inputs,
    status,
    tasks,
    evidence,
    versions,
    createdAt,
    updatedAt,
    completedAt,
    blockReasons,
    lineage,
  };
  const reportsDirectory = join(runDirectory, "reports");
  const reports = Object.fromEntries(
    fs
      .readdirSync(reportsDirectory)
      .sort()
      .map((name) => [
        name,
        fs.readFileSync(join(reportsDirectory, name), "utf8"),
      ]),
  );
  const contents = [
    manifest.definitionRef,
    ...manifest.inputs.map(({ ref }) => ref),
  ].map((ref) => ({ ref, content: store.readContent(runId, ref) }));
  const artifacts = manifest.artifacts.map(({ ref }) => runs.readArtifact(ref));
  return {
    manifest,
    reports,
    artifacts,
    normalized: normalize({
      manifest: observable,
      contents,
      artifacts,
      reports,
    }),
    normalize,
  };
}

function trial(version, bodyBytes, control) {
  const core = cores[version];
  const directory = fs.mkdtempSync(join(tmpdir(), "dsh-dependency-bench-"));
  let root;
  try {
    root = new core.DataRoot(directory);
    const store = new core.RunStore(root);
    const runs = core.createRunService(store, () => now);
    const body = "x".repeat(bodyBytes);
    const { runId } = runs.open(
      "benchmark",
      {
        definition: definition(),
        versions: {
          plugin: "benchmark",
          mode: "benchmark",
          prompts: {},
          skills: {},
          adapters: {},
          normalization: {},
        },
        inputs: [{ name: "fixed", content: { body } }],
        instructions: taskIds.map((taskId) => ({
          taskId,
          instruction: `Fixed instruction ${taskId}`,
        })),
      },
      "open",
    );
    const runDirectory = join(
      directory,
      "runs",
      scope.date,
      `US_NVDA-quick-${runId}`,
    );
    const manifestPath = join(runDirectory, "manifest.json");
    const refs = new Map();
    const observations = new Map();
    const expectedContents = new Map();
    let committed;
    // Prepare the independent branch before the measured final chain submission.
    for (const taskId of [independentId, ...chainIds]) {
      const i = chainIds.indexOf(taskId);
      const claim = runs.claim(
        { runId, identity: "benchmark" },
        taskId,
        `claim-${taskId}`,
      );
      const operation = {
        ...claim,
        identity: "benchmark-worker",
        sessionId: null,
      };
      if (i >= 0 && i % 2 === 1)
        observations.set(
          taskId,
          runs.recordEvidence(
            operation,
            { dataset: "market", provider: "fixture", parameters: {} },
            observation,
            "market",
          ),
        );
      const adopted = observations.get(chainIds[i - 1]);
      const content = {
        kind: "analysis",
        title: `Analysis ${taskId}`,
        body,
        inputRefs: i > 0 && i % 2 === 0 ? [refs.get(chainIds[i - 1])] : [],
        claims:
          adopted === undefined
            ? []
            : [
                {
                  id: "close",
                  kind: "observed",
                  value: 100,
                  unit: "USD/share",
                  source: { ...adopted, selector: "/data/bars/0/close" },
                },
              ],
        payload: {},
      };
      expectedContents.set(taskId, content);
      const commit = () =>
        runs.commitArtifact(
          operation,
          core.prepareArtifactCommit === undefined
            ? [content]
            : [core.prepareArtifactCommit(content, [])],
          `submit-${taskId}`,
        );
      const measured =
        taskId === chainIds.at(-1) ? measure(commit) : { result: commit() };
      refs.set(taskId, measured.result.refs[0]);
      assert.deepEqual(
        runs.readArtifact(measured.result.refs[0]).content,
        content,
      );
      if (taskId === chainIds.at(-1))
        committed = {
          ...measured,
          manifestBytes: fs.statSync(manifestPath).size,
        };
    }
    const before = snapshot(store, runs, runId, runDirectory);
    assert.equal(before.manifest.status, "active");
    for (const task of before.manifest.tasks) {
      assert.equal(task.status, "succeeded");
      assert.equal(task.attempts.length, 1);
      assert.equal(task.attempts[0].status, "succeeded");
      assert.ok(before.reports[`${task.taskId}.md`].includes(body));
    }
    const operation = { runId, identity: "benchmark" };
    const controlled = measure(() =>
      control === "redo"
        ? runs.redo(operation, chainIds[0], "control")
        : runs.cancelTask(
            operation,
            { taskId: chainIds[0], expectedAttempt: 1, reason: "benchmark" },
            "control",
          ),
    );
    controlled.manifestBytes = fs.statSync(manifestPath).size;
    assert.deepEqual(controlled.result.affectedTasks, chainIds);
    assert.deepEqual(controlled.result.stopAttempts, []);
    assert.deepEqual(
      controlled.result.invalidatedRefs,
      chainIds.map((id) => refs.get(id)),
    );
    if (control === "cancelTask") assert.equal(controlled.result.attempt, 1);
    const after = snapshot(store, runs, runId, runDirectory);
    assert.equal(after.manifest.revision, before.manifest.revision + 1);
    assert.equal(after.manifest.status, "active");
    for (const task of after.manifest.tasks) {
      const previous = before.manifest.tasks.find(
        (entry) => entry.taskId === task.taskId,
      );
      if (task.taskId === independentId) {
        assert.deepEqual(task, previous);
        continue;
      }
      assert.equal(task.status, control === "redo" ? "pending" : "cancelled");
      assert.deepEqual(task.outputRefs, []);
      assert.equal(task.attempts.length, 1);
      assert.deepEqual(task.attempts[0], {
        ...previous.attempts[0],
        status: "invalidated",
      });
    }
    assert.deepEqual(after.reports, {
      [`${independentId}.md`]: before.reports[`${independentId}.md`],
    });
    assert.deepEqual(after.artifacts, before.artifacts);
    for (const artifact of after.artifacts)
      assert.deepEqual(artifact.content, expectedContents.get(artifact.taskId));
    assert.deepEqual(
      runs.readInputs(
        runId,
        after.manifest.inputs
          .filter(({ name }) => name === "fixed")
          .map(({ ref }) => ref),
      ),
      [{ body }],
    );
    return {
      commit: committed,
      control: controlled,
      observable: {
        before: before.normalized,
        after: after.normalized,
        commit: after.normalize(committed.result),
        control: after.normalize(controlled.result),
      },
    };
  } finally {
    try {
      root?.close();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
}

const results = [];
for (const bodyBytes of [1024, 64 * 1024]) {
  for (const control of ["redo", "cancelTask"]) {
    const timings = {
      baseline: { commit: [], control: [] },
      candidate: { commit: [], control: [] },
    };
    for (let round = 0; round < warmups + samples; round++) {
      const order =
        round % 2 === 0 ? ["baseline", "candidate"] : ["candidate", "baseline"];
      const pair = {};
      for (const version of order) {
        pair[version] = trial(version, bodyBytes, control);
        if (round >= warmups)
          for (const action of ["commit", "control"])
            timings[version][action].push(pair[version][action]);
      }
      assert.deepEqual(
        pair.candidate.observable,
        pair.baseline.observable,
        `Observable mismatch: ${bodyBytes} bytes, ${control}, round ${round}`,
      );
    }
    results.push({
      bodyBytes,
      control,
      behavioralEquivalence: true,
      versions: Object.fromEntries(
        Object.entries(timings).map(([version, actions]) => [
          version,
          Object.fromEntries(
            Object.entries(actions).map(([action, values]) => [
              action,
              summarize(values),
            ]),
          ),
        ]),
      ),
    });
  }
}
console.log(
  JSON.stringify(
    {
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: cpus()[0]?.model,
        temporaryDirectory: tmpdir(),
      },
      parameters: {
        chainTasks: chainIds.length,
        independentTasks: 1,
        bodyBytes: [1024, 65536],
        samples,
        warmups,
        fixedTime: now,
        order: "alternate baseline/candidate each round",
        readScope:
          "synchronous manifest, artifact JSON and other input/evidence JSON reads during API calls",
        timingScope:
          "first final-chain commit including candidate preparation; control API only; setup and assertions excluded",
      },
      cores: paths,
      behavioralEquivalence: true,
      results,
    },
    null,
    2,
  ),
);
