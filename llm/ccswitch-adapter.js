// CC Switch–backed adapter. Reads the currently selected provider from the
// CC Switch SQLite database (or a user-chosen override) and routes calls
// to the OpenAI endpoint the provider declares. Wire protocol is whatever
// the provider's `model_providers.ai.wire_api` says, with a Responses→Chat
// fallback the same way the CodexAdapter does.
import { LlmAdapter } from "../protocol/llm-types.js";
import { callResponses, callChatCompletions, isCodexOnlyError, joinApiUrl, normalizeReasoningEffort, USABLE_REASONING_EFFORTS } from "../protocol/openai.js";
import { clampRetries, parseFallbackModels, readSection } from "./fallback.js";
// dsh-cc-switch-0.1.6:ccswitch:imports
import { buildChatInput, buildResponsesInput } from "../protocol/messages.js";
import { listConfiguredModels, resolveFromEnvOrStore, } from "./resolve.js";
import { tls12Fetch } from "../protocol/tls12.js";
const LIVE_PROBE_TIMEOUT_MS = 15_000;
const LIVE_PROBE_ATTEMPTS = 3;
/** Used only when the provider TOML advertises no effort list of its own. */
const FALLBACK_EFFORT_IDS = USABLE_REASONING_EFFORTS;
export class CcSwitchAdapter extends LlmAdapter {
    options;
    constructor(options) {
        super();
        this.options = options;
    }
    providerInfo(provider) {
        if (provider === "ccswitch") {
            return { id: "ccswitch", name: "CC Switch" };
        }
        throw new Error(`CcSwitchAdapter does not know provider ${provider}`);
    }
    async listModels(provider) {
        if (provider !== "ccswitch")
            throw new Error(`unknown provider ${provider}`);
        // This used to return a hardcoded four-model list and never look upstream,
        // which is why the picker showed models the endpoint does not serve while
        // hiding the ones it does. Always try the live catalog first.
        const resolved = await this.resolveAll();
        const live = await this.tryLiveModels(resolved, undefined);
        return mergeModels(resolved.model, live, await this.configuredModels(resolved));
    }
    /**
     * Local fallback for the picker: the models CC Switch is actually configured
     * for. Used only when `/v1/models` could not be reached.
     */
    async configuredModels(resolved) {
        const configured = await listConfiguredModels(this.options.store).catch(() => []);
        const out = configured.map((c) => ({
            provider: "ccswitch",
            id: c.id,
            name: `${c.id}  (${c.providerName})`,
            description: "Configured in CC Switch.",
            inputModalities: ["text", "image"],
        }));
        if (out.length === 0) {
            out.push({
                provider: "ccswitch",
                id: resolved.model,
                name: resolved.model,
                description: "Model configured on the active CC Switch provider.",
                inputModalities: ["text", "image"],
            });
        }
        return out;
    }
    async resolveModel(provider, model, signal) {
        if (provider !== "ccswitch")
            throw new Error(`unknown provider ${provider}`);
        const resolved = await this.resolveAll();
        const live = await this.tryLiveModels(resolved, signal);
        const merged = mergeModels(resolved.model, live, await this.configuredModels(resolved));
        if (!merged.find((m) => m.id === model)) {
            merged.push({
                provider: "ccswitch",
                id: model,
                name: model,
                description: "Model fetched from CC Switch provider (static fallback).",
                inputModalities: ["text", "image"],
            });
        }
        return {
            provider: "ccswitch",
            id: model,
            name: model,
            description: "OpenAI-compatible model served through CC Switch.",
            inputModalities: ["text", "image"],
            context: { contextWindow: 400_000 },
            defaultMaxTokens: 16_384,
            reasoning: {
                efforts: effortList(resolved.enabledReasoningEfforts).map((id) => ({
                    id: id,
                    name: capitalize(id),
                    description: effortDescription(id),
                })),
                defaultEffort: (resolved.reasoningEffort || "medium"),
            },
            systemPromptUpdate: "in-history",
            toolUpdate: "in-history",
        };
    }
    async *stream(options) {
        if (options.provider !== "ccswitch") {
            throw new Error(`CcSwitchAdapter cannot serve provider ${options.provider}`);
        }
        const resolved = await this.resolveAll();
        yield* this.dispatch(resolved, options);
    }
    async resolveAll() {
        const settings = (await this.options.settingsNs
            .read("bridge")
            .catch(() => ({}))) ?? {};
        return resolveFromEnvOrStore(this.options.store, {
            providerIdOverride: settings?.activeProviderId || undefined,
            baseUrlOverride: settings?.baseUrlOverride || undefined,
            apiKeyOverride: settings?.apiKeyOverride || undefined,
            modelOverride: settings?.modelOverride || undefined,
            wireApiOverride: settings?.wireApi,
            reasoningEffortOverride: settings?.reasoningEffort,
        });
    }
    async tryLiveModels(resolved, signal) {
        if (!resolved.apiKey)
            return [];
        for (let attempt = 1; attempt <= LIVE_PROBE_ATTEMPTS; attempt++) {
            try {
                const res = await tls12Fetch(joinApiUrl(resolved.baseUrl, "/v1/models"), {
                    headers: { Authorization: `Bearer ${resolved.apiKey}` },
                    timeoutMs: LIVE_PROBE_TIMEOUT_MS,
                    signal,
                });
                if (!res.ok)
                    return [];
                const body = (await res.json());
                const models = (body.data ?? []).map((m) => ({
                    provider: "ccswitch",
                    id: m.id,
                    name: m.id,
                    inputModalities: ["text"],
                }));
                if (models.length > 0)
                    return models;
            }
            catch {
                // 重试
            }
        }
        return [];
    }
    async *dispatch(resolved, options) {
        // dsh-cc-switch-0.1.6:ccswitch:dispatch
        const bridge = await readSection(this.options.settingsNs);
        const canonical = bridge?.canonicalResponses === true;
        const fallbackModels = parseFallbackModels(bridge?.fallbackModels, options.model || resolved.model);
        const refusalRetries = clampRetries(bridge?.codexOnlyRetries);
        // The model actually on the wire. Starts as the requested one and
        // walks the fallback list when the upstream refuses the model.
        let currentModel = options.model || resolved.model;
        const clientOpts = {
            baseUrl: resolved.baseUrl,
            apiKey: resolved.apiKey,
            model: currentModel,
            reasoningEffort: options.reasoningEffort ?? resolved.reasoningEffort,
            signal: options.signal,
            retries: 0,
        };
        const respPayload = () => ({
            system: options.system,
            messages: buildResponsesInput(options.messages, { canonical }),
            tools: options.tools,
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            signal: options.signal,
        });
        const chatPayload = () => ({
            system: options.system,
            messages: buildChatInput(options.messages, options.system),
            tools: options.tools,
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            stop: options.stop,
            signal: options.signal,
        });
        let useChat = resolved.wireApi === "chat";
        let offset = 0; // 已发给用户的提示块占用的 index 数量
        let attempt = 0;
        let refusalAttempts = 0;
        let fallbackIndex = 0;
        let lastErr;
        const startedAt = Date.now();
        while (true) {
            attempt++;
            let emitted = 0;
            try {
                clientOpts.model = currentModel;
                const inner = useChat
                    ? callChatCompletions(clientOpts, chatPayload())
                    : callResponses(clientOpts, respPayload());
                for await (const chunk of inner) {
                    emitted++;
                    yield shiftChunkIndex(chunk, offset);
                }
                return;
            }
            catch (e) {
                lastErr = e;
                // 已经吐过内容就不能重来（会重复输出），如实报错。
                if (emitted > 0 || options.signal?.aborted)
                    throw e;
                // 上游拒绝的是「这个模型」，不是「这个请求」：账号只授权给官方
                // Codex 客户端用。该拒绝由一组轮换的上游席位发放，同一个模型下一
                // 次可能被接受，所以先重试几次；仍不行再换备用模型继续本轮。
                if (isCodexOnlyError(e)) {
                    if (refusalAttempts < refusalRetries) {
                        refusalAttempts++;
                        const waitMs = Math.min(1500 * refusalAttempts, 4000);
                        yield* noticeBlock(offset, `> ⚠️ 上游拒绝该模型（仅限 Codex 官方客户端），第 ${refusalAttempts} 次重试…\n\n`);
                        offset++;
                        await new Promise((r) => setTimeout(r, waitMs));
                        continue;
                    }
                    const next = fallbackModels[fallbackIndex];
                    if (next) {
                        fallbackIndex++;
                        refusalAttempts = 0;
                        currentModel = next;
                        yield* noticeBlock(offset, `> ⚠️ 上游拒绝该模型（仅限 Codex 官方客户端），已切换到备用模型 ${next} 继续本轮…\n\n`);
                        offset++;
                        await new Promise((r) => setTimeout(r, 500));
                        continue;
                    }
                    throw new Error(`上游拒绝该模型（仅限 Codex 官方客户端），且没有可用的备用模型：${e?.message ?? e}`);
                }
                if (!isRetryableTransportError(e, attempt))
                    throw e;
                if (attempt >= RETRY_MAX_ATTEMPTS || Date.now() - startedAt > RETRY_MAX_MS) {
                    throw new Error(`上游连续 ${attempt} 次中断，最后一次：${e?.message ?? e}`);
                }
                const switched = !useChat;
                useChat = true;
                const waitMs = Math.min(1000 * attempt, 4000);
                const transportNotice = `\n\n> ⚠️ 与上游的连接被中断（${e?.code ?? "read ECONNRESET"}）` +
                    `，正在第 ${attempt} 次重试` + (switched ? "（已改用 chat 端点）" : "") +
                    `，本回合已等待 ${Math.round((Date.now() - startedAt) / 1000)}s…\n\n`;
                console.warn(`[cc-switch-codex] 第 ${attempt} 次重试：${e?.code ?? e?.message}`);
                yield* noticeBlock(offset, transportNotice);
                offset++;
                await new Promise((r) => setTimeout(r, waitMs));
            }
        }
        // 只为让 lint 知道 lastErr 被使用（异常分支里会 throw）。
        void lastErr;
    }
}

