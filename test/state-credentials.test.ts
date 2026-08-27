import { describe, expect, test } from "bun:test";
import type { V1Secret } from "@kubernetes/client-node";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { loadCredentialConfiguration } from "../src/credentials.ts";
import {
  makeKubernetesStateService,
  type StateSecretClient,
} from "../src/state.ts";

describe("credential loading", () => {
  test("maps Secret file names to config keys and scrubs known values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "alchemy-credentials-"));
    try {
      await writeFile(join(directory, "CLOUDFLARE_API_TOKEN"), "token-12345");
      const credentials = loadCredentialConfiguration(directory);
      expect(credentials.values.CLOUDFLARE_API_TOKEN).toBe("token-12345");
      expect(credentials.values.CI).toBe("true");
      expect(credentials.redact("request used token-12345")).toBe(
        "request used [REDACTED]",
      );
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});

describe("Kubernetes Secret state", () => {
  test("shards rows, preserves Redacted values, and cleans a stack", async () => {
    const secrets = new Map<string, V1Secret>();
    const client: StateSecretClient = {
      read: async (namespace, name) => secrets.get(`${namespace}/${name}`),
      list: async (namespace) =>
        [...secrets.entries()]
          .filter(([key]) => key.startsWith(`${namespace}/`))
          .map(([, secret]) => secret),
      upsert: async (secret) => {
        secrets.set(
          `${secret.metadata?.namespace}/${secret.metadata?.name}`,
          structuredClone(secret),
        );
      },
      delete: async (namespace, name) => {
        secrets.delete(`${namespace}/${name}`);
      },
    };
    const state = makeKubernetesStateService({
      client,
      namespace: "operator-system",
      operatorName: "test-operator",
      ownerUid: "cr-uid",
    });
    const value = {
      status: "created",
      secret: Redacted.make("provider-secret"),
    } as any;
    await Effect.runPromise(
      state.set({ stack: "app-cr-uid", stage: "kubernetes", fqn: "Resource", value }),
    );
    await Effect.runPromise(
      state.setOutput({
        stack: "app-cr-uid",
        stage: "kubernetes",
        value: { ready: true },
      }),
    );

    expect(secrets.size).toBe(2);
    const persisted = [...secrets.values()][0]!;
    expect(persisted.kind).toBe("Secret");
    expect(persisted.metadata?.ownerReferences).toBeUndefined();
    expect(persisted.metadata?.annotations?.["alchemy.run/owner-uid"]).toBe(
      "cr-uid",
    );
    const restored = (await Effect.runPromise(
      state.get({
        stack: "app-cr-uid",
        stage: "kubernetes",
        fqn: "Resource",
      }),
    )) as any;
    expect(Redacted.isRedacted(restored.secret)).toBeTrue();
    expect(
      Redacted.value(restored.secret as Redacted.Redacted<string>),
    ).toBe("provider-secret");

    await Effect.runPromise(
      state.deleteStack({ stack: "app-cr-uid", stage: "kubernetes" }),
    );
    expect(secrets.size).toBe(0);
  });
});
