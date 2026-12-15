// Shared runtime resolution for the two adapters. Looks up CC Switch's
// currently active Codex provider (or a user-chosen override) and returns
// enough information to call OpenAI. Centralised so that `CodexAdapter` and
// `CcSwitchAdapter` agree on wire shape, retry posture, and API key sourcing.
import { parseCodexAuth, parseCodexModel, } from "../ccswitch/store.js";
import { USABLE_REASONING_EFFORTS, normalizeReasoningEffort, } from "../protocol/openai.js";
const DEFAULT_BASE = "https://api.openai.com/v1";
/**
 * The effort ladder this bridge exposes.
 *
 * These are the values verified to actually run. The Codex-flavoured `ultra` /
 * `persistent` names that some CC Switch provider TOMLs carry are translated by
 * `normalizeReasoningEffort`, because forwarding them verbatim fails.
 */
const REASONING_EFFORTS = USABLE_REASONING_EFFORTS;
/** `[desktop] enabled-reasoning-efforts` from the provider TOML, or the full set. */
function readEnabledEfforts(raw) {
    const desktop = raw?.desktop;
    const list = desktop?.["enabled-reasoning-efforts"];
    const out = [];
    if (Array.isArray(list)) {
        for (const v of list) {
            if (typeof v !== "string")
                continue;
            // The TOML advertises Codex CLI names; keep only what the wire accepts so
            // the picker cannot offer a value that is guaranteed to 400.
            const mapped = normalizeReasoningEffort(v);
            if (mapped && !out.includes(mapped))
                out.push(mapped);
        }
    }
    if (out.length > 0)
        return out;
    return [...REASONING_EFFORTS];
}
export function normalizeReasoning(effort) {
    return normalizeReasoningEffort(effort) ?? "medium";
}
export function mapSandboxMode(input) {
    switch ((input ?? "workspace-write").toLowerCase()) {
        case "read-only":
        case "readonly":
            return "read-only";
        case "workspace-write":
        case "write":
        case "worktree":
            return "workspace-write";
        case "danger-full-access":
        case "danger":
        case "full":
            return "danger-full-access";
        default:
            return "workspace-write";
    }
}
export function mapApprovalMode(input) {
    switch ((input ?? "on-request").toLowerCase()) {
        case "never":
        case "off":
            return "never";
        case "on-request":
        case "ask":
            return "on-request";
        case "on-failure":
        case "auto":
            return "on-failure";
        case "untrusted":
        case "always":
            return "untrusted";
        default:
            return "on-request";
    }
}
export function inferApprovalMode(approvalPolicy) {
    if (!approvalPolicy)
        return "on-request";
    const p = approvalPolicy.toLowerCase();
    if (p.includes("never") || p === "off")
        return "never";
    if (p.includes("untrusted") || p.includes("always") || p.includes("all"))
        return "untrusted";
    if (p.includes("failure") || p.includes("auto"))
        return "on-failure";
    return "on-request";
}
export function inferWireApi(provided, tomlWire) {
    const p = (provided ?? "").toLowerCase();
    if (p === "responses" || p === "codex")
        return "responses";
    if (p === "chat" || p === "chatcompletions" || p === "completions")
        return "chat";
    const t = (tomlWire ?? "").toLowerCase();
    if (t === "responses" || t === "codex")
        return "responses";
    return "chat";
}
function fromEnv(opts) {
    const envKey = process.env.OPENAI_API_KEY ?? process.env.CODEX_API_KEY;
    const envBase = process.env.OPENAI_BASE_URL ?? process.env.CODEX_BASE_URL;
    const envModel = process.env.OPENAI_MODEL ?? process.env.CODEX_MODEL;
    const envReasoning = process.env.CODEX_REASONING_EFFORT ?? process.env.OPENAI_REASONING_EFFORT;
    if (!envKey)
        return null;
    return {
        providerId: "env",
        providerName: "OpenAI (env)",
        baseUrl: opts.baseUrlOverride ?? envBase ?? DEFAULT_BASE,
        apiKey: opts.apiKeyOverride ?? envKey,
        model: opts.modelOverride ?? envModel ?? "gpt-5",
        wireApi: inferWireApi(opts.wireApiOverride, "responses"),
        reasoningEffort: normalizeReasoning(opts.reasoningEffortOverride ?? envReasoning),
        sandboxMode: mapSandboxMode(process.env.CODEX_SANDBOX),
        approvalMode: mapApprovalMode(process.env.CODEX_APPROVAL),
        source: "env",
        enabledReasoningEfforts: [...REASONING_EFFORTS],
        raw: {},
    };
}
function fromRow(row, source, opts) {
    const parsed = parseCodexModel(row);
    // CC Switch keeps the credential in the `auth` object of the settings_config
    // JSON wrapper — there is usually NO `[model_providers.*.env]` table in the
    // TOML at all. Reading only the TOML used to yield an empty key, which made
    // every upstream call fail with 401 once the URL bug above was fixed.
    const auth = parseCodexAuth(row);
    const providers = parsed.raw.model_providers ?? {};
    const ai = (providers.ai ?? {});
    const env = ai.env ?? {};
    return {
        providerId: row.id,
        providerName: row.name,
        baseUrl: opts.baseUrlOverride ??
            ai.base_url ??
            process.env.OPENAI_BASE_URL ??
            DEFAULT_BASE,
        apiKey: opts.apiKeyOverride ??
            auth.apiKey ??
            env.OPENAI_API_KEY ??
            process.env.OPENAI_API_KEY ??
            process.env.CODEX_API_KEY ??
            "",
        model: opts.modelOverride ?? parsed.model,
        wireApi: inferWireApi(opts.wireApiOverride, ai.wire_api),
        reasoningEffort: normalizeReasoning(opts.reasoningEffortOverride ?? parsed.reasoningEffort),
        sandboxMode: mapSandboxMode(parsed.sandboxMode),
        approvalMode: inferApprovalMode(parsed.raw.approval_policy),
        source,
        enabledReasoningEfforts: readEnabledEfforts(parsed.raw),
        raw: parsed.raw,
    };
}
/**
 * Every model id any Codex provider in CC Switch is configured for. Used as the
 * honest local fallback for the model picker when `/v1/models` is unreachable —
 * far better than inventing a list of models the endpoint may not serve.
 */
export async function listConfiguredModels(store) {
    if (!store)
        return [];
    const rows = await store.listCodexProviders();
    const out = [];
    const seen = new Set();
    // Active provider first so its model leads the picker.
    for (const row of rows) {
        let model;
        try {
            model = parseCodexModel(row).model;
        }
        catch {
            continue;
        }
        if (!model || seen.has(model))
            continue;
        seen.add(model);
        out.push({ id: model, providerName: row.name, providerId: row.id });
    }
    return out;
}
export async function resolveFromEnvOrStore(store, opts = {}) {
    if (opts.providerIdOverride === "env" || !store) {
        const env = fromEnv(opts);
        if (env)
            return env;
        if (!store) {
            throw new Error("No CC Switch store available and no OPENAI_API_KEY in env");
        }
    }
    let row;
    if (opts.providerIdOverride) {
        row = await store.findCodexProvider(opts.providerIdOverride);
        if (!row)
            row = await store.getActiveCodexProvider();
    }
    else {
        row = await store.getActiveCodexProvider();
    }
    if (!row) {
        throw new Error(`No Codex provider found in CC Switch (override=${opts.providerIdOverride ?? ""})`);
    }
    const source = opts.providerIdOverride
        ? "ccswitch-id"
        : "ccswitch-active";
    return fromRow(row, source, opts);
}
