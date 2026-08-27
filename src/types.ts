import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type { Input as AlchemyInput } from "alchemy/Input";
import type { Static, TSchema } from "typebox";
import type { Connection } from "alchemy/Kubernetes";

export type CustomResourceScope = "Namespaced" | "Cluster";

export interface PrinterColumn {
  readonly name: string;
  readonly type: "string" | "integer" | "number" | "boolean" | "date";
  readonly jsonPath: string;
  readonly description?: string;
  readonly priority?: number;
}

export interface CrdDefinition<Schema extends TSchema = TSchema> {
  readonly group: string;
  readonly version: string;
  readonly kind: string;
  readonly plural: string;
  readonly singular?: string;
  readonly shortNames?: readonly string[];
  readonly scope: CustomResourceScope;
  readonly specSchema: Schema;
  readonly printerColumns?: readonly PrinterColumn[];
}

export interface KubernetesPolicyRule {
  readonly apiGroups: readonly string[];
  readonly resources: readonly string[];
  readonly verbs: readonly string[];
  readonly resourceNames?: readonly string[];
}

export interface KubernetesObjectReference {
  readonly apiVersion: string;
  readonly kind: string;
  readonly name: string;
  readonly namespace?: string;
  /** Required for custom kinds whose plural cannot be derived safely. */
  readonly plural?: string;
}

export interface ObjectMetadata {
  readonly name: string;
  readonly namespace?: string;
  readonly uid: string;
  readonly generation: number;
  readonly deletionTimestamp?: string;
  readonly finalizers?: readonly string[];
  readonly labels?: Readonly<Record<string, string>>;
  readonly annotations?: Readonly<Record<string, string>>;
}

export interface ReconcileInput<Spec> {
  readonly apiVersion: string;
  readonly kind: string;
  readonly metadata: ObjectMetadata;
  readonly spec: Spec;
  /**
   * Connection back to the cluster running the operator. In-cluster this
   * references the projected service-account token file rather than
   * containing credential material, so it is safe to persist in graph state.
   */
  readonly kubernetesCluster: Connection;
}

export interface SyncDefinition {
  readonly intervalMs: number;
  /** Fractional jitter from 0 to 1. `0.1` means +/- 10 percent. */
  readonly jitter: number;
}

export interface OperatorDefinition<
  Schema extends TSchema = TSchema,
  GraphOutput = unknown,
> {
  readonly crd: CrdDefinition<Schema>;
  readonly providers: Layer.Layer<any, never, any>;
  readonly kubernetesPermissions: readonly KubernetesPolicyRule[];
  readonly expand: (
    input: ReconcileInput<Static<Schema>>,
  ) => Effect.Effect<GraphOutput, any, any>;
  readonly observe?: (
    output: AlchemyInput.Resolve<GraphOutput>,
  ) => readonly KubernetesObjectReference[];
  readonly sync?: false | SyncDefinition;
}

export interface KubernetesCustomResource<Spec = unknown> {
  readonly apiVersion: string;
  readonly kind: string;
  readonly metadata: {
    readonly name: string;
    readonly namespace?: string;
    readonly uid: string;
    readonly generation?: number;
    readonly resourceVersion?: string;
    readonly deletionTimestamp?: string;
    readonly finalizers?: string[];
    readonly labels?: Record<string, string>;
    readonly annotations?: Record<string, string>;
  };
  readonly spec: Spec;
  readonly status?: OperatorStatus;
}

export interface OperatorCondition {
  readonly type: "Ready" | "Synced";
  readonly status: "True" | "False" | "Unknown";
  readonly reason: string;
  readonly message: string;
  readonly observedGeneration: number;
  readonly lastTransitionTime: string;
}

export interface OperatorStatus {
  readonly observedGeneration?: number;
  readonly lastReconciledAt?: string;
  readonly conditions?: readonly OperatorCondition[];
}

export interface KubernetesManifest {
  readonly apiVersion: string;
  readonly kind: string;
  readonly metadata: {
    readonly name: string;
    readonly namespace?: unknown;
    readonly labels?: Record<string, string>;
    readonly annotations?: Record<string, string>;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface InstallationOptions {
  readonly name: string;
  readonly namespace: string;
  readonly image: string;
  readonly watchNamespaces?: readonly string[];
  readonly credentialSecretName?: unknown;
  readonly credentialSecretOptional?: boolean;
  readonly configMap?: {
    readonly name: string;
    readonly key: string;
  };
  readonly serviceAccountAnnotations?: Readonly<Record<string, string>>;
  readonly imagePullSecrets?: readonly string[];
  readonly imagePullPolicy?: "Always" | "IfNotPresent" | "Never";
}

export interface InstallationBundle {
  readonly objects: readonly KubernetesManifest[];
  readonly uninstallObjects: readonly KubernetesManifest[];
  readonly names: {
    readonly namespace: string;
    readonly serviceAccount: string;
    readonly deployment: string;
    readonly crd: string;
  };
}

export const DEFAULT_SYNC: SyncDefinition = {
  intervalMs: 10 * 60 * 1_000,
  jitter: 0.1,
};
