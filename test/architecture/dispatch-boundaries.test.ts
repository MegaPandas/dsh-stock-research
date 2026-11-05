import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const eslint = new ESLint();

async function boundaryErrors(filePath: string, source: string) {
  const [result] = await eslint.lintText(source, { filePath });
  return result!.messages.filter(
    ({ ruleId }) => ruleId === "architecture/module-entry-points",
  );
}

async function executionBoundaryErrors(source: string) {
  const [result] = await eslint.lintText(source, {
    filePath: "src/host/dispatch/index.ts",
  });
  return result!.messages.filter(
    ({ ruleId }) => ruleId === "no-restricted-syntax",
  );
}

describe("dispatch execution boundaries", () => {
  it.each([
    "../../services/digest/index.js",
    "../../services/collection-run/index.js",
  ])("keeps role dispatch independent of %s", async (dependency) => {
    for (const source of [
      `import type { Value } from "${dependency}";`,
      `export { Value } from "${dependency}";`,
      `export * from "${dependency}";`,
      `const value = import("${dependency}");`,
    ]) {
      const errors = await executionBoundaryErrors(source);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toBe(
        "Role dispatch must use execution control instead of concrete service executors.",
      );
    }
  });

  it.each([
    "../../services/execution-control.js",
    "../../services/run-dispatch.js",
  ])("allows role dispatch to use %s", async (dependency) => {
    for (const source of [
      `import type { Value } from "${dependency}";`,
      `export { Value } from "${dependency}";`,
      `export * from "${dependency}";`,
      `const value = import("${dependency}");`,
    ]) {
      expect(await executionBoundaryErrors(source)).toEqual([]);
    }
  });

  it.each([
    [
      "src/host/runtime/index.ts",
      'import { continueChild } from "../dispatch/child-continuation.js";',
    ],
    [
      "src/tools/index.ts",
      'export * from "../host/dispatch/child-continuation.js";',
    ],
    [
      "src/host/sessions/index.ts",
      'const helper = import("../dispatch/nested/new-internal.js");',
    ],
  ])(
    "keeps dispatch continuation implementation private from %s",
    async (file, source) => {
      const errors = await boundaryErrors(file, source);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.messageId).toBe("privateEntry");
    },
  );

  it.each([
    ["src/host/runtime/index.ts", "../dispatch/index.js"],
    ["src/host/research-operations.ts", "./dispatch/index.js"],
    ["src/runtime.ts", "./host/dispatch/index.js"],
    ["src/app/role.ts", "../host/dispatch/index.js"],
    ["src/app/role-preparation/index.ts", "../../host/dispatch/index.js"],
    ["src/host/dispatch/index.ts", "./child-continuation.js"],
    ["src/host/dispatch/index.ts", "../sessions/index.js"],
    ["src/host/dispatch/index.ts", "../../services/run-dispatch.js"],
  ])(
    "allows the public dispatch or shared capability from %s",
    async (file, dependency) => {
      expect(
        await boundaryErrors(file, `import { Value } from "${dependency}";`),
      ).toEqual([]);
    },
  );
});
