/**
 * Model fallback on the `llm/stream` waterfall: while the primary model
 * (DeepSeek-V4.1-Flash-1214 by default) is healthy it is used as usual; when
 * a primary call fails with a rate-limit / overload / server-side (429, 5xx,
 * timeout) or transport error before any output was produced, the same
 * request is re-issued to the fallback model (Qwen4-35B-A3B by default) on
 * the same provider, so heavy-traffic DeepSeek errors no longer fail the
 * turn. Client-configuration errors (400/401/403/404), user cancellations,
 * and failures after output has started pass through unchanged; if the
 * fallback also fails, its error is surfaced as-is. Use
 * /modelfallback on|off|status for a global switch and status report.
 * No runtime dependency outside the DSH host.
 */

export const name = "model-fallback";
export const inject = ["llm", "commands"];

const USAGE = "用法：/modelfallback [on|off|status]";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read and validate one `{ provider?, model }` route from the row config. */
function routeOf(route, label) {
  if (
    !isRecord(route) ||
    typeof route.model !== "string" ||
    route.model.trim() === ""
  ) {
    throw new Error(`model-fallback: config.${label}.model is required`);
  }
  const provider =
    typeof route.provider === "string" && route.provider.trim() !== ""
      ? route.provider.trim()
      : undefined;
  return provider === undefined
    ? { model: route.model.trim() }
    : { provider, model: route.model.trim() };
}

/**
 * Server-side / traffic-shaped failures get one fallback attempt: HTTP 408,
 * 425, 429, any 5xx, and failures without a status (transport resets and
 * timeouts usually surface load-shaped). Deterministic client errors and
 * auth failures do not.
 */
function isServerSideFailure(failure) {
  const status = failure?.status;
  if (status === undefined) return true;
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function describeFailure(failure) {
  const code =
    typeof failure?.code === "string" && failure.code !== ""
      ? failure.code
      : "error";
  const status = Number.isInteger(failure?.status)
    ? ` (HTTP ${failure.status})`
    : "";
  const message =
    typeof failure?.message === "string" ? failure.message.slice(0, 160) : "";
  return `${code}${status}${message === "" ? "" : `: ${message}`}`;
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enabled?: boolean, primary?: { provider?: string, model?: string }, fallback?: { provider?: string, model?: string }, errorScope?: 'server-side' | 'all' }} [config]
 */
