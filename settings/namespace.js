// Settings namespace + authorization flow wiring for the bundle.
//
// We register two adjacent namespaces:
//   - `cc-switch-codex` : the editable UI panel (activeProviderId,
//     sandboxMode, approvalMode, reasoningEffort, wireApi, baseUrlOverride,
//     apiKeyOverride, modelOverride).
//   - `codex-bridge` : minimal Codex-direct settings used by CodexAdapter
//     (just baseUrlOverride, apiKeyOverride, wireApi, reasoningEffort).
//
// The `authorization` flow is keyed `codex.openai-api-key`; it returns the
// API key from the active CC Switch provider (or the user override) so any
// other plugin that uses the standard flow can transparently pick up the
// CC Switch–managed key.
//
// NAMESPACE RULE: dsh-settings enforces
//   /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
// so a namespace with `.` or `_` throws at register time. Both names below
// match the pattern. The historical names `ccswitch.codex-bridge` and
// `codex` were correct for the old home-grown config flow; the new flow
// only takes the dash-only form.
import z from "@deepseek-ai/schemastery";
import { parseCodexModel } from "../ccswitch/store.js";
import { USABLE_REASONING_EFFORTS } from "../protocol/openai.js";
export const SETTINGS_NAMESPACE = "cc-switch-codex";
export const CODEX_NAMESPACE = "codex-bridge";
export const AUTHZ_FLOW_KEY = "codex.openai-api-key";
export const DEFAULTS = {
    activeProviderId: "",
    sandboxMode: "workspace-write",
    approvalMode: "on-request",
    reasoningEffort: "medium",
    wireApi: "auto",
    baseUrlOverride: "",
    apiKeyOverride: "",
    modelOverride: "",
    // Comma separated list of models to try when the upstream refuses the
    // requested one with "This account only allows Codex official clients".
    fallbackModels: "deepseek-v4.1-flash,deepseek-v4-pro,qwen3.8-max",
    // How many times the same model is retried before the fallback list is
    // walked. The refusal comes from a rotating pool of upstream seats, so a
    // retry can succeed on the same model.
    codexOnlyRetries: 2,
    // Send the canonical Responses content parts instead of the bare-string
    // shorthand. Off by default: the refusal is not payload-driven.
    canonicalResponses: false,
    // dsh-cc-switch-0.1.6:settings:defaults
};
/** Schemastery union of literal string consts — used for our enum-like fields. */
function stringEnum(values) {
    return z.union(values.map((v) => z.const(v)));
}
/** Schemastery schema for the bridge namespace. Consumed by `settings.register`. */
export const BridgeSettings = z.object({
    activeProviderId: z.string().default(""),
    sandboxMode: stringEnum(["read-only", "workspace-write", "danger-full-access"]).default("workspace-write"),
    approvalMode: stringEnum(["never", "on-request", "on-failure", "untrusted"]).default("on-request"),
    reasoningEffort: stringEnum(USABLE_REASONING_EFFORTS).default("medium"),
    wireApi: stringEnum(["auto", "responses", "chat"]).default("auto"),
    baseUrlOverride: z.string().default(""),
    apiKeyOverride: z.string().default(""),
    modelOverride: z.string().default(""),
    // dsh-cc-switch-0.1.6:settings:bridge-schema
    fallbackModels: z.string().default(DEFAULTS.fallbackModels),
    codexOnlyRetries: z.number().default(DEFAULTS.codexOnlyRetries),
    canonicalResponses: z.boolean().default(DEFAULTS.canonicalResponses),
});
/** Schemastery schema for the codex-bridge namespace (narrower override). */
export const CodexSettings = z.object({
    baseUrlOverride: z.string().default(""),
    apiKeyOverride: z.string().default(""),
    wireApi: stringEnum(["auto", "responses", "chat"]).default("auto"),
    reasoningEffort: stringEnum(USABLE_REASONING_EFFORTS).default("medium"),
    // dsh-cc-switch-0.1.6:settings:codex-schema
    fallbackModels: z.string().default(DEFAULTS.fallbackModels),
    codexOnlyRetries: z.number().default(DEFAULTS.codexOnlyRetries),
    canonicalResponses: z.boolean().default(DEFAULTS.canonicalResponses),
});
/**
 * Soft validation used by the legacy RPC flow and the in-process settings
 * watcher. Schemastery itself enforces the same rules at write time; this
 * version is for the few paths that bypass it (e.g. JSON patch mutations
 * that the Web panel still issues).
 */
export function validate(patch) {
    const merged = { ...DEFAULTS, ...patch };
    if (merged.reasoningEffort) {
        // Only values verified to run. `none`/`minimal` are rejected per-model and
        // `max` is denied by the account's group mapping policy, so they must never
        // be selectable.
        const valid = USABLE_REASONING_EFFORTS;
        if (!valid.includes(merged.reasoningEffort)) {
            merged.reasoningEffort = "medium";
        }
    }
    if (merged.sandboxMode) {
        const valid = ["read-only", "workspace-write", "danger-full-access"];
        if (!valid.includes(merged.sandboxMode)) {
            merged.sandboxMode = "workspace-write";
        }
    }
    if (merged.approvalMode) {
        const valid = ["never", "on-request", "on-failure", "untrusted"];
        if (!valid.includes(merged.approvalMode)) {
            merged.approvalMode = "on-request";
        }
    }
    if (merged.wireApi && !["responses", "chat", "auto"].includes(merged.wireApi)) {
        merged.wireApi = "auto";
    }
    // dsh-cc-switch-0.1.6:settings:validate
    if (typeof merged.fallbackModels !== "string")
        merged.fallbackModels = DEFAULTS.fallbackModels;
    const retries = Number(merged.codexOnlyRetries);
    merged.codexOnlyRetries = Number.isFinite(retries)
        ? Math.max(0, Math.min(5, Math.trunc(retries)))
        : DEFAULTS.codexOnlyRetries;
    if (typeof merged.canonicalResponses !== "boolean")
        merged.canonicalResponses = DEFAULTS.canonicalResponses;
    return merged;
}
export async function runAuthorizationFlow(store, args) {
    if (args.method === "env") {
        const key = process.env.OPENAI_API_KEY ?? process.env.CODEX_API_KEY;
        if (!key)
            throw new Error("No OPENAI_API_KEY in env");
        return { apiKey: key, source: "env" };
    }
    if (args.method === "stored") {
        const provider = await store.getActiveCodexProvider();
        const parsed = provider ? parseCodexModel(provider) : null;
        const mp = (parsed?.raw?.model_providers ?? {});
        const ai = (mp.ai ?? {});
        const env = (ai.env ?? {});
        const envKey = env.OPENAI_API_KEY;
        const key = typeof envKey === "string" && envKey.length > 0 ? envKey : process.env.OPENAI_API_KEY ?? "";
        if (key.length > 0) {
            return { apiKey: key, source: provider ? `ccswitch:${provider.id}` : "env" };
        }
        throw new Error("No stored API key for active CC Switch provider");
    }
    // interactive — return a hint placeholder; the Web UI panel supplies the real
    // value via settings.apiKeyOverride
    throw new Error("Interactive authorization must be completed through the CC Switch panel UI");
}
