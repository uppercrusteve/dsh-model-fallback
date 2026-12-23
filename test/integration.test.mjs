/**
 * Integration test against the REAL runtime machinery: a real cordis Context,
 * the real @deepseek-ai/dsh-llm LlmRuntime (`llm/stream` waterfall, adapter
 * dispatch, error normalization into terminal finish chunks), and this plugin
 * mounted on top. Provider backends are scripted fake adapters so failure
 * shapes (429 overload, 400 client error, thrown dispatch, healthy stream)
 * can be forced deterministically without network access.
 *
 * Run with the DSH Electron runtime (ASAR-aware module resolution):
 *   ELECTRON_RUN_AS_NODE=1 <DSH_NODE_EXECUTABLE> --test test/integration.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { apply } from "../index.js";

const require = createRequire(
  path.join(process.env.DSH_INSTALL_DIR, "anchor.js"),
);
const { Context } = require("@deepseek-ai/cordis");
const { LlmRuntime, LlmAdapter, LlmError } = require("@deepseek-ai/dsh-llm");

const PRIMARY = "primary-model";
const FALLBACK = "fallback-model";

/** Adapter whose stream behavior is a scripted generator function. */
class ScriptedAdapter extends LlmAdapter {
  constructor(script) {
    super();
    this.script = script;
    this.calls = [];
  }

  stream(options) {
    this.calls.push(options);
    return this.script(options);
  }
}

/** Adapter whose dispatch itself throws (stream() never returns an iterable). */
class ThrowingAdapter extends LlmAdapter {
  constructor(error) {
    super();
    this.error = error;
    this.calls = [];
  }

  stream(options) {
    this.calls.push(options);
    throw this.error;
  }
}

const text = (s) => ({ type: "text-delta", index: 0, text: s });
const stop = { type: "finish", reason: { kind: "stop" } };

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

/**
 * Build a host: real cordis context + real LlmRuntime + plugin mounted with
 * the given route config. Returns the runtime, the adapters, and the command
 * registry the plugin populated.
 */
function makeHost(config = {}, adapters = {}) {
  const ctx = new Context();
  const runtime = new LlmRuntime(ctx);
  const llm = ctx.llm ?? runtime;
  for (const [provider, adapter] of Object.entries(adapters)) {
    llm.registerAdapter([provider], adapter);
  }
  const commands = new Map();
  ctx.commands = {
    register(definition) {
      commands.set(definition.name, definition);
      return () => commands.delete(definition.name);
    },
  };
  apply(ctx, {
    primary: { model: PRIMARY },
    fallback: { model: FALLBACK, provider: "fake-fallback" },
    ...config,
  });
  return { ctx, runtime: llm, commands };
}

const baseOptions = {
  provider: "fake-primary",
  model: PRIMARY,
  messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
};

test("real dsh-llm waterfall: 429 overload before output re-issues to the fallback adapter", async () => {
  const primary = new ScriptedAdapter(async function* () {
    throw new LlmError(
      "The server is overloaded, please try again",
      "RATE_LIMIT",
      { status: 429 },
    );
  });
  const fallback = new ScriptedAdapter(async function* () {
    yield text("answered-by-fallback");
    yield stop;
  });
  const h = makeHost(
    {},
    { "fake-primary": primary, "fake-fallback": fallback },
  );
  const chunks = await collect(h.runtime.stream(baseOptions));

  assert.equal(primary.calls.length, 1);
  assert.equal(
    fallback.calls.length,
    1,
    "fallback adapter must be called exactly once",
  );
  assert.equal(fallback.calls[0].model, FALLBACK);
  assert.equal(fallback.calls[0].provider, "fake-fallback");
  assert.deepEqual(fallback.calls[0].messages, baseOptions.messages);
  // The primary error finish chunk must be swallowed; only fallback output surfaces.
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].type, "text-delta");
  assert.equal(chunks[0].text, "answered-by-fallback");
  assert.equal(chunks[1].reason.kind, "stop");
});