export function apply(ctx, config = {}) {
  const enabledByDefault = config?.enabled !== false;
  const primary = routeOf(config?.primary, "primary");
  const fallback = routeOf(config?.fallback, "fallback");
  const errorScope = config?.errorScope === "all" ? "all" : "server-side";

  // A fallback route identical to the primary route would re-enter this
  // listener forever; require a different model or two fixed distinct
  // providers before activating.
  const providersFixedAndDistinct =
    primary.provider !== undefined &&
    fallback.provider !== undefined &&
    primary.provider !== fallback.provider;
  if (primary.model === fallback.model && !providersFixedAndDistinct) {
    throw new Error(
      "model-fallback: fallback must differ from primary (different model, or different fixed providers)",
    );
  }

  let active = enabledByDefault;
  const stats = { count: 0, lastAt: 0, lastFailure: "", lastRoute: "" };

  function matches(options) {
    if (options?.model !== primary.model) return false;
    return (
      primary.provider === undefined || options.provider === primary.provider
    );
  }

  function warn(message, error) {
    try {
      ctx.logger?.warn?.(`model-fallback: ${message}`, error);
    } catch {
      // Logging must never interfere with model calls.
    }
  }

  function fallbackLabel(provider) {
    return `${provider === undefined ? "(与出错请求相同供应商)" : provider}/${fallback.model}`;
  }

  // Waterfall listener: `this` is bound to the LlmRuntime service by the
  // dispatcher; fall back to the injected service reference if absent.
  ctx.on("llm/stream", function (options, next) {
    if (!active || !matches(options)) return next();
    const runtime =
      this !== null && this !== undefined && typeof this.stream === "function"
        ? this
        : ctx.llm;
    const fallbackOptions = {
      ...options,
      ...(fallback.provider === undefined
        ? {}
        : { provider: fallback.provider }),
      model: fallback.model,
    };
    return (async function* () {
      let emitted = false;
      let pendingUsage;
      let failure;
      try {
        for await (const chunk of next()) {
          if (chunk.type === "usage") {
            // Buffer instead of yielding: a zero-token usage chunk often
            // precedes a request-level error finish chunk; yielding it would
            // leak a phantom usage event into a fallback turn.
            pendingUsage = chunk;
            continue;
          }
          if (
            chunk.type === "finish" &&
            chunk.reason?.kind === "error" &&
            !emitted
          ) {
            if (
              errorScope === "all" ||
              isServerSideFailure(chunk.reason.failure)
            ) {
              // The primary call died before producing anything: re-issue the
              // whole request to the fallback model, swallowing the buffered
              // usage chunk and the error finish chunk.
              failure = chunk.reason.failure;
              break;
            }
            if (pendingUsage !== undefined) {
              yield pendingUsage;
              pendingUsage = undefined;
            }
            yield chunk;
            continue;
          }
          if (pendingUsage !== undefined) {
            yield pendingUsage;
            pendingUsage = undefined;
          }
          emitted = true;
          yield chunk;
        }
      } catch (error) {
        // Consumer aborts and failures after output must stay visible.
        if (emitted || options.signal?.aborted) throw error;
        failure = {
          message: error instanceof Error ? error.message : String(error),
          code: "THROWN",
        };
      }
      if (failure === undefined) {
        // Defensive: a stream that ended without surfacing a buffered usage
        // chunk (finish chunk always terminates real streams).
        if (pendingUsage !== undefined) yield pendingUsage;
        return;
      }
      stats.count += 1;
      stats.lastAt = Date.now();
      stats.lastFailure = describeFailure(failure);
      stats.lastRoute = `${options.provider}/${options.model} -> ${fallbackOptions.provider}/${fallbackOptions.model}`;
      warn(
        `switched to ${fallbackLabel(fallback.provider === undefined ? options.provider : fallback.provider)} after error on ${options.provider}/${options.model}: ${stats.lastFailure}`,
      );
      for await (const chunk of runtime.stream(fallbackOptions)) {
        yield chunk;
      }
    })();
  });

  ctx.commands.register({
    definitionId: "@local/dsh-model-fallback",
    name: "modelfallback",
    description: "主模型出错时自动回退到备用模型；查看状态或切换开关",
    input: { hint: "[on|off|status]" },
    handler: ({ rawInput }) => {
      const action = String(rawInput ?? "")
        .trim()
        .toLowerCase();
      const primaryLabel = `${primary.provider ?? "(任意供应商)"}/${primary.model}`;
      const fallbackShown = fallbackLabel(fallback.provider);
      const scopeLabel =
        errorScope === "all"
          ? "所有错误"
          : "服务端/限流类错误（429、5xx、超时等）";
      if (action === "" || action === "status" || action === "状态") {
        const state = active ? "已开启" : "已关闭";
        const recent =
          stats.count === 0
            ? "本次进程启动后尚未发生回退。"
            : `本次进程启动后已回退 ${stats.count} 次；最近一次：${stats.lastRoute}，原因 ${stats.lastFailure}。`;
        return {
          kind: "success",
          text: `模型回退：${state}。主模型 ${primaryLabel}；命中${scopeLabel}错误且尚未产出内容时，自动回退到 ${fallbackShown}（供应商默认与出错请求相同）。回退后若再次出错，错误原样显示。\n${recent}\n${USAGE}`,
        };
      }
      if (action === "on" || action === "开启") {
        active = true;
        return {
          kind: "success",
          text: `模型回退：已开启。${primaryLabel} 命中${scopeLabel}错误时自动回退到 ${fallbackShown}。开关持续到本次 DSH 进程结束。`,
        };
      }
      if (action === "off" || action === "关闭") {
        active = false;
        return {
          kind: "success",
          text: `模型回退：已关闭。${primaryLabel} 出错时将不再自动回退，错误原样显示。开关持续到本次 DSH 进程结束。`,
        };
      }
      return {
        kind: "error",
        text: `未知的模型回退操作：${action || "(空)"}。${USAGE}`,
      };
    },
  });
}
