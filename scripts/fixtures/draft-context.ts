import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { createReportDraft } from "../../src/host/report-draft.js";
import { setupResearchContext } from "../../src/host/research-context.js";
import { continuationHost } from "../../test/fixtures/continuation-host.js";
import { toolCall } from "../../test/fixtures/quick-host.js";

/** Overlapping reads through the real draft tools and AgentLoop; no model calls. */
export async function draftContextSample(bodyBytes: number) {
  const report = {
    summary: "Fixed research conclusion.",
    content: {
      questions: [
        {
          question: "question-marker:" + "x".repeat(bodyBytes),
          whyItMatters: "Changes the assessment.",
          nextStep: "Check the fixed evidence.",
        },
      ],
      constraints: ["constraint-marker: keep the research cutoff."],
    },
  };
  const selections = [
    [],
    ["summary", "questions"],
    ["summary"],
    ["questions"],
    ["constraints"],
    null,
    ["questions", "summary"],
    null,
  ];
  let step = 0;
  const host = await continuationHost({
    respond: async function* () {
      const index = step++;
      if (index < selections.length)
        yield* toolCall(
          "stock_read_report_draft",
          { sections: selections[index] },
          `read-${index}`,
        );
      else yield* toolCall("stock_submit", {}, "submit");
    },
  });
  const draft = createReportDraft("plan", (value) => value, { seed: report });
  try {
    const handle = await host.ctx.agents.create({
      ...host.agentOptions("draft-context-benchmark"),
      setup(ctx, agent) {
        for (const tool of draft.tools) ctx.tools.register(tool);
        ctx.effect(() =>
          setupResearchContext(ctx, agent, host.ctx.sessionQuery),
        );
      },
    });
    try {
      handle.agent.followup(
        createUserMessage({
          content: [
            {
              type: "text",
              text: "Verify the selected draft sections and submit.",
            },
          ],
          source: { kind: "user" },
        }),
      );
      await handle.agent.whenIdle();
      assert.deepEqual(draft.result(), report);
      assert.equal(host.adapter.requests.length, selections.length + 1);
      const sizes = host.adapter.requests.map(({ messages, tools }) =>
        Buffer.byteLength(
          JSON.stringify({
            messages,
            tools: tools?.map(({ name, description, parameters }) => ({
              name,
              description,
              parameters,
            })),
          }),
        ),
      );
      const final = JSON.stringify(host.adapter.requests.at(-1)!.messages);
      assert.ok(final.includes("question-marker:"));
      assert.ok(final.includes("constraint-marker:"));
      const log = await host.ctx.sessionQuery.readSession(handle.agent.id);
      const originalReads = log.events.filter(
        (event) =>
          event.type === "tool/result" &&
          event.surfaceOp === "append" &&
          event.data.message.toolCallId.startsWith("read-"),
      );
      assert.equal(originalReads.length, selections.length);
      assert.ok(
        JSON.stringify(originalReads).includes(
          report.content.questions[0]!.question,
        ),
      );
      return {
        bodyBytes,
        requests: sizes.length,
        requestBytes: sizes,
        cumulativeBytes: sizes.reduce((sum, size) => sum + size, 0),
        finalRequestBytes: sizes.at(-1),
        originalReads: originalReads.length,
        assertionsPassed: true,
      };
    } finally {
      await handle.dispose();
    }
  } finally {
    await host.close();
  }
}
