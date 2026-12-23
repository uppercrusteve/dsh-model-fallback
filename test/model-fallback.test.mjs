import test from "node:test";
import assert from "node:assert/strict";
import { apply, inject, name } from "../index.js";

const PRIMARY = { provider: "zzy", model: "DeepSeek-V4.1-Flash-1214" };
const FALLBACK = { provider: "zzy", model: "Qwen4-35B-A3B" };

const errorChunk = (failure) => ({
  type: "finish",
  reason: {
    kind: "error",
    failure: {
      code: "RATE_LIMITED",
      message: "overloaded",
      status: 429,
      ...failure,
    },
  },
});
const textChunk = { type: "text-delta", index: 0, text: "hi" };
const stopChunk = { type: "finish", reason: { kind: "stop" } };

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

function harness(config = {}, { primaryStream } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const warnings = [];
  const fallbackCalls = [];
  const runtime = {
    stream(options) {
      fallbackCalls.push(options);
      return primaryStream
        ? primaryStream(options)
        : (async function* () {
            yield { type: "text-delta", index: 0, text: "fallback-ok" };
            yield stopChunk;
          })();
    },
  };
  const ctx = {
    logger: { warn: (...args) => warnings.push(args), debug: () => {} },
    llm: runtime,
    commands: {
      register(definition) {
        commands.set(definition.name, definition);
        return () => commands.delete(definition.name);
      },
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {};
    },
  };
  apply(ctx, { primary: PRIMARY, fallback: FALLBACK, ...config });
  const listener = handlers.get("llm/stream")?.[0];
  assert.ok(listener, "llm/stream listener registered");
  const dispatch = (options, next) => listener.call(runtime, options, next);
  return {
    ctx,
    runtime,
    listener,
    dispatch,
    fallbackCalls,
    warnings,
    commands,
  };
}

const baseOptions = {
  provider: "zzy",
  model: PRIMARY.model,
  messages: [{ role: "user", content: "x" }],
};

test("exports the expected Host plugin face and no required imports", () => {
  assert.equal(name, "model-fallback");
  assert.deepEqual(inject, ["llm", "commands"]);
});

test("primary 429 before output re-issues the whole request to the fallback model", async () => {
  const h = harness();
  const primary = (async function* () {
    yield errorChunk();
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 1);
  assert.equal(h.fallbackCalls[0].model, FALLBACK.model);
  assert.equal(h.fallbackCalls[0].provider, "zzy");
  // Everything else rides along unchanged.
  assert.deepEqual(h.fallbackCalls[0].messages, baseOptions.messages);
  // The primary error chunk is swallowed; only the fallback stream surfaces.
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["text-delta", "finish"],
  );
  assert.equal(chunks[0].text, "fallback-ok");
  assert.equal(h.warnings.length, 1);
});

test("client errors (400/401/403/404) pass through without fallback", async () => {
  for (const status of [400, 401, 403, 404]) {
    const h = harness();
    const primary = (async function* () {
      yield errorChunk({ status, code: "BAD_REQUEST" });
    })();
    const chunks = await collect(h.dispatch(baseOptions, () => primary));
    assert.equal(
      h.fallbackCalls.length,
      0,
      `status ${status} must not fall back`,
    );
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].reason.kind, "error");
  }
});

test("errorScope all also falls back on client errors", async () => {
  const h = harness({ errorScope: "all" });
  const primary = (async function* () {
    yield errorChunk({ status: 400 });
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 1);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["text-delta", "finish"],
  );
});

test("failure after output started passes through without fallback", async () => {
  const h = harness();
  const primary = (async function* () {
    yield textChunk;
    yield errorChunk();
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 0);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["text-delta", "finish"],
  );
});

test("usage chunk before the error finish does not block the fallback", async () => {
  // Real pi-ai adapters emit a zero-token `usage` chunk right before a
  // request-level error finish chunk; usage is structural, not content.
  const h = harness();
  const usageChunk = {
    type: "usage",
    usage: { inputTokens: 0, outputTokens: 0 },
  };
  const primary = (async function* () {
    yield usageChunk;
    yield errorChunk();
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 1);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["text-delta", "finish"],
  );
});

test("block-start before the error finish blocks the fallback", async () => {
  // Block structure already reached the consumer: a restart would duplicate it.
  const h = harness();
  const blockStart = { type: "block-start", index: 0, blockType: "text" };
  const primary = (async function* () {
    yield blockStart;
    yield errorChunk();
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 0);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["block-start", "finish"],
  );
});

