import type * as Effect from "effect/Effect";
import type { Static, TSchema } from "typebox";
import type {
  CrdDefinition,
  OperatorDefinition,
  ReconcileInput,
  SyncDefinition,
} from "./types.ts";

const dnsSubdomain = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const dnsLabel = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;

export function defineOperator<
  const Schema extends TSchema,
  const Expand extends (
    input: ReconcileInput<Static<Schema>>,
  ) => Effect.Effect<any, any, any>,
>(
  definition: Omit<
    OperatorDefinition<
      Schema,
      ReturnType<Expand> extends Effect.Effect<infer Output, any, any>
        ? Output
        : never
    >,
    "expand"
  > & { readonly expand: Expand },
): OperatorDefinition<
  Schema,
  ReturnType<Expand> extends Effect.Effect<infer Output, any, any>
    ? Output
    : never
> {
  validateOperatorDefinition(definition);
  return definition;
}

export function validateOperatorDefinition(
  definition: {
    readonly crd: CrdDefinition;
    readonly sync?: false | SyncDefinition;
  },
): void {
  const { crd } = definition;
  if (!dnsSubdomain.test(crd.group) || !crd.group.includes(".")) {
    throw new Error(`CRD group '${crd.group}' must be a DNS subdomain`);
  }
  if (!dnsLabel.test(crd.version)) {
    throw new Error(`CRD version '${crd.version}' is not a valid API version`);
  }
  if (!/^[A-Z][A-Za-z0-9]*$/.test(crd.kind)) {
    throw new Error(`CRD kind '${crd.kind}' must be UpperCamelCase`);
  }
  if (!dnsLabel.test(crd.plural)) {
    throw new Error(`CRD plural '${crd.plural}' must be a DNS label`);
  }
  if (definition.sync && definition.sync.intervalMs <= 0) {
    throw new Error("sync.intervalMs must be greater than zero");
  }
  if (
    definition.sync &&
    (definition.sync.jitter < 0 || definition.sync.jitter > 1)
  ) {
    throw new Error("sync.jitter must be between zero and one");
  }
}
