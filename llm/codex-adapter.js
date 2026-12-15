import { tls12Fetch } from "../protocol/tls12.js";
// Direct OpenAI Codex adapter. Talks to the OpenAI API using only
// environment variables — does NOT consult the CC Switch store. This
// adapter is the "official" route (`codex`) the DSH profile ships with
// pre-wired; we keep it here so the bundle remains self-contained and
// so users can opt out of CC Switch without uninstalling the plugin.
import { LlmAdapter } from "../protocol/llm-types.js";
import { callResponses, callChatCompletions, isCodexOnlyError, joinApiUrl, USABLE_REASONING_EFFORTS } from "../protocol/openai.js";
import { clampRetries, parseFallbackModels, readSection } from "./fallback.js";
// dsh-cc-switch-0.1.6:codex:imports
import { buildChatInput, buildResponsesInput } from "../protocol/messages.js";
import { normalizeReasoning, resolveFromEnvOrStore } from "./resolve.js";
/** Efforts verified to run. See `USABLE_REASONING_EFFORTS`. */
const EFFORT_IDS = USABLE_REASONING_EFFORTS;
/** Last-resort placeholder list, used only when nothing upstream answers. */
const KNOWN_MODELS = [
    {
        provider: "codex",
        id: "gpt-5",
        name: "GPT-5 (Codex)",
        description: "Latest OpenAI Codex model, recommended for daily work.",
        inputModalities: ["text", "image"],
    },
    {
        provider: "codex",
        id: "gpt-5-mini",
        name: "GPT-5 mini",
        description: "Cost-effective Codex variant.",
        inputModalities: ["text"],
    },
    {
        provider: "codex",
        id: "gpt-5-codex",
        name: "GPT-5 Codex",
        description: "Codex-flavoured GPT-5 trained for long-horizon coding.",
        inputModalities: ["text", "image"],
    },
    {
        provider: "codex",
        id: "o3",
        name: "o3",
        description: "Reasoning model, OpenAI Responses native.",
        inputModalities: ["text", "image"],
    },
];
export class CodexAdapter extends LlmAdapter {
    options;
    constructor(options) {
        super();
        this.options = options;
    }
    providerInfo(provider) {
        if (provider === "codex") {
            return { id: "codex", name: "OpenAI Codex" };
        }
        throw new Error(`CodexAdapter does not know provider ${provider}`);
    }
    async listModels(provider) {
        if (provider !== "codex")
            throw new Error(`unknown provider ${provider}`);
        const live = await this.tryLiveModels(undefined);
        return live.length > 0 ? live : KNOWN_MODELS;
    }
    /**
     * Ask the endpoint for its catalog. When no `OPENAI_BASE_URL` is wired into
     * the environment this falls back to the resolved CC Switch provider, so the
     * picker reflects the models actually served rather than a hardcoded handful.
     * Discovery only — `stream()` still resolves strictly from the environment.
     */
    async tryLiveModels(signal) {
        const settings = (await this.options.settingsNs.read("codex").catch(() => ({}))) ?? {};
        let baseUrl = settings?.baseUrlOverride ?? process.env.OPENAI_BASE_URL;
        let apiKey = process.env.OPENAI_API_KEY ?? "";
        if (!baseUrl) {
            try {
                const r = await resolveFromEnvOrStore(this.options.store, {
                    providerIdOverride: "env",
                });
                baseUrl = r.baseUrl;
                apiKey = r.apiKey;
            }
            catch {
                return [];
            }
        }
        if (!baseUrl)
            return [];
        try {
            const res = await tls12Fetch(joinApiUrl(baseUrl, "/v1/models"), {
                headers: { Authorization: `Bearer ${apiKey}` },
                signal,
            });
            if (!res.ok)
                return [];
            const body = (await res.json());
            return (body.data ?? []).map((m) => ({
                provider: "codex",
                id: m.id,
                name: m.id,
                inputModalities: ["text", "image"],
            }));
        }
        catch {
            return [];
        }
    }
    async resolveModel(provider, model, signal) {
        if (provider !== "codex")
            throw new Error(`unknown provider ${provider}`);
        const settings = (await this.options.settingsNs.read("codex").catch(() => ({}))) ?? {};
        const baseUrl = settings?.baseUrlOverride ?? process.env.OPENAI_BASE_URL;
        if (baseUrl) {
            try {
                const res = await tls12Fetch(joinApiUrl(baseUrl, "/v1/models"), {
                    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY ?? ""}` },
                    signal,
                });
                if (res.ok) {
                    const body = (await res.json());
                    if (body.data?.find((m) => m.id === model)) {
                        return this.bakeResolved(model, settings);
                    }
                }
            }
            catch {
                // ignore; fall back to static
            }
        }
        return this.bakeResolved(model, settings);
    }
    bakeResolved(model, settings) {
        return {
            provider: "codex",
            id: model,
            name: model,
            description: "OpenAI Codex model",
            inputModalities: ["text", "image"],
            context: { contextWindow: 400_000 },
            defaultMaxTokens: 16_384,
            reasoning: {
                efforts: EFFORT_IDS.map((id) => ({
                    id: id,
                    name: capitalize(id),
                    description: effortDescription(id),
                })),
                defaultEffort: "medium",
            },
            systemPromptUpdate: "in-history",
            toolUpdate: "in-history",
        };
    }
    async *stream(options) {
        if (options.provider !== "codex")
            throw new Error(`CodexAdapter cannot serve provider ${options.provider}`);
        const settings = (await this.options.settingsNs.read("codex").catch(() => ({}))) ?? {};
        const resolved = await resolveFromEnvOrStore(this.options.store, {
            providerIdOverride: "env",
            baseUrlOverride: settings?.baseUrlOverride || undefined,
            apiKeyOverride: settings?.apiKeyOverride || undefined,
            modelOverride: options.model,
            wireApiOverride: settings?.wireApi ?? "responses",
            reasoningEffortOverride: settings?.reasoningEffort ??
                options.reasoningEffort,
        });
        yield* this.dispatch(resolved, options);
    }
    async *dispatch(resolved, options) {
        // dsh-cc-switch-0.1.6:codex:dispatch
        const bridge = await readSection(this.options.settingsNs);
        const canonical = bridge?.canonicalResponses === true;
        const fallbackModels = parseFallbackModels(bridge?.fallbackModels, options.model || resolved.model);
        const refusalRetries = clampRetries(bridge?.codexOnlyRetries);
        let currentModel = options.model || resolved.model;
        const clientOpts = {
            baseUrl: resolved.baseUrl,
            apiKey: resolved.apiKey,
            model: currentModel,
            reasoningEffort: resolved.reasoningEffort,
            signal: options.signal,
        };
        let refusalAttempts = 0;
        let fallbackIndex = 0;
        while (true) {
            clientOpts.model = currentModel;
            try {
                if (resolved.wireApi === "chat") {
                    yield* callChatCompletions(clientOpts, {
                        system: options.system,
                        messages: buildChatInput(options.messages, options.system),
                        tools: options.tools,
                        temperature: options.temperature,
                        maxTokens: options.maxTokens,
                        stop: options.stop,
                        signal: options.signal,
                    });
                    return;
                }
                try {
                    yield* callResponses(clientOpts, {
                        system: options.system,
                        messages: buildResponsesInput(options.messages, { canonical }),
                        tools: options.tools,
                        temperature: options.temperature,
                        maxTokens: options.maxTokens,
                        signal: options.signal,
                    });
                }
                catch (e) {
                    if (e?.code === "endpoint-missing" || e?.code === "client") {
                        try {
                            yield* callChatCompletions(clientOpts, {
                                system: options.system,
                                messages: buildChatInput(options.messages, options.system),
                                tools: options.tools,
                                temperature: options.temperature,
                                maxTokens: options.maxTokens,
                                stop: options.stop,
                                signal: options.signal,
                            });
                        }
                        catch (fallbackErr) {
                            // Surface BOTH failures; the Responses error is usually the cause.
                            const primary = e?.message ?? String(e);
                            const secondary = fallbackErr?.message ?? String(fallbackErr);
                            if (fallbackErr && typeof fallbackErr === "object") {
                                fallbackErr.message =
                                    `Responses failed (${primary}); ChatCompletions fallback also failed (${secondary})`;
                                if (fallbackErr.code === undefined)
                                    fallbackErr.code = e?.code;
                            }
                            throw fallbackErr;
                        }
                        return;
                    }
                    throw e;
                }
                return;
            }
            catch (e) {
                // The upstream refused this MODEL (the account is entitled to
                // the official Codex client only). Retry it, then continue the
                // turn on the next configured fallback model.
                if (isCodexOnlyError(e)) {
                    if (refusalAttempts < refusalRetries) {
                        refusalAttempts++;
                        console.warn(`[cc-switch-codex] 上游拒绝模型 ${currentModel}，第 ${refusalAttempts} 次重试`);
                        await new Promise((r) => setTimeout(r, Math.min(1500 * refusalAttempts, 4000)));
                        continue;
                    }
                    const next = fallbackModels[fallbackIndex];
                    if (next) {
                        fallbackIndex++;
                        refusalAttempts = 0;
                        currentModel = next;
                        console.warn(`[cc-switch-codex] 上游拒绝模型 ${currentModel}，切换到备用模型 ${next}`);
                        await new Promise((r) => setTimeout(r, 500));
                        continue;
                    }
                    throw new Error(`上游拒绝该模型（仅限 Codex 官方客户端），且没有可用的备用模型：${e?.message ?? e}`);
                }
                throw e;
            }
        }
    }
}
void normalizeReasoning;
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
