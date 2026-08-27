import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateOperatorDefinition } from "./definition.ts";
import type { OperatorDefinition } from "./types.ts";

export async function loadOperatorDefinition(
  path: string,
): Promise<OperatorDefinition<any, any>> {
  const url = pathToFileURL(resolve(path)).href;
  const module = (await import(url)) as { default?: unknown };
  if (!module.default || typeof module.default !== "object") {
    throw new Error(`${path} must default-export an OperatorDefinition`);
  }
  const definition = module.default as OperatorDefinition<any, any>;
  if (
    typeof definition.expand !== "function" ||
    !definition.crd ||
    !definition.providers ||
    !Array.isArray(definition.kubernetesPermissions)
  ) {
    throw new Error(`${path} does not implement OperatorDefinition`);
  }
  validateOperatorDefinition(definition);
  return definition;
}