test("real dsh-llm waterfall: 400 client error passes through, no fallback", async () => {
  const primary = new ScriptedAdapter(async function* () {
    throw new LlmError("invalid model", "BAD_REQUEST", { status: 400 });
  });
  const fallback = new ScriptedAdapter(async function* () {
    yield text("nope");
    yield stop;
  });
  const h = makeHost(
    {},
    { "fake-primary": primary, "fake-fallback": fallback },
  );
  const chunks = await collect(h.runtime.stream(baseOptions));

  assert.equal(fallback.calls.length, 0);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].type, "finish");
  assert.equal(chunks[0].reason.kind, "error");
  assert.equal(chunks[0].reason.failure.status, 400);
});

test("real dsh-llm waterfall: thrown dispatch failure falls back (server-side scope)", async () => {
  const primary = new ThrowingAdapter(new Error("socket hang up"));
  const fallback = new ScriptedAdapter(async function* () {
    yield text("recovered");
    yield stop;
  });
  const h = makeHost(
    {},
    { "fake-primary": primary, "fake-fallback": fallback },
  );
  const chunks = await collect(h.runtime.stream(baseOptions));

  assert.equal(fallback.calls.length, 1);
  assert.equal(chunks[0].text, "recovered");
});

test("real dsh-llm waterfall: usage chunk before a request-level error still falls back", async () => {
  // Exact live-probe shape: pi-ai emits a zero-token usage chunk, then the
  // request-level error (here a 400 model-not-found, errorScope: all).
  const primary = new ScriptedAdapter(async function* () {
    yield { type: "usage", usage: { inputTokens: 0, outputTokens: 0 } };
    throw new LlmError('400 {"detail":"Model not found"}', "INVALID_REQUEST", {
      status: 400,
    });
  });
  const fallback = new ScriptedAdapter(async function* () {
    yield text("answered-by-fallback");
    yield stop;
  });
  const h = makeHost(
    { errorScope: "all" },
    { "fake-primary": primary, "fake-fallback": fallback },
  );
  const chunks = await collect(h.runtime.stream(baseOptions));

  assert.equal(fallback.calls.length, 1);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["text-delta", "finish"],
  );
  assert.equal(chunks[0].text, "answered-by-fallback");
});

test("real dsh-llm waterfall: healthy primary call is untouched", async () => {
  const primary = new ScriptedAdapter(async function* () {
    yield text("healthy");
    yield stop;
  });
  const fallback = new ScriptedAdapter(async function* () {
    yield text("should-not-happen");
    yield stop;
  });
  const h = makeHost(
    {},
    { "fake-primary": primary, "fake-fallback": fallback },
  );
  const chunks = await collect(h.runtime.stream(baseOptions));

  assert.equal(fallback.calls.length, 0);
  assert.equal(chunks[0].text, "healthy");
});

test("real dsh-llm waterfall: failure after output started passes through", async () => {
  const primary = new ScriptedAdapter(async function* () {
    yield text("partial");
    throw new LlmError("mid-stream overload", "RATE_LIMIT", { status: 429 });
  });
  const fallback = new ScriptedAdapter(async function* () {
    yield text("duplicate?");
    yield stop;
  });
  const h = makeHost(
    {},
    { "fake-primary": primary, "fake-fallback": fallback },
  );
  const chunks = await collect(h.runtime.stream(baseOptions));

  assert.equal(fallback.calls.length, 0, "no fallback after output started");
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["text-delta", "finish"],
  );
  assert.equal(chunks[0].text, "partial");
  assert.equal(chunks[1].reason.kind, "error");
});

test("real dsh-llm waterfall: other models bypass the wrapper entirely", async () => {
  const primary = new ScriptedAdapter(async function* () {
    throw new LlmError("overloaded", "RATE_LIMIT", { status: 503 });
  });
  const h = makeHost({}, { "fake-primary": primary });
  const other = { ...baseOptions, model: "some-other-model" };
  const chunks = await collect(h.runtime.stream(other));
  assert.equal(chunks[0].reason.kind, "error");
  assert.equal(chunks[0].reason.failure.status, 503);
});

test("plugin command face is registered on the real context", () => {
  const h = makeHost();
  assert.ok(h.commands.has("modelfallback"));
  const status = h.commands
    .get("modelfallback")
    .handler({ rawInput: "status" });
  assert.equal(status.kind, "success");
  assert.match(status.text, new RegExp(PRIMARY));
  assert.match(status.text, new RegExp(FALLBACK));
});
