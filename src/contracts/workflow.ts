import type { ArtifactKind } from "./artifacts.js";
import type { Dataset, ResearchScope } from "./data.js";
import type { CollectionNode } from "./collection.js";

export interface DataRequirement {
  dataset: Dataset;
  fields: string[];
  requiredForDecision: boolean;
}

export interface TaskDefinition {
  id: string;
  executor:
    | {
        kind: "role";
        role: "analyst" | "discussion" | "manager";
        specialty: string;
      }
    | { kind: "service"; service: "digest" | "finalize" }
    | { kind: "service"; service: "collection"; node: CollectionNode };
  dependsOn: string[];
  inputTasks: string[];
  outputKinds: ArtifactKind[];
  dataRequirements: DataRequirement[];
  valuation?: "research" | "pricing" | "decision";
  instructionVersion: number;
}

export type TaskService = Extract<
  TaskDefinition["executor"],
  { kind: "service" }
>["service"];

export interface ResearchBrief {
  questions: string[];
}

export interface RunDefinition {
  brief?: ResearchBrief;
  scope: ResearchScope;
  mode: "quick" | "deep";
  tasks: TaskDefinition[];
  stages?: StageDefinition[];
}

export interface StageDefinition {
  id: string;
  taskIds: string[];
  beforeTasks: string[];
  /** Together stages dispatch all ready peers in one batch; a single ready revision may run alone. */
  dispatch?: "together";
}