/** One visible text block, used for retry / model-switch notices. */
async function* noticeBlock(index, text) {
    yield { type: "block-start", index, blockType: "text" };
    yield { type: "text-delta", index, text };
    yield { type: "block-end", index, block: { type: "text", text } };
}
// dsh-cc-switch-0.1.6:ccswitch:notice-helper
const RETRY_MAX_ATTEMPTS = 30;
const RETRY_MAX_MS = 15 * 60 * 1000;
const RETRYABLE_CODES = new Set([
    "ECONNRESET",
    "EPIPE",
    "ECONNABORTED",
    "ETIMEDOUT",
    "UND_ERR_SOCKET",
    "ERR_SOCKET_CLOSED",
    "EAI_AGAIN",
    "server",
]);
/** 只有「响应头都还没到」的传输类失败才值得重试；请求本身不合法就别空转。 */
function isRetryableTransportError(e, attempt) {
    const code = e?.code;
    if (code && RETRYABLE_CODES.has(code))
        return true;
    // 4xx/端点不存在：只在第一次尝试时允许（此时还能换到另一个端点重试一次）。
    if ((code === "client" || code === "endpoint-missing") && attempt === 1)
        return true;
    return /socket hang up|other side closed|aborted|ECONNRESET/i.test(String(e?.message ?? ""));
}
/** 把内层流的 index 整体后移，给前面已发出的「重试提示」腾出位置。 */
function shiftChunkIndex(chunk, offset) {
    if (!offset || !chunk || typeof chunk !== "object" || typeof chunk.index !== "number")
        return chunk;
    return { ...chunk, index: chunk.index + offset };
}

