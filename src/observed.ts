import {
  objectWatchPath,
  type KubernetesClient,
  type WatchHandle,
} from "./kubernetes.ts";
import type { KubernetesObjectReference } from "./types.ts";

interface ObservedEntry {
  readonly reference: KubernetesObjectReference;
  readonly owners: Set<string>;
  readonly controller: AbortController;
  handle?: WatchHandle;
}

export class ObservedResourceRegistry {
  private readonly entries = new Map<string, ObservedEntry>();
  private readonly ownerReferences = new Map<string, Set<string>>();

  constructor(
    readonly client: KubernetesClient,
    readonly enqueue: (owner: string) => void,
    readonly signal: AbortSignal,
  ) {}

  replaceOwner(
    owner: string,
    references: readonly KubernetesObjectReference[],
  ): void {
    const next = new Set(references.map(observedKey));
    const previous = this.ownerReferences.get(owner) ?? new Set<string>();
    for (const key of previous) {
      if (next.has(key)) continue;
      const entry = this.entries.get(key);
      entry?.owners.delete(owner);
      if (entry?.owners.size === 0) {
        entry.controller.abort();
        entry.handle?.abort();
        this.entries.delete(key);
      }
    }
    for (const reference of references) {
      const key = observedKey(reference);
      const existing = this.entries.get(key);
      if (existing) {
        existing.owners.add(owner);
        continue;
      }
      const controller = new AbortController();
      const entry: ObservedEntry = {
        reference,
        owners: new Set([owner]),
        controller,
      };
      this.entries.set(key, entry);
      void this.watchEntry(key, entry);
    }
    this.ownerReferences.set(owner, next);
  }

  removeOwner(owner: string): void {
    this.replaceOwner(owner, []);
    this.ownerReferences.delete(owner);
  }

  stop(): void {
    for (const entry of this.entries.values()) {
      entry.controller.abort();
      entry.handle?.abort();
    }
    this.entries.clear();
    this.ownerReferences.clear();
  }

  private async watchEntry(key: string, entry: ObservedEntry): Promise<void> {
    while (!this.signal.aborted && !entry.controller.signal.aborted) {
      try {
        const current = await this.client.readObject(entry.reference);
        const watched = await this.client.watch(
          objectWatchPath(entry.reference),
          {
            fieldSelector: `metadata.name=${entry.reference.name}`,
            resourceVersion: current?.metadata?.resourceVersion,
            allowWatchBookmarks: true,
            timeoutSeconds: 300,
          },
          (phase) => {
            if (phase === "ADDED" || phase === "MODIFIED" || phase === "DELETED") {
              for (const owner of entry.owners) this.enqueue(owner);
            }
          },
          entry.controller.signal,
        );
        entry.handle = watched.handle;
        await watched.done;
      } catch (error) {
        if (!entry.controller.signal.aborted && !this.signal.aborted) {
          console.error(
            JSON.stringify({
              level: "error",
              message: "observed resource watch failed",
              resource: key,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
      if (!entry.controller.signal.aborted && !this.signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }
}

function observedKey(reference: KubernetesObjectReference): string {
  return [
    reference.apiVersion,
    reference.kind,
    reference.namespace ?? "_cluster",
    reference.name,
  ].join("/");
}
