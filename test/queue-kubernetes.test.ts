import { describe, expect, test } from "bun:test";
import {
  objectWatchPath,
  primaryWatchPath,
} from "../src/kubernetes.ts";
import { KeyedWorkQueue } from "../src/queue.ts";

describe("reconcile queue", () => {
  test("deduplicates queued work and runs one dirty follow-up", async () => {
    const queue = new KeyedWorkQueue();
    const signal = new AbortController().signal;
    queue.enqueue("default/app");
    queue.enqueue("default/app");
    expect(await queue.take(signal)).toBe("default/app");
    queue.enqueue("default/app");
    queue.enqueue("default/app");
    queue.complete("default/app");
    expect(await queue.take(signal)).toBe("default/app");
    queue.complete("default/app");
    queue.stop();
  });
});

describe("Kubernetes watch paths", () => {
  test("builds namespaced and all-namespace CR paths", () => {
    expect(
      primaryWatchPath({
        group: "apps.example.com",
        version: "v1",
        plural: "apps",
        scope: "Namespaced",
        namespace: "team-a",
      }),
    ).toBe("/apis/apps.example.com/v1/namespaces/team-a/apps");
    expect(
      primaryWatchPath({
        group: "apps.example.com",
        version: "v1",
        plural: "apps",
        scope: "Namespaced",
      }),
    ).toBe("/apis/apps.example.com/v1/apps");
  });

  test("builds core and custom observed-child paths", () => {
    expect(
      objectWatchPath({
        apiVersion: "v1",
        kind: "Service",
        name: "web",
        namespace: "default",
      }),
    ).toBe("/api/v1/namespaces/default/services");
    expect(
      objectWatchPath({
        apiVersion: "cache.example.com/v1",
        kind: "Cache",
        plural: "caches",
        name: "web",
      }),
    ).toBe("/apis/cache.example.com/v1/caches");
  });
});
