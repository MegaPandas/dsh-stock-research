import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { NativeToolRegistry } from "@deepseek-ai/dsh-tools/pipeline";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { ResearchError } from "../../contracts/errors.js";
import { preserveToolArguments } from "./tool-arguments.js";

export function setupResearchTools(
  ctx: Context,
  agent: Agent,
  tools: readonly ToolDefinition[],
): () => void {
  preserveToolArguments(agent);
  const approved = new Map(tools.map((tool) => [tool.name, tool]));
  // Local preset tools bypass inherited restrictions. Only declare approved definitions.
  class ResearchTools extends NativeToolRegistry {
    override getAll(...args: Parameters<NativeToolRegistry["getAll"]>) {
      return super
        .getAll(...args)
        .filter((tool) => approved.get(tool.name) === tool);
    }
  }
  ctx.tools.setRoot(new ResearchTools());
  ctx.tools.restrict({ allow: [] });
  for (const tool of tools) ctx.tools.register(tool);
  ctx.tools.guard((exec) => {
    const definition = approved.get(exec.name);
    if (
      definition === undefined ||
      ctx.tools.get(exec.name, exec.agent) !== definition
    )
      return "The tool is outside this research Agent's capabilities.";
  });
  return () => {
    // Host presets can add their own tools to this scope; execution remains gated above.
    for (const [name, definition] of approved)
      if (ctx.tools.get(name, agent) !== definition)
        throw new ResearchError(
          "ACCESS_DENIED",
          `The research Agent's approved tool "${name}" is unavailable or replaced.`,
        );
  };
}
