import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("distribution generator", () => {
  test("emits reviewable static and Helm installation artifacts", async () => {
    const output = await mkdtemp(join(tmpdir(), "alchemy-operator-dist-"));
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "src/cli.ts",
          "generate",
          "--config",
          "examples/cloudflare-webapp/operator.config.ts",
          "--image",
          "ghcr.io/example/webapp@sha256:abc",
          "--version",
          "1.2.3",
          "--out",
          output,
        ],
        { cwd: import.meta.dir + "/..", stderr: "pipe" },
      );
      const exitCode = await child.exited;
      expect(await new Response(child.stderr).text()).toBe("");
      expect(exitCode).toBe(0);

      const install = await readFile(join(output, "install.yaml"), "utf8");
      const uninstall = await readFile(join(output, "uninstall.yaml"), "utf8");
      const chart = await readFile(
        join(output, "chart/templates/install.yaml"),
        "utf8",
      );
      const values = await readFile(join(output, "chart/values.yaml"), "utf8");
      const chartCrd = await readFile(
        join(output, "chart/crds/webapps.platform.example.com.yaml"),
        "utf8",
      );
      expect(install).toContain("CustomResourceDefinition");
      expect(install).toContain("ghcr.io/example/webapp@sha256:abc");
      expect(uninstall).not.toContain("CustomResourceDefinition");
      expect(chart).toContain("{{ .Values.image.reference }}");
      expect(chart).not.toContain("CustomResourceDefinition");
      expect(chart).not.toContain("__OPERATOR_IMAGE__");
      expect(values).toContain("ghcr.io/example/webapp@sha256:abc");
      expect(chartCrd).toContain("CustomResourceDefinition");
    } finally {
      await rm(output, { recursive: true });
    }
  });
});