test("user cancellation (aborted) passes through without fallback", async () => {
  const h = harness();
  const aborted = {
    type: "finish",
    reason: {
      kind: "aborted",
      failure: { code: "ABORTED", message: "cancelled" },
    },
  };
  const primary = (async function* () {
    yield aborted;
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 0);
  assert.equal(chunks[0].reason.kind, "aborted");
});

test("healthy primary calls are untouched", async () => {
  const h = harness();
  const primary = (async function* () {
    yield textChunk;
    yield stopChunk;
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 0);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["text-delta", "finish"],
  );
});

test("calls to other models are untouched", async () => {
  const h = harness();
  const other = { ...baseOptions, model: "Qwen3-32B" };
  const primary = (async function* () {
    yield errorChunk();
  })();
  const chunks = await collect(h.dispatch(other, () => primary));
  assert.equal(h.fallbackCalls.length, 0);
  assert.equal(chunks.length, 1);
});

test("fixed primary provider ignores the same model on other providers", async () => {
  const h = harness({ primary: { provider: "zzy", model: PRIMARY.model } });
  const other = { ...baseOptions, provider: "nwafu" };
  const primary = (async function* () {
    yield errorChunk();
  })();
  const chunks = await collect(h.dispatch(other, () => primary));
  assert.equal(h.fallbackCalls.length, 0);
  assert.equal(chunks.length, 1);
});

test("enabled false disables the listener entirely", async () => {
  const h = harness({ enabled: false });
  const primary = (async function* () {
    yield errorChunk();
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 0);
  assert.equal(chunks.length, 1);
});

test("thrown dispatch failure before output falls back; after abort signal it rethrows", async () => {
  const h = harness();
  const chunks = await collect(
    h.dispatch(baseOptions, () => {
      throw new Error("socket hang up");
    }),
  );
  assert.equal(h.fallbackCalls.length, 1);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["text-delta", "finish"],
  );

  const h2 = harness();
  const controller = new AbortController();
  controller.abort(new Error("user stopped"));
  const abortedOptions = { ...baseOptions, signal: controller.signal };
  await assert.rejects(
    collect(
      h2.dispatch(abortedOptions, () => {
        throw controller.signal.reason;
      }),
    ),
    /user stopped/,
  );
  assert.equal(h2.fallbackCalls.length, 0);
});

test("fallback keeps a fixed fallback provider when configured", async () => {
  const h = harness({ fallback: { provider: "nwafu", model: FALLBACK.model } });
  const primary = (async function* () {
    yield errorChunk();
  })();
  await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls[0].provider, "nwafu");
  assert.equal(h.fallbackCalls[0].model, FALLBACK.model);
});

test("if the fallback also fails, its error surfaces as-is", async () => {
  const h = harness(
    {},
    {
      primaryStream: async function* () {
        yield errorChunk({ status: 503, code: "OVERLOADED" });
      },
    },
  );
  const primary = (async function* () {
    yield errorChunk({ status: 429 });
  })();
  const chunks = await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 1);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].reason.kind, "error");
  assert.equal(chunks[0].reason.failure.status, 503);
});

test("misconfiguration is rejected at activation", () => {
  assert.throws(
    () => harness({ primary: undefined }),
    /config\.primary\.model is required/,
  );
  assert.throws(
    () => harness({ primary: { model: "a" }, fallback: { model: "a" } }),
    /must differ from primary/,
  );
  // Same model but two fixed distinct providers is allowed.
  const h = harness({
    primary: { provider: "zzy", model: "m" },
    fallback: { provider: "nwafu", model: "m" },
  });
  assert.ok(h.listener);
});

test("/modelfallback reports status and toggles globally", async () => {
  const h = harness();
  const command = h.commands.get("modelfallback");
  assert.ok(command);
  const status = command.handler({ rawInput: "status" });
  assert.equal(status.kind, "success");
  assert.match(status.text, /模型回退：已开启/);
  assert.match(status.text, /DeepSeek-V4\.1-Flash-1214/);
  assert.match(status.text, /Qwen4-35B-A3B/);

  command.handler({ rawInput: "off" });
  const primary = (async function* () {
    yield errorChunk();
  })();
  await collect(h.dispatch(baseOptions, () => primary));
  assert.equal(h.fallbackCalls.length, 0, "off must stop fallback");

  command.handler({ rawInput: "on" });
  const primary2 = (async function* () {
    yield errorChunk();
  })();
  await collect(h.dispatch(baseOptions, () => primary2));
  assert.equal(h.fallbackCalls.length, 1, "on must re-enable fallback");

  const after = command.handler({ rawInput: "" });
  assert.match(after.text, /已回退 1 次/);
  const bad = command.handler({ rawInput: "???" });
  assert.equal(bad.kind, "error");
});
