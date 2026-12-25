import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("compiled dist/index.js defers all @opentelemetry/api and @langfuse/* imports", async () => {
  const distPath = join(ROOT, "dist", "index.js");
  const code = readFileSync(distPath, "utf8");

  // Top-level static imports must not pull OTel or Langfuse runtime modules.
  const staticImports = code.match(/^import\s+[^\n]+$/gm) ?? [];
  for (const line of staticImports) {
    assert.equal(
      line.includes("@opentelemetry/") || line.includes("@langfuse/"),
      false,
      `dist/index.js must not statically import tracing runtime: ${line}`,
    );
  }

  // Dynamic import of dist/index.js exports the extension factory and readInheritedParent.
  const mod = await import(pathToFileURL(distPath).href);
  assert.equal(typeof mod.default, "function");
  assert.equal(typeof mod.readInheritedParent, "function");
  const parent = mod.readInheritedParent({
    LANGFUSE_PI_TRACEPARENT: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  });
  assert.equal(parent?.spanContext.traceFlags, 1);
});
