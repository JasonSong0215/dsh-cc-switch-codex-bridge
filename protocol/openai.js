// OpenAI Responses + Chat Completions client.
//
// Two streaming implementations live here. The first one (`callResponses`)
// targets `/v1/responses` — the Codex wire protocol. The second (`callChatCompletions`)
// targets `/v1/chat/completions` — the conventional OpenAI shape. The bridge
// in `dispatch.ts` calls Responses first and falls back to Chat Completions
// when the response is a 404/405 (endpoint not implemented) or 400 (request
// rejected because the model isn't a Responses model).
import { buildResponsesInput, buildChatInput, } from "./messages.js";
import { tls12Fetch } from "./tls12.js";
function err(message, status, body, code) {
    const e = new Error(message);
    e.status = status;
    e.code = code;
    if (body !== undefined)
        e.body = body;
    return e;
}

// dsh-cc-switch-0.1.6:openai:codex-only-helpers
/**
 * Recognise the upstream refusal that says the account may only be used by
 * the official Codex client.
 *
 * The gateway answers HTTP 200 and buries the refusal inside the SSE stream
 * (`response.failed`), so it never reaches the `!res.ok` branch. Both
 * shapes must be classified the same way, otherwise the adapter cannot tell
 * "this model is not entitled for this account" apart from "this request was
 * malformed" -- and the two need completely different recovery.
 */
const CODEX_ONLY_PATTERN = /only allows codex official clients|codex official client/i;
/** Tag an error as the Codex-only entitlement refusal. */
export function markCodexOnly(e) {
    if (!e)
        return e;
    e.code = "codex-only";
    e.status = 403;
    return e;
}
/** True when the error is the Codex-only entitlement refusal. */
export function isCodexOnlyError(e) {
    if (!e)
        return false;
    if (e.code === "codex-only")
        return true;
    return CODEX_ONLY_PATTERN.test(`${e.message ?? ""} ${e.body ?? ""}`);
}
/**
 * Build an error message that carries the upstream's own explanation.
 *
 * The bridge used to surface only `${status} ${statusText}`, so a rejected
 * request arrived as a bare "400 Bad Request" and the one-line JSON body naming
 * the offending field never reached the user or the logs. Always fold a
 * compacted body excerpt into the message; the full body stays on
 * `ProtocolError.body` for programmatic use.
 */
function describeFailure(label, res, body) {
    const head = `${label} ${res.status} ${res.statusText}`.trim();
    const excerpt = compactBody(body);
    return excerpt ? `${head}: ${excerpt}` : head;
}
function compactBody(body, limit = 400) {
    const flat = body.replace(/\s+/g, " ").trim();
    if (!flat)
        return "";
    return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}
// ---------------------------------------------------------------------------
// Reasoning effort
// ---------------------------------------------------------------------------
/**
 * Efforts the OpenAI-compatible endpoint accepts SYNTACTICALLY.
 *
 * Verified live: anything outside this set is rejected with `Invalid value:
 * 'X'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high',
 * 'xhigh', and 'max'.`
 */
export const SUPPORTED_REASONING_EFFORTS = [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];
/**
 * Efforts that were verified to actually RUN, not merely parse.
 *
 * Two further gates sit behind the syntactic set, both discovered by probing
 * the live provider:
 *   - per-model: `gpt-6.1-sol does not support reasoning effort "none"; use
 *     low, medium, high, xhigh or max` (400 for `none` and `minimal`)
 *   - per-account: `reasoning effort "max" is denied by this group's mapping
 *     policy` (403 for `max`)
 *
 * This is therefore the ladder offered by the picker and the settings schema:
 * the UI must not be able to produce a choice that fails at runtime.
 */
export const USABLE_REASONING_EFFORTS = ["low", "medium", "high", "xhigh"];
/**
 * The highest effort that runs for this provider, used as the translation
 * target for the "maximum" family.
 *
 * `max` is syntactically valid but denied by the account's group mapping
 * policy, so translating a maximum-effort request to `max` turns a working
 * session into a hard 403. `xhigh` is the highest value actually allowed.
 */
const PEAK_USABLE_EFFORT = "xhigh";
/**
 * Codex-flavoured names that CC Switch providers advertise in
 * `enabled-reasoning-efforts` but that fail on the wire. They are translated
 * rather than forwarded verbatim: forwarding `ultra` made every single request
 * fail with 400, and forwarding `max` fails with 403.
 *
 * The trade-off is explicit: on an account whose policy DOES allow `max`, this
 * still downgrades to `xhigh` — a small quality loss chosen over a guaranteed
 * failure.
 */