function mergeModels(current, live, staticFallback) {
    const seen = new Set();
    const out = [];
    for (const m of live) {
        if (seen.has(m.id))
            continue;
        seen.add(m.id);
        out.push(m);
    }
    for (const m of staticFallback) {
        if (seen.has(m.id))
            continue;
        seen.add(m.id);
        out.push(m);
    }
    if (!seen.has(current)) {
        out.push({
            provider: "ccswitch",
            id: current,
            name: current,
            inputModalities: ["text"],
        });
    }
    return out;
}
/**
 * The provider's advertised effort list, translated to values the endpoint
 * accepts and de-duplicated. A TOML advertising only `ultra` collapses to
 * `max`; an empty result falls back to the full supported ladder.
 */
function effortList(enabled) {
    const source = enabled && enabled.length > 0 ? enabled : FALLBACK_EFFORT_IDS;
    const out = [];
    for (const e of source) {
        const mapped = normalizeReasoningEffort(e);
        if (mapped && !out.includes(mapped))
            out.push(mapped);
    }
    return out.length > 0 ? out : [...FALLBACK_EFFORT_IDS];
}
function capitalize(s) {
    return s.charAt(0).toUpperCase() + s.slice(1);
}
function effortDescription(e) {
    switch (e) {
        case "none": return "No reasoning. Fastest and cheapest.";
        case "minimal": return "Bare-minimum reasoning budget.";
        case "low": return "Faster, cheaper, less deliberation.";
        case "medium": return "Balanced. Good default.";
        case "high": return "Stronger reasoning, longer latency.";
        case "xhigh": return "Extra reasoning budget, near-max quality.";
        case "max": return "Maximum reasoning budget. Use sparingly.";
        default: return "";
    }
}
