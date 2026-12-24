/**
 * A failing Langfuse backend must not write over pi's terminal. Drives the
 * extension's real handlers against a server that rejects span exports and
 * media uploads, then recovers.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ENV = ["LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "LANGFUSE_BASE_URL"];

type Handler = (event: unknown, ctx: unknown) => unknown;

describe("export failures", () => {
  let server: http.Server;
  let failing = true;
  let delayMs = 0;
  let rejectedSpans: string | undefined;
  let exports = 0;
  let mediaRequests = 0;
  let written: string[] = [];
  const saved: Record<string, string | undefined> = {};
  const original = { error: console.error, warn: console.warn, log: console.log, info: console.info };

  before(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url?.includes("/media")) mediaRequests++;
        else exports++;
        const status = failing ? 500 : 200;
        // No uploadUrl: the server already holds this image, so nothing is PUT.
        const body = failing
          ? { message: "Internal Server Error" }
          : rejectedSpans
            ? { partialSuccess: { rejectedSpans, errorMessage: "from the server" } }
            : { mediaId: "known" };
        setTimeout(() => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        }, delayMs);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    for (const key of ENV) saved[key] = process.env[key];
    process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-lf-test";
    process.env.LANGFUSE_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(() => {
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    server.close();
  });

  beforeEach(() => {
    failing = true;
    delayMs = 0;
    rejectedSpans = undefined;
    exports = 0;
    mediaRequests = 0;
    written = [];
    const record = (...args: unknown[]) => void written.push(args.map(String).join(" "));
    Object.assign(console, { error: record, warn: record, log: record, info: record });
  });
  afterEach(() => void Object.assign(console, original));

  async function startSession(hasUI: boolean) {
    const { default: register } = await import("../src/index.ts");
    const handlers: Record<string, Handler> = {};
    register({
      on: (name: string, fn: Handler) => void (handlers[name] = fn),
      exec: async () => ({ code: 1, stdout: "" }),
    } as never);
    const statuses: string[] = [];
    const ctx = {
      hasUI,
      cwd: process.cwd(),
      model: undefined,
      sessionManager: { getSessionId: () => "s", getEntries: () => [] },
      ui: { setStatus: (_key: string, text: string) => void statuses.push(text) },
    };
    await handlers.session_start!({}, ctx);
    const turn = async (images = [{ type: "image", data: PNG, mimeType: "image/png" }]) => {
      await handlers.before_agent_start!({ prompt: "look", images }, ctx);
      await handlers.agent_settled!({}, ctx);
    };
    // The media client retries for longer than one turn's flush budget.
    const drain = () => handlers.session_shutdown!({ reason: "reload" }, ctx);
    return { turn, drain, statuses };
  }

  it("reports in the footer, never on the terminal, and clears on recovery", async () => {
    const { turn, drain, statuses } = await startSession(true);
    await turn();
    await turn();
    assert.ok(mediaRequests > 0 && exports > 0, "both failing paths were exercised");
    assert.match(statuses.at(-1)!, /^langfuse ✗ /);
    assert.ok(!statuses.some((s) => s.includes("trace sent")), "a rejected trace is not reported as sent");
    // Let the failed uploads finish logging before the backend comes back.
    await new Promise((r) => setTimeout(r, 6000));
    failing = false;
    await turn(); // reports what failed since the last flush
    await turn();
    assert.equal(statuses.at(-1), "langfuse ✓ (trace sent)");
    await drain();
    assert.deepEqual(written, []);
  });

  it("replaces an earlier success when a slow backend rejects late", async () => {
    const { turn, drain, statuses } = await startSession(true);
    failing = false;
    await turn([]);
    assert.equal(statuses.at(-1), "langfuse ✓ (trace sent)");
    failing = true;
    delayMs = 4000; // past the 3s flush budget, inside the exporter's 5s timeout
    await turn([]);
    assert.equal(statuses.at(-1), "langfuse … (still sending)");
    await new Promise((r) => setTimeout(r, 2000));
    assert.match(statuses.at(-1)!, /^langfuse ✗ /);
    await drain();
    assert.deepEqual(written, []);
  });

  it("reports a batch that failed before the flush", async () => {
    process.env.LANGFUSE_FLUSH_AT = "1"; // export each span as it ends
    try {
      const { turn, drain, statuses } = await startSession(true);
      await turn([]);
      await new Promise((r) => setTimeout(r, 1000));
      assert.equal(statuses.at(-1), "langfuse ✗ Internal Server Error");
      await drain();
      assert.deepEqual(written, []);
    } finally {
      delete process.env.LANGFUSE_FLUSH_AT;
    }
  });

  it("does not call a partly rejected trace sent", async () => {
    const { turn, drain, statuses } = await startSession(true);
    failing = false;
    rejectedSpans = "0"; // a warning only: every span was accepted
    await turn([]);
    assert.equal(statuses.at(-1), "langfuse ✓ (trace sent)");
    rejectedSpans = "1";
    await turn([]);
    assert.match(statuses.at(-1)!, /^langfuse ✗ .*rejectedSpans/);
    await drain();
    assert.deepEqual(written, []);
  });

  it("prints one line per outage without a UI", async () => {
    const { turn, drain } = await startSession(false);
    await turn();
    await turn();
    await turn();
    await drain();
    assert.ok(mediaRequests > 0 && exports > 0, "both failing paths were exercised");
    assert.equal(written.length, 1, written.join("\n"));
    assert.match(written[0]!, /^\[pi-langfuse\] traces are not being saved: /);
  });
});