const REASONING_EFFORT_ALIASES = {
    ultra: PEAK_USABLE_EFFORT,
    persistent: PEAK_USABLE_EFFORT,
    maximum: PEAK_USABLE_EFFORT,
    highest: PEAK_USABLE_EFFORT,
    max: PEAK_USABLE_EFFORT,
};
/**
 * Map an arbitrary effort label onto something the endpoint accepts.
 *
 * Returns `undefined` for an unrecognized label so the caller omits the field
 * and the provider applies its own default. Guessing at an unknown label is
 * worse than letting the upstream decide, and forwarding it is a guaranteed
 * 400.
 */
export function normalizeReasoningEffort(value) {
    if (!value)
        return undefined;
    const v = value.trim().toLowerCase();
    if (!v)
        return undefined;
    // Aliases win over the syntactic set. Some names parse fine but are rejected
    // downstream — `max` is in `SUPPORTED_REASONING_EFFORTS` yet the account's
    // group mapping policy denies it — so translation must happen before the
    // membership test, not after it.
    const alias = REASONING_EFFORT_ALIASES[v];
    if (alias)
        return alias;
    if (SUPPORTED_REASONING_EFFORTS.includes(v))
        return v;
    return undefined;
}
/**
 * Send one streaming call to /v1/responses, returning the converted chunk
 * stream. The caller is expected to abort the signal if the model needs to
 * fall back to /v1/chat/completions; we surface a typed error in that case.
 */
