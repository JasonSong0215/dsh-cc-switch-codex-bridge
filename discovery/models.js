// Live + static model discovery for both adapter routes. The discovery
// function is registered with the DSH `llm` service under
// `ccswitch.codex-bridge`. DSH calls it whenever the user opens a model
// picker — it is expected to return fast, so the live HTTP probe is
// aggressively time-bounded and the static fallback is always present.
import { joinApiUrl, normalizeReasoningEffort, USABLE_REASONING_EFFORTS, } from "../protocol/openai.js";
import { listConfiguredModels, resolveFromEnvOrStore } from "../llm/resolve.js";
import { tls12Fetch } from "../protocol/tls12.js";
const cache = new Map();
const DEFAULT_TTL = 60_000;
const LIVE_PROBE_TIMEOUT_MS = 15_000;
const LIVE_PROBE_ATTEMPTS = 3;
export async function discoverModels(opts) {
    const settings = (await opts.settingsNs
        .read("bridge")
        .catch(() => ({}))) ?? {};
    const resolved = await resolveFromEnvOrStore(opts.store, {
        providerIdOverride: settings?.activeProviderId || undefined,
        baseUrlOverride: settings?.baseUrlOverride || undefined,
        apiKeyOverride: settings?.apiKeyOverride || undefined,
        modelOverride: settings?.modelOverride || undefined,
        wireApiOverride: settings?.wireApi,
        reasoningEffortOverride: settings?.reasoningEffort,
    });
    const fetchImpl = opts.fetchImpl ?? fetch;
    const cacheKey = `ccswitch:${resolved.baseUrl}:${resolved.providerId}`;
    const now = Date.now();
    let live = [];
    let source = "static";
    const cached = cache.get(cacheKey);
    if (cached && cached.expires > now) {
        live = cached.live;
        if (live.length > 0)
            source = "mixed";
    }
    else if (resolved.apiKey) {
        const modelsUrl = joinApiUrl(resolved.baseUrl, "/v1/models");
        const authHeaders = { Authorization: `Bearer ${resolved.apiKey}` };
        for (let attempt = 1; attempt <= LIVE_PROBE_ATTEMPTS && live.length === 0; attempt++) {
            try {
                const res = opts.fetchImpl
                    ? await opts.fetchImpl(modelsUrl, {
                        headers: authHeaders,
                        signal: AbortSignal.timeout(opts.probeTimeoutMs ?? LIVE_PROBE_TIMEOUT_MS),
                    })
                    : await tls12Fetch(modelsUrl, { headers: authHeaders, timeoutMs: LIVE_PROBE_TIMEOUT_MS });
                if (res.ok) {
                    const body = (await res.json());
                    live = (body.data ?? []).map((m) => ({
                        provider: "ccswitch",
                        id: m.id,
                        name: m.id,
                        inputModalities: ["text"],
                    }));
                    if (live.length > 0)
                        source = "live";
                }
            }
            catch {
                // 握手/超时抖动，重试；三次都失败才落回静态列表
            }
        }
        // 失败的空结果绝不入缓存：缓存空列表正是"刚刷新出来又消失"的成因
        if (live.length > 0)
            cache.set(cacheKey, { live, expires: now + (opts.cacheTtlMs ?? DEFAULT_TTL) });
        else
            cache.delete(cacheKey);
    }
    // Local fallback for when the endpoint cannot be reached. This used to be a
    // hardcoded list of models (`gpt-5`, `o3`, …) that the configured provider may
    // not even serve, which is what made the picker look both short and wrong.
    // Now it is whatever CC Switch is genuinely configured for.
    const configured = await listConfiguredModels(opts.store).catch(() => []);
    const staticFallback = configured.length > 0
        ? configured.map((c) => ({
            provider: "ccswitch",
            id: c.id,
            name: `${c.id}  (${c.providerName})`,
            inputModalities: ["text", "image"],
        }))
        : [
            {
                provider: "ccswitch",
                id: resolved.model,
                name: resolved.model,
                inputModalities: ["text", "image"],
            },
        ];
    return {
        providers: [
            { id: "codex", name: "OpenAI Codex" },
            { id: "ccswitch", name: "CC Switch" },
        ],
        models: mergeUnique(live, staticFallback),
        staticFallback,
        source,
        enabledReasoningEfforts: resolved.enabledReasoningEfforts,
        resolvedProvider: {
            id: resolved.providerId,
            name: resolved.providerName,
            baseUrl: resolved.baseUrl,
            model: resolved.model,
            wireApi: resolved.wireApi,
            reasoningEffort: resolved.reasoningEffort,
            sandboxMode: resolved.sandboxMode,
            approvalMode: resolved.approvalMode,
        },
    };
}
const EFFORT_INFO = {
    low: { name: "Low", description: "Faster, cheaper, less deliberation." },
    medium: { name: "Medium", description: "Balanced default." },
    high: { name: "High", description: "Stronger reasoning, longer latency." },
    xhigh: { name: "Extra high", description: "Near-maximum quality." },
};
const DEFAULT_EFFORT_IDS = USABLE_REASONING_EFFORTS;
/**
 * The effort options to offer. Prefers the list the active provider advertises
 * in its own TOML (`[desktop] enabled-reasoning-efforts`), but every entry goes
 * through `normalizeReasoningEffort` first: provider TOMLs advertise Codex-CLI
 * names such as `ultra` and `persistent` that the endpoint rejects with 400, so
 * they are collapsed onto the highest value that actually runs (`xhigh`) rather
 * than offered verbatim.
 */
export function listReasoningEfforts(enabled) {
    const source = enabled && enabled.length > 0 ? enabled : DEFAULT_EFFORT_IDS;
    const ids = [];
    for (const raw of source) {
        const mapped = normalizeReasoningEffort(raw);
        if (mapped && !ids.includes(mapped))
            ids.push(mapped);
    }
    if (ids.length === 0)
        ids.push(...DEFAULT_EFFORT_IDS);
    return ids.map((id) => ({
        id: id,
        name: EFFORT_INFO[id]?.name ?? id.charAt(0).toUpperCase() + id.slice(1),
        description: EFFORT_INFO[id]?.description ?? "",
    }));
}
function mergeUnique(live, fallback) {
    const seen = new Set();
    const out = [];
    for (const m of live) {
        if (seen.has(m.id))
            continue;
        seen.add(m.id);
        out.push(m);
    }
    for (const m of fallback) {
        if (seen.has(m.id))
            continue;
        seen.add(m.id);
        out.push(m);
    }
    return out;
}
