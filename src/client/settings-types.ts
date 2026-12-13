import type {
  ModelCatalog as NativeModelCatalog,
  ModelCatalogSelection,
} from "@deepseek-ai/dsh-api-settings-controller/types";

export type ModelRoute = ModelCatalogSelection;

export interface ModelCatalog {
  readonly default?: ModelRoute;
  readonly groups: NativeModelCatalog["groups"];
}