export async function* callResponses(opts, payload) {
    const fetchImpl = opts.fetchImpl ?? tls12Fetch;
    // Normalize at the wire boundary so no caller can forward an effort label the
    // endpoint rejects (the `ultra` regression produced a 400 on every request).
    const reasoningEffort = normalizeReasoningEffort(opts.reasoningEffort);
    const body = {
        model: opts.model,
        input: payload.messages,
        stream: true,
        ...(reasoningEffort
            ? { reasoning: { effort: reasoningEffort } }
            : {}),
        ...(payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
        ...(payload.maxTokens !== undefined ? { max_output_tokens: payload.maxTokens } : {}),
        ...(payload.system ? { instructions: payload.system } : {}),
        ...(payload.tools && payload.tools.length > 0
            ? { tools: payload.tools.map(toOpenAITool) }
            : {}),
    };
    const url = joinApiUrl(opts.baseUrl, "/v1/responses");
    const res = await fetchImpl(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${opts.apiKey}`,
            Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal: payload.signal ?? opts.signal,
        ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
    });
    if (!res.ok) {
        const text = await safeText(res);
        const failure = err(describeFailure("Responses", res, text), res.status, text, classify(res.status));
        // dsh-cc-switch-0.1.6:openai:callResponses-http
        if (isCodexOnlyError(failure))
            throw markCodexOnly(failure);
        throw failure;
    }
    if (!res.body)
        throw err("empty body");
    yield* parseResponsesSse(res.body);
}
/** Send one streaming call to /v1/chat/completions. */
export async function* callChatCompletions(opts, payload) {
    const fetchImpl = opts.fetchImpl ?? tls12Fetch;
    // Normalize at the wire boundary so no caller can forward an effort label the
    // endpoint rejects (the `ultra` regression produced a 400 on every request).
    const reasoningEffort = normalizeReasoningEffort(opts.reasoningEffort);
    const body = {
        model: opts.model,
        messages: payload.messages,
        stream: true,
        ...(reasoningEffort
            ? { reasoning_effort: reasoningEffort }
            : {}),
        ...(payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
        ...(payload.maxTokens !== undefined ? { max_tokens: payload.maxTokens } : {}),
        ...(payload.stop ? { stop: payload.stop } : {}),
        ...(payload.tools && payload.tools.length > 0
            ? { tools: payload.tools.map(toOpenAITool) }
            : {}),
    };
    const url = joinApiUrl(opts.baseUrl, "/v1/chat/completions");
    const res = await fetchImpl(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${opts.apiKey}`,
            Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal: payload.signal ?? opts.signal,
        ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
    });
    if (!res.ok) {
        const text = await safeText(res);
        const failure = err(describeFailure("ChatCompletions", res, text), res.status, text, classify(res.status));
        // dsh-cc-switch-0.1.6:openai:callChat-http
        if (isCodexOnlyError(failure))
            throw markCodexOnly(failure);
        throw failure;
    }
    if (!res.body)
        throw err("empty body");
    yield* parseChatCompletionsSse(res.body);
}
// Wire indexes identify items; the host needs a unique index for each block.
class StreamingBlocks {
    nextIndex = 0;
    blocks = new Map();
    get(key, type) {
        let block = this.blocks.get(key);
        if (!block) {
            block = { index: this.nextIndex++, type, args: "", text: "", emittedArgs: 0, started: false, closed: false };
            this.blocks.set(key, block);
        }
        return block;
    }
    get hasTools() {
        return [...this.blocks.values()].some(block => block.type === "tool-call");
    }
    *start(block) {
        if (block.started || block.closed)
            return;
        block.started = true;
        yield { type: "block-start", index: block.index, blockType: block.type };
    }
    *toolDelta(block) {
        // Buffer arguments until the upstream has supplied the call's metadata.
        if (block.closed || !block.id || !block.name)
            return;
        yield {
            type: "tool-call-delta",
            index: block.index,
            id: block.id,
            name: block.name,
            argumentsDelta: block.args.slice(block.emittedArgs),
        };
        block.emittedArgs = block.args.length;
    }
    *close(block) {
        if (block.closed)
            return;
        if (block.type === "tool-call") {
            if (!block.id || !block.name)
                throw err("Incomplete streamed tool call: missing ID or name", undefined, undefined, "invalid-tool-call");
            yield* this.toolDelta(block);
        }
        yield* this.start(block);
        yield finishBlock(block.index, block);
        block.closed = true;
    }
    *closeAll() {
        for (const block of this.blocks.values())
            yield* this.close(block);
    }
}
// Most providers send metadata once. Accept shards and repeated full values too.
function appendMetadata(current, fragment) {
    if (typeof fragment !== "string" || !fragment)
        return current;
    if (!current || fragment.startsWith(current))
        return fragment;
    return current + fragment;
}
function reconcileArguments(block, value) {
    if (typeof value !== "string")
        return;
    if (!value.startsWith(block.args)) {
        throw err("Streamed tool arguments disagree with the completed arguments", undefined, undefined, "invalid-tool-call");
    }
    block.args = value;
}
async function* parseResponsesSse(body) {
    const state = new StreamingBlocks();
    const toolsByOutput = new Map();
    const toolsByItem = new Map();
    function toolFor(evt, item = {}) {
        const output = evt.output_index;
        const itemId = item.id ?? evt.item_id;
        let block = output != null ? toolsByOutput.get(output) : undefined;
        if (!block && itemId)
            block = toolsByItem.get(itemId);
        if (!block) {
            if (output == null && !itemId)
                throw err("Streamed tool call has no output index or item ID");
            block = state.get(output != null ? `tool:${output}` : `tool-item:${itemId}`, "tool-call");
        }
        if (output != null)
            toolsByOutput.set(output, block);
        if (itemId)
            toolsByItem.set(itemId, block);
        // Responses item.id identifies the output item, not the tool result's call.
        if (typeof item.call_id === "string" && item.call_id)
            block.id = item.call_id;
        if (typeof item.name === "string" && item.name)
            block.name = item.name;
        return block;
    }
    for await (const data of sseData(body)) {
        if (data === "[DONE]")
            break;
        // dsh-cc-switch-0.1.6:openai:responses-sse-probe
        // Probe the RAW frame BEFORE parsing it. The gateway smuggles the
        // entitlement refusal in as a bare line that is glued to the next
        // `event:` field, so `JSON.parse` throws on it and the `catch`
        // branch below would swallow the refusal silently.
        if (CODEX_ONLY_PATTERN.test(data)) {
            const failure = err(`upstream refused the request: ${compactBody(data)}`, 403, data, "codex-only");
            throw markCodexOnly(failure);
        }
        let evt;
        try {
            evt = JSON.parse(data);
        }
        catch {
            continue;
        }
        const t = evt.type;
        if (t === "response.output_text.delta" || t === "response.reasoning_summary_text.delta") {
            const type = t === "response.output_text.delta" ? "text" : "reasoning";
            const part = type === "text" ? evt.content_index ?? 0 : evt.summary_index ?? 0;
            const block = state.get(`${type}:${evt.output_index ?? evt.item_id ?? 0}:${part}`, type);
            if (block.closed)
                continue;
            yield* state.start(block);
            const text = typeof evt.delta === "string" ? evt.delta : "";
            block.text += text;
            yield { type: type === "text" ? "text-delta" : "reasoning-delta", index: block.index, text };
            continue;
        }
        if ((t === "response.output_item.added" || t === "response.output_item.done") && evt.item?.type === "function_call") {
            const block = toolFor(evt, evt.item);
            if (block.closed)
                continue;
            yield* state.start(block);
            reconcileArguments(block, evt.item.arguments);
            yield* state.toolDelta(block);
            if (t === "response.output_item.done")
                yield* state.close(block);
            continue;
        }
        if (t === "response.function_call_arguments.delta" || t === "response.function_call_arguments.done") {
            const block = toolFor(evt);
            if (block.closed)
                continue;
            yield* state.start(block);
            if (t.endsWith(".delta"))
                block.args += evt.delta ?? "";
            else
                reconcileArguments(block, evt.arguments);
            yield* state.toolDelta(block);
            // output_item.done can still supply the authoritative call_id and name.
            continue;
        }
        if (t === "response.completed" || t === "response.incomplete") {
            for (const [output_index, item] of (evt.response?.output ?? []).entries()) {
                if (item.type !== "function_call")
                    continue;
                const block = toolFor({ output_index }, item);
                if (block.closed)
                    continue;
                yield* state.start(block);
                reconcileArguments(block, item.arguments);
            }
            yield* state.closeAll();
            const usage = evt.response?.usage;
            if (usage) {
                yield {
                    type: "usage",
                    usage: {
                        inputTokens: usage.input_tokens ?? 0,
                        outputTokens: usage.output_tokens ?? 0,
                        totalTokens: usage.total_tokens,
                        cacheReadTokens: usage.input_tokens_details?.cached_tokens,
                        reasoningTokens: usage.output_tokens_details?.reasoning_tokens,
                    },
                };
            }
            yield { type: "finish", reason: { kind: t === "response.incomplete" ? "max-tokens" : state.hasTools ? "tool-calls" : "stop" } };
            return;
        }
        if (t === "response.error" || t === "response.failed" || t === "error") {
            const message = evt.message ?? evt.error?.message ?? evt.response?.error?.message ?? "responses error";
            const failure = err(message, evt.status, JSON.stringify(evt), classify(evt.status));
            // dsh-cc-switch-0.1.6:openai:responses-sse
            if (isCodexOnlyError(failure))
                throw markCodexOnly(failure);
            throw failure;
        }
    }
    yield* state.closeAll();
    yield { type: "finish", reason: { kind: state.hasTools ? "tool-calls" : "stop" } };
}
async function* parseChatCompletionsSse(body) {
    const state = new StreamingBlocks();
    let finishReason;
    for await (const data of sseData(body)) {
        if (data === "[DONE]")
            break;
        // dsh-cc-switch-0.1.6:openai:chat-sse
        // Probe the RAW frame before parsing it -- see the note in the
        // Responses branch above.
        if (CODEX_ONLY_PATTERN.test(data)) {
            const failure = err(`upstream refused the request: ${compactBody(data)}`, 403, data, "codex-only");
            throw markCodexOnly(failure);
        }
        let evt;
        try {
            evt = JSON.parse(data);
        }
        catch {
            continue;
        }
        if (evt.error) {
            const failure = err(evt.error.message ?? "chat completions error", evt.status, JSON.stringify(evt), classify(evt.status));
            if (isCodexOnlyError(failure))
                throw markCodexOnly(failure);
            throw failure;
        }
        // Usage may be sent in a separate frame after finish_reason.
        if (evt.usage) {
            yield {
                type: "usage",
                usage: {
                    inputTokens: evt.usage.prompt_tokens ?? 0,
                    outputTokens: evt.usage.completion_tokens ?? 0,
                    totalTokens: evt.usage.total_tokens,
                    cacheReadTokens: evt.usage.prompt_tokens_details?.cached_tokens,
                    reasoningTokens: evt.usage.completion_tokens_details?.reasoning_tokens,
                },
            };
        }
        const choice = evt.choices?.[0];
        if (!choice)
            continue;
        const delta = choice.delta ?? {};
        const idx = choice.index ?? 0;
        for (const [type, text] of [["text", delta.content], ["reasoning", delta.reasoning ?? delta.reasoning_content]]) {
            if (typeof text !== "string" || !text)
                continue;
            const block = state.get(`${type}:${idx}`, type);
            if (block.closed)
                continue;
            yield* state.start(block);
            block.text += text;
            yield { type: type === "text" ? "text-delta" : "reasoning-delta", index: block.index, text };
        }
        if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
                // Every delta keeps the tool index, but often omits its ID and name.
                const block = state.get(`tool:${idx}:${tc.index ?? 0}`, "tool-call");
                if (block.closed)
                    continue;
                yield* state.start(block);
                block.id = appendMetadata(block.id, tc.id);
                block.name = appendMetadata(block.name, tc.function?.name);
                block.args += tc.function?.arguments ?? "";
                yield* state.toolDelta(block);
            }
        }
        if (choice.finish_reason) {
            finishReason = mapFinish(choice.finish_reason);
            yield* state.closeAll();
        }
    }
    yield* state.closeAll();
    yield { type: "finish", reason: { kind: finishReason ?? (state.hasTools ? "tool-calls" : "stop") } };
}
function mapFinish(r) {
    if (r === "tool_calls")
        return "tool-calls";
    if (r === "length")
        return "max-tokens";
    return "stop";
}
function finishBlock(idx, blk) {
    if (blk.type === "text")
        return { type: "block-end", index: idx, block: { type: "text", text: blk.text } };
    if (blk.type === "reasoning")
        return { type: "block-end", index: idx, block: { type: "reasoning", text: blk.text } };
    return { type: "block-end", index: idx, block: { type: "tool-call", id: blk.id, name: blk.name ?? "", arguments: blk.args } };
}
// Read complete SSE data frames, including a final frame with no newline.
async function* sseData(body) {
    const decoder = new TextDecoder();
    let buffer = "";
    let data = [];
    function line(value) {
        value = value.replace(/\r$/, "");
        if (!value) {
            if (!data.length)
                return undefined;
            const frame = data.join("\n");
            data = [];
            return frame;
        }
        if (value.startsWith("data:"))
            data.push(value.slice(5).replace(/^ /, ""));
        else if (value.startsWith("event:") || value.startsWith(":") || value.startsWith("id:") || value.startsWith("retry:"))
            // SSE control fields carry no payload.
            return undefined;
        else
            // dsh-cc-switch-0.1.6:openai:sse-bare-lines
            // A bare line is not a valid SSE field, but the gateway uses one
            // to smuggle the entitlement refusal past a naive reader. Keep it
            // as a frame so the caller can inspect it.
            data.push(value);
        return undefined;
    }
    for await (const raw of streamChunks(body)) {
        buffer += decoder.decode(raw, { stream: true });
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
            const frame = line(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            if (frame !== undefined)
                yield frame;
        }
    }
    buffer += decoder.decode();
    if (buffer) {
        const frame = line(buffer);
        if (frame !== undefined)
            yield frame;
    }
    if (data.length)
        yield data.join("\n");
}
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function* streamChunks(body) {
    const reader = body.getReader();
    while (true) {
        const { done, value } = await reader.read();
        if (done)
            return;
        if (value)
            yield value;
    }
}
async function safeText(res) {
    try {
        return await res.text();
    }
    catch {
        return "";
    }
}
function toOpenAITool(t) {
    return {
        type: "function",
        function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
        },
    };
}
/**
 * Join a provider `base_url` with an API path, tolerating a base that already
 * carries the version segment.
 *
 * CC Switch stores `base_url` WITH `/v1` already present (for example
 * `https://gateway.example.com/v1`). Blindly appending `/v1/responses` produced
 * `/v1/v1/responses`, which the upstream answers with a plain-text
 * `404 page not found`. That one bug broke the Responses call, its Chat
 * Completions fallback, AND `/v1/models` — so the model picker silently fell
 * back to a hardcoded list. Always build request URLs through this helper.
 */
export function joinApiUrl(base, path) {
    const b = base.replace(/\/+$/, "");
    let p = path.startsWith("/") ? path : `/${path}`;
    const version = b.match(/\/v\d+[a-z]*$/i);
    if (version && p.toLowerCase().startsWith(`${version[0].toLowerCase()}/`)) {
        p = p.slice(version[0].length);
    }
    return b + p;
}
function classify(status) {
    if (status === 401 || status === 403)
        return "unauthorized";
    if (status === 404 || status === 405)
        return "endpoint-missing";
    if (status === 429)
        return "rate-limited";
    if (status >= 500)
        return "server";
    return "client";
}
void buildResponsesInput;
void buildChatInput;
