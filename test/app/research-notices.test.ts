import { createUserMessage } from "@deepseek-ai/dsh-llm";
import * as SubagentControl from "@deepseek-ai/dsh-tool-subagent-control";
import { expect, it } from "vitest";
import { notifyResearch } from "../../src/app/research-notices.js";
import { toolCall } from "../fixtures/quick-host.js";
import {
  deferred,
  runtimeHost,
  textResponse,
} from "../fixtures/runtime-host.js";

it("delivers a stage review to the main Agent during wait_agent", async () => {
  const waiting = deferred<void>();
  const h = await runtimeHost({
    respond: (request) =>
      request.messages.some((message) => message.role === "tool")
        ? textResponse("Reviewing analysis.")
        : toolCall("wait_agent", { timeout_ms: 3_600_000 }),
  });
  const owner = h.outside.agent;
  try {
    await h.ctx.plugin(SubagentControl);
    h.ctx.on("tools/execute", (exec, next) => {
      const result = next();
      if (exec.name === "wait_agent") waiting.resolve();
      return result;
    });
    owner.followup(
      createUserMessage({
        source: { kind: "user" },
        content: [{ type: "text", text: "Start research." }],
      }),
    );
    await waiting.promise;
    notifyResearch(owner, {
      kind: "review",
      jobId: "research-job",
      runId: "research-run",
      stageId: "analysis",
    });
    await owner.whenIdle();
    expect(h.adapter.requests).toHaveLength(2);
    const messages = h.adapter.requests[1]!.messages;
    expect(messages.find(({ role }) => role === "tool")?.content).toEqual([
      { type: "text", text: '{"timedOut":false}' },
    ]);
    expect(messages.at(-1)).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: expect.stringContaining('"stageId":"analysis"') },
      ],
    });
  } finally {
    await h.close();
  }
});
