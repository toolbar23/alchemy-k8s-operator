import { describe, expect, test } from "bun:test";
import type { V1Secret } from "@kubernetes/client-node";
import * as Provider from "alchemy/Provider";
import { Resource, type Resource as ResourceType } from "alchemy/Resource";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { defineOperator } from "../src/definition.ts";
import { AlchemyExecutor } from "../src/executor.ts";
import type { KubernetesClient } from "../src/kubernetes.ts";

interface ManagedValue extends ResourceType<
  "Test.ManagedValue",
  { value: string },
  { value: string }
> {}

const ManagedValue = Resource<ManagedValue>("Test.ManagedValue");

describe("Alchemy executor", () => {
  test("applies, repairs drift, destroys, and removes Secret state", async () => {
    const live = new Map<string, string>();
    const seenTokens: string[] = [];
    let reconciles = 0;
    const definition = defineOperator({
      crd: {
        group: "testing.example.com",
        version: "v1",
        kind: "Managed",
        plural: "managed",
        scope: "Namespaced",
        specSchema: Type.Object({ value: Type.String() }),
      },
      providers: Provider.succeed(ManagedValue, {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ id }) {
          seenTokens.push(yield* Config.string("TEST_PROVIDER_TOKEN"));
          return live.has(id) ? { value: live.get(id)! } : undefined;
        }),
        reconcile: ({ id, news }) =>
          Effect.sync(() => {
            reconciles++;
            live.set(id, news.value);
            return { value: news.value };
          }),
        delete: ({ id }) => Effect.sync(() => void live.delete(id)),
      }),
      kubernetesPermissions: [],
      expand: Effect.fn(function* (input) {
        return yield* ManagedValue("Value", { value: input.spec.value });
      }),
    });

    const secrets = new Map<string, V1Secret>();
    const kubernetes = {
      core: {
        readNamespacedSecret: async ({ name, namespace }: any) => {
          const secret = secrets.get(`${namespace}/${name}`);
          if (!secret) throw { code: 404 };
          return secret;
        },
        listNamespacedSecret: async ({ namespace }: any) => ({
          items: [...secrets.entries()]
            .filter(([key]) => key.startsWith(`${namespace}/`))
            .map(([, secret]) => secret),
        }),
        deleteNamespacedSecret: async ({ name, namespace }: any) => {
          secrets.delete(`${namespace}/${name}`);
        },
      },
      upsertSecret: async (secret: V1Secret) => {
        secrets.set(
          `${secret.metadata?.namespace}/${secret.metadata?.name}`,
          structuredClone(secret),
        );
      },
    } as unknown as KubernetesClient;
    const credentialDirectory = await mkdtemp(
      join(tmpdir(), "alchemy-executor-credentials-"),
    );
    await writeFile(
      join(credentialDirectory, "TEST_PROVIDER_TOKEN"),
      "first-token",
    );
    const executor = new AlchemyExecutor(definition, kubernetes, {
      operatorName: "managed-operator",
      stateNamespace: "operator-system",
      stage: "test",
      credentialDirectory,
    });
    const resource = {
      apiVersion: "testing.example.com/v1",
      kind: "Managed",
      metadata: {
        name: "example",
        namespace: "default",
        uid: "00000000-0000-0000-0000-000000000001",
        generation: 1,
      },
      spec: { value: "desired" },
    };

    try {
      const output = await executor.apply(resource);
      expect(output.value).toBe("desired");
      expect(live.get("Value")).toBe("desired");
      expect(secrets.size).toBeGreaterThan(0);

      live.set("Value", "drifted-before-observed-event");
      await executor.apply(resource, { force: true });
      expect(live.get("Value")).toBe("desired");

      await writeFile(
        join(credentialDirectory, "TEST_PROVIDER_TOKEN"),
        "rotated-token",
      );
      live.set("Value", "drifted");
      await executor.sync(resource);
      expect(live.get("Value")).toBe("desired");
      expect(seenTokens).toContain("rotated-token");
      expect(reconciles).toBe(3);

      await executor.destroy(resource);
      expect(live.has("Value")).toBeFalse();
      expect(secrets.size).toBe(0);
    } finally {
      await rm(credentialDirectory, { recursive: true });
    }
  });
});
