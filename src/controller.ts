import { Compile, type Validator } from "typebox/compile";
import { watchCredentialDirectory } from "./credentials.ts";
import type { AlchemyExecutor } from "./executor.ts";
import {
  primaryWatchPath,
  type KubernetesClient,
} from "./kubernetes.ts";
import { ObservedResourceRegistry } from "./observed.ts";
import { KeyedWorkQueue } from "./queue.ts";
import {
  DEFAULT_SYNC,
  type KubernetesCustomResource,
  type OperatorCondition,
  type OperatorDefinition,
  type OperatorStatus,
} from "./types.ts";

type RequestMode = "apply" | "repair" | "sync";

export class OperatorController<Spec, Output> {
  private readonly queue = new KeyedWorkQueue();
  private readonly requests = new Map<string, Set<RequestMode>>();
  private readonly signatures = new Map<string, string>();
  private readonly knownKeys = new Set<string>();
  private readonly retries = new Map<string, number>();
  private readonly validator: Validator;
  private observed!: ObservedResourceRegistry;

  constructor(
    readonly definition: OperatorDefinition<any, Output>,
    readonly client: KubernetesClient,
    readonly executor: AlchemyExecutor<Spec, Output>,
    readonly options: {
      finalizer: string;
      watchNamespaces?: readonly string[];
      credentialDirectory: string;
      workers?: number;
      onReady?: () => void;
    },
  ) {
    this.validator = Compile(definition.crd.specSchema);
  }

  async run(signal: AbortSignal): Promise<void> {
    this.observed = new ObservedResourceRegistry(
      this.client,
      (owner) => this.request(owner, "repair"),
      signal,
    );
    const scopes =
      this.definition.crd.scope === "Cluster"
        ? [undefined]
        : this.options.watchNamespaces?.length
          ? [...this.options.watchNamespaces]
          : [undefined];
    const workers = Array.from(
      { length: this.options.workers ?? 4 },
      () => this.worker(signal),
    );
    const initial = await Promise.all(
      scopes.map(async (namespace) => {
        const list = await this.list(namespace);
        for (const resource of list.items) this.ingest(resource);
        return {
          ...(namespace ? { namespace } : {}),
          ...(list.resourceVersion
            ? { resourceVersion: list.resourceVersion }
            : {}),
        };
      }),
    );
    for (const scope of initial) void this.watchLoop(scope, signal);
    void this.syncLoop(signal);
    watchCredentialDirectory(
      this.options.credentialDirectory,
      () => this.enqueueAll("apply"),
      signal,
    );
    this.options.onReady?.();
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.queue.stop();
    this.observed.stop();
    await Promise.all(workers);
  }

  enqueueAll(mode: RequestMode): void {
    for (const key of this.knownKeys) this.request(key, mode);
  }

  private async watchLoop(
    initial: { namespace?: string; resourceVersion?: string },
    signal: AbortSignal,
  ): Promise<void> {
    let resourceVersion = initial.resourceVersion;
    while (!signal.aborted) {
      try {
        const watched = await this.client.watch(
          primaryWatchPath({
            group: this.definition.crd.group,
            version: this.definition.crd.version,
            plural: this.definition.crd.plural,
            scope: this.definition.crd.scope,
            ...(initial.namespace ? { namespace: initial.namespace } : {}),
          }),
          {
            resourceVersion,
            allowWatchBookmarks: true,
            timeoutSeconds: 300,
          },
          (phase, object) => {
            const event = object as { metadata?: { resourceVersion?: string } };
            resourceVersion =
              event.metadata?.resourceVersion ?? resourceVersion;
            if (phase === "ADDED" || phase === "MODIFIED") {
              this.ingest(object as KubernetesCustomResource<Spec>);
            } else if (phase === "DELETED") {
              const resource = object as KubernetesCustomResource<Spec>;
              const key = this.keyOf(resource);
              this.knownKeys.delete(key);
              this.signatures.delete(key);
              this.observed.removeOwner(key);
            }
          },
          signal,
        );
        await watched.done;
      } catch (error) {
        if (!signal.aborted) this.log("error", "primary watch failed", error);
      }
      if (signal.aborted) break;
      await delay(1_000, signal);
      try {
        const list = await this.list(initial.namespace);
        resourceVersion = list.resourceVersion;
        for (const resource of list.items) this.ingest(resource);
      } catch (error) {
        this.log("error", "primary relist failed", error);
      }
    }
  }

  private async worker(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const key = await this.queue.take(signal);
      if (!key) break;
      const modes = this.requests.get(key) ?? new Set<RequestMode>(["apply"]);
      this.requests.delete(key);
      try {
        const mode = modes.has("repair")
          ? "repair"
          : modes.has("apply")
            ? "apply"
            : "sync";
        await this.process(key, mode);
        this.retries.delete(key);
      } catch (error) {
        const attempt = (this.retries.get(key) ?? 0) + 1;
        this.retries.set(key, attempt);
        this.log("error", "reconciliation failed", error, key);
        const retryMode = modes.has("repair")
          ? "repair"
          : modes.has("apply")
            ? "apply"
            : "sync";
        const timer = setTimeout(
          () => this.request(key, retryMode),
          Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5)),
        );
        signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      } finally {
        this.queue.complete(key);
      }
    }
  }

  private async process(key: string, mode: RequestMode): Promise<void> {
    const [namespace, name] =
      this.definition.crd.scope === "Cluster"
        ? [undefined, key]
        : key.split("/", 2);
    const resource = await this.client.getCustomResource<Spec>({
      group: this.definition.crd.group,
      version: this.definition.crd.version,
      plural: this.definition.crd.plural,
      scope: this.definition.crd.scope,
      name: name ?? key,
      ...(namespace ? { namespace } : {}),
    });
    if (!resource) {
      this.knownKeys.delete(key);
      this.signatures.delete(key);
      this.observed.removeOwner(key);
      return;
    }

    const finalizers = resource.metadata.finalizers ?? [];
    if (resource.metadata.deletionTimestamp) {
      if (!finalizers.includes(this.options.finalizer)) return;
      await this.patchProgress(resource, "Destroying", "Destroying Alchemy graph");
      try {
        await this.executor.destroy(resource);
        this.observed.removeOwner(key);
        await this.client.patchFinalizers(resource, {
          group: this.definition.crd.group,
          version: this.definition.crd.version,
          plural: this.definition.crd.plural,
          scope: this.definition.crd.scope,
          finalizers: finalizers.filter(
            (finalizer) => finalizer !== this.options.finalizer,
          ),
        });
      } catch (error) {
        await this.patchFailure(resource, "DestroyFailed", error);
        throw error;
      }
      return;
    }

    if (!finalizers.includes(this.options.finalizer)) {
      await this.client.patchFinalizers(resource, {
        group: this.definition.crd.group,
        version: this.definition.crd.version,
        plural: this.definition.crd.plural,
        scope: this.definition.crd.scope,
        finalizers: [...finalizers, this.options.finalizer],
      });
      return;
    }

    if (!this.validator.Check(resource.spec)) {
      const error = new Error("Custom resource spec does not match its TypeBox schema");
      await this.patchFailure(resource, "InvalidSpec", error);
      return;
    }

    try {
      if (mode === "sync") {
        await this.patchProgress(resource, "Syncing", "Checking Alchemy resource drift");
        await this.executor.sync(resource);
      } else {
        await this.patchProgress(
          resource,
          mode === "repair" ? "Repairing" : "Reconciling",
          mode === "repair"
            ? "Reapplying Alchemy graph after observed-resource change"
            : "Applying Alchemy graph",
        );
        const output = await this.executor.apply(resource, {
          force: mode === "repair",
        });
        this.observed.replaceOwner(
          key,
          this.definition.observe?.(output) ?? [],
        );
      }
      await this.patchReady(
        resource,
        mode === "sync"
          ? "Synchronized"
          : mode === "repair"
            ? "Repaired"
            : "Applied",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.patchFailure(
        resource,
        /missing|required config|credentials?/i.test(message)
          ? "CredentialsUnavailable"
          : mode === "sync"
            ? "SyncFailed"
            : "ApplyFailed",
        error,
      );
      throw error;
    }
  }

  private ingest(resource: KubernetesCustomResource<Spec>): void {
    if (!resource?.metadata?.name) return;
    const key = this.keyOf(resource);
    this.knownKeys.add(key);
    const signature = [
      resource.metadata.generation ?? 0,
      resource.metadata.deletionTimestamp ?? "",
      [...(resource.metadata.finalizers ?? [])].sort().join(","),
    ].join("|");
    if (this.signatures.get(key) !== signature) {
      this.signatures.set(key, signature);
      this.request(key, "apply");
    }
  }

  private request(key: string, mode: RequestMode): void {
    const modes = this.requests.get(key) ?? new Set<RequestMode>();
    modes.add(mode);
    this.requests.set(key, modes);
    this.queue.enqueue(key);
  }

  private async list(namespace?: string) {
    return this.client.listCustomResources<Spec>({
      group: this.definition.crd.group,
      version: this.definition.crd.version,
      plural: this.definition.crd.plural,
      scope: this.definition.crd.scope,
      ...(namespace ? { namespace } : {}),
    });
  }

  private keyOf(resource: KubernetesCustomResource<Spec>): string {
    return this.definition.crd.scope === "Cluster"
      ? resource.metadata.name
      : `${resource.metadata.namespace ?? "default"}/${resource.metadata.name}`;
  }

  private async syncLoop(signal: AbortSignal): Promise<void> {
    const sync = this.definition.sync === false
      ? false
      : (this.definition.sync ?? DEFAULT_SYNC);
    if (!sync) return;
    while (!signal.aborted) {
      const spread = sync.intervalMs * sync.jitter;
      const wait = sync.intervalMs - spread + Math.random() * spread * 2;
      await delay(wait, signal);
      if (!signal.aborted) this.enqueueAll("sync");
    }
  }

  private async patchProgress(
    resource: KubernetesCustomResource<Spec>,
    reason: string,
    message: string,
  ): Promise<void> {
    await this.patchStatus(resource, {
      observedGeneration: resource.metadata.generation ?? 0,
      conditions: [
        this.condition(resource, "Ready", "Unknown", reason, message),
        this.condition(resource, "Synced", "False", reason, message),
      ],
    });
  }

  private async patchReady(
    resource: KubernetesCustomResource<Spec>,
    reason: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.patchStatus(resource, {
      observedGeneration: resource.metadata.generation ?? 0,
      lastReconciledAt: now,
      conditions: [
        this.condition(resource, "Ready", "True", reason, "Graph is ready", now),
        this.condition(resource, "Synced", "True", reason, "Graph is synchronized", now),
      ],
    });
  }

  private async patchFailure(
    resource: KubernetesCustomResource<Spec>,
    reason: string,
    error: unknown,
  ): Promise<void> {
    const message = (error instanceof Error ? error.message : String(error)).slice(
      0,
      1_000,
    );
    await this.patchStatus(resource, {
      observedGeneration: resource.metadata.generation ?? 0,
      conditions: [
        this.condition(resource, "Ready", "False", reason, message),
        this.condition(resource, "Synced", "False", reason, message),
      ],
    });
  }

  private condition(
    resource: KubernetesCustomResource<Spec>,
    type: OperatorCondition["type"],
    status: OperatorCondition["status"],
    reason: string,
    message: string,
    timestamp = new Date().toISOString(),
  ): OperatorCondition {
    return {
      type,
      status,
      reason,
      message,
      observedGeneration: resource.metadata.generation ?? 0,
      lastTransitionTime: timestamp,
    };
  }

  private patchStatus(
    resource: KubernetesCustomResource<Spec>,
    status: OperatorStatus,
  ): Promise<void> {
    return this.client.patchStatus(resource, status, {
      group: this.definition.crd.group,
      version: this.definition.crd.version,
      plural: this.definition.crd.plural,
      scope: this.definition.crd.scope,
    });
  }

  private log(
    level: "error" | "info",
    message: string,
    error?: unknown,
    resource?: string,
  ): void {
    console[level](
      JSON.stringify({
        level,
        message,
        ...(resource ? { resource } : {}),
        ...(error
          ? { error: error instanceof Error ? error.message : String(error) }
          : {}),
      }),
    );
  }
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
