// Host entry for @dsh-cc-switch/codex-bridge.
//
// Registers the CC Switch reader, both LLM adapters, the settings
// namespaces, model discovery, the authorization flow, and an RPC
// surface for the Web client panel — with the DSH host process.
//
// DSH host plugins must export `name` (the plugin id matched by the
// cordis patch row) and `apply(ctx, config)`. The apply body uses
// `ctx.inject([...], cb)` to wait for each service the plugin needs;
// the callback receives a scoped context where those services are
// reachable. Registration handles returned by services are disposed
// automatically when the plugin fiber is disposed.
//
// Wired up through `cordis.patch.yml`:
//   insert:
//     - id: cc-switch-codex-host
//       name: '@dsh-cc-switch/codex-bridge'
//       config:
//         providers: [codex, ccswitch]
//         ccSwitchPath: ~/.cc-switch
import { CcSwitchStore, parseCodexModel } from "./ccswitch/store.js";
import { CodexAdapter } from "./llm/codex-adapter.js";
import { CcSwitchAdapter } from "./llm/ccswitch-adapter.js";
import { discoverModels } from "./discovery/models.js";
import { AUTHZ_FLOW_KEY, BridgeSettings, CodexSettings, CODEX_NAMESPACE, DEFAULTS, SETTINGS_NAMESPACE, runAuthorizationFlow, validate, } from "./settings/namespace.js";
// dsh-cc-switch-0.1.6:index:defaults-import
export const name = "cc-switch-codex-host";
export function apply(ctx, config = {}) {
    const ccSwitchPath = config.ccSwitchPath ?? defaultCcSwitchPath();
    const providers = config.providers ?? ["codex", "ccswitch"];
    const settingsNamespace = config.settingsNamespace ?? SETTINGS_NAMESPACE;
    const store = new CcSwitchStore({ dataDir: ccSwitchPath });
    // Two-stage apply: first we eagerly start the store so RPC calls work
    // even before all services come online, then we wait for each service
    // we need and register against it. `ctx.inject` is the graceful-
    // degradation boundary: if a service never appears, the inner block
    // is skipped and the rest of the plugin still works.
    // The eager-start path runs OUTSIDE any inject callback (we want
    // it before services are ready), so we cannot reach `ctx.logger` here
    // — cordis makes logger an injectable service and `ctx.logger?.info`
    // throws "cannot get property without inject" when called from
    // apply's top level. Use plain console for the eager stage; the
    // info line on the main fiber (after inject) is the user-visible one.
    store
        .start()
        .then(() => console.log(`[cc-switch-codex] CC Switch store ready at ${ccSwitchPath}`))
        .catch((e) => console.warn(`[cc-switch-codex] store start failed at ${ccSwitchPath}: ${e.message}`));
    ctx.on("dispose", () => store.stop());
    // Settings namespaces: the canonical pattern from
    // @deepseek-ai/dsh-settings. We register a schemastery-shaped
    // schema; the provider exposes a scope with get/watch/update/replace.
    // The "graceful degradation" wrapper means a host with no settings
    // service silently keeps the working defaults.
    let readBridge;
    let mutateBridge;
    ctx.inject(["settings"], (scopedCtx) => {
        const settings = scopedCtx.settings;
        // bridge namespace
        const bridgeScope = settings.register(settingsNamespace, BridgeSettings, { base: {} });
        readBridge = async (key) => {
            try {
                const current = bridgeScope.get();
                return current?.[key] ?? (key === undefined ? current : undefined);
            }
            catch {
                return undefined;
            }
        };
        mutateBridge = async (next) => {
            try {
                await bridgeScope.update(validate(next));
            }
            catch (e) {
                ctx.logger?.warn?.(`[cc-switch-codex] bridge settings update failed: ${e.message}`);
            }
        };
        // codex-bridge namespace (narrower override of the bridge surface
        // for callers that only want the Codex-direct knobs)
        settings.register(CODEX_NAMESPACE, CodexSettings, { base: {} });
        // Auto-validate on every commit
        bridgeScope.watch((next) => {
            const cleaned = validate(next);
            if (JSON.stringify(cleaned) !== JSON.stringify(next)) {
                ctx.logger?.info?.("[cc-switch-codex] normalised bridge settings section");
            }
        });
    });
    // LLM adapters: register against `ctx.llm` once the service is up.
    // The adapter instance is stateless aside from its injected settings
    // read closure, so it survives a deferred registration.
    ctx.inject(["llm"], (scopedCtx) => {
        const llm = scopedCtx.llm;
        const settingsNs = { read: readBridge ?? defaultRead };
        const codexAdapter = new CodexAdapter({ store, settingsNs });
        const ccswitchAdapter = new CcSwitchAdapter({ store, settingsNs });
        const registrations = [];
        if (providers.includes("codex")) {
            const handle = llm.registerAdapter(["codex"], codexAdapter);
            registrations.push(handle);
        }
        if (providers.includes("ccswitch")) {
            const handle = llm.registerAdapter(["ccswitch"], ccswitchAdapter);
            registrations.push(handle);
        }
        // Model discovery: read live providers from CC Switch and return the
        // discovered model list to the host on demand.
        const discoveryDispose = llm.registerModelDiscovery(settingsNamespace, async () => {
            try {
                const result = await discoverModels({ store, settingsNs });
                return result.models;
            }
            catch (e) {
                ctx.logger?.warn?.(`[cc-switch-codex] discovery failed: ${e.message}`);
                return [];
            }
        });
        registrations.push(discoveryDispose);
    });
    // Authorization flow: lets the user pick the API key source.
    ctx.inject(["authorization"], (scopedCtx) => {
        const authz = scopedCtx.authorization;
        const dispose = authz.registerFlow({
            key: AUTHZ_FLOW_KEY,
            label: "CC Switch · OpenAI API key",
            methods: [
                {
                    id: "stored",
                    label: "Use the API key stored by the active CC Switch provider",
                },
                {
                    id: "env",
                    label: "Use OPENAI_API_KEY / CODEX_API_KEY from environment",
                },
                {
                    id: "interactive",
                    label: "Prompt me to enter a key (uses the panel override)",
                },
            ],
            run: async (request) => {
                return runAuthorizationFlow(store, {
                    method: request?.method ?? "stored",
                    metadata: request?.metadata,
                });
            },
        });
        // registerFlow returns its own disposer via the cordis effect;
        // we don't need to track it here since the fiber's dispose
        // sweeps it up automatically.
        void dispose;
    });
    // RPC surface for the Web client panel. The host's RPC dispatcher is
    // exposed as `ctx.rpc` (cordis registry); we register handlers keyed
    // by `plugin.cc-switch-codex.*` and forward the calls into the same
    // services the host uses. The schema is intentionally narrow — the
    // client only ever needs a snapshot of the live state and a few
    // mutators.
    registerRpc(ctx, "state.snapshot", async () => buildStateSnapshot(store, settingsNamespace, readBridge ?? defaultRead, ccSwitchPath));
    registerRpc(ctx, "actions.refresh", async () => {
        await store.refresh();
        return buildStateSnapshot(store, settingsNamespace, readBridge ?? defaultRead, ccSwitchPath);
    });
    registerRpc(ctx, "actions.setActiveProvider", async (args) => {
        const providerId = typeof args?.providerId === "string" ? args.providerId : "";
        const current = await safeRead(readBridge ?? defaultRead, settingsNamespace);
        const next = { ...current, activeProviderId: providerId };
        await (mutateBridge ?? defaultMutate)(next);
        return { ok: true };
    });
    registerRpc(ctx, "actions.updateSettings", async (args) => {
        const current = await safeRead(readBridge ?? defaultRead, settingsNamespace);
        const patch = {};
        for (const key of [
            "sandboxMode",
            "approvalMode",
            "reasoningEffort",
            "wireApi",
            "baseUrlOverride",
            "apiKeyOverride",
            "modelOverride",
            "fallbackModels",
            "codexOnlyRetries",
            "canonicalResponses",
            // dsh-cc-switch-0.1.6:index:rpc-whitelist
        ]) {
            if (key in (args ?? {}))
                patch[key] = args[key];
        }
        const next = validate({ ...current, ...patch });
        await (mutateBridge ?? defaultMutate)(next);
        return { ok: true };
    });
    // Re-emit on changes so the Web client refreshes.
    const emit = () => ctx.emit?.("plugin.cc-switch-codex.changed", {});
    store.on("changed", emit);
    // apply() top level: `ctx.logger` requires inject, which we don't
    // have here. Use console so the line reaches the host log even when
    // the inject never resolves.
    console.log(`[cc-switch-codex] online: providers=${providers.join(",")} ccSwitch=${ccSwitchPath} bridge-ns=${settingsNamespace}`);
}
function registerRpc(ctx, action, handler) {
    try {
        ctx.rpc?.register?.(`plugin.cc-switch-codex.${action}`, handler);
    }
    catch (e) {
        // Same constraint as above: logger is inject-only. console is fine
        // because RPC errors are rare and the line is still useful.
        console.warn(`[cc-switch-codex] failed to register rpc ${action}: ${e.message}`);
    }
}
async function buildStateSnapshot(store, settingsNamespace, settingsRead, ccSwitchPath) {
    const settings = await safeRead(settingsRead, settingsNamespace);
    const all = await store.listCodexProviders();
    const active = await store.getActiveCodexProvider();
    const providers = all.map((p) => {
        const c = parseCodexModel(p);
        const mp = (c.raw.model_providers ?? {});
        const ai = (mp.ai ?? {});
        return {
            id: p.id,
            name: p.name,
            baseUrl: ai.base_url ?? "",
            model: c.model,
            wireApi: ai.wire_api ?? "responses",
            reasoningEffort: c.reasoningEffort,
            sandboxMode: c.sandboxMode,
            approvalMode: c.raw.approval_policy ?? "on-request",
            isCurrent: active?.id === p.id,
        };
    });
    const discovery = await discoverModels({ store, settingsNs: { read: settingsRead } });
    return {
        bridge: {
            activeProviderId: settings.activeProviderId ?? "",
            sandboxMode: settings.sandboxMode ?? "workspace-write",
            approvalMode: settings.approvalMode ?? "on-request",
            reasoningEffort: settings.reasoningEffort ?? "medium",
            wireApi: settings.wireApi ?? "auto",
            baseUrlOverride: settings.baseUrlOverride ?? "",
            apiKeyOverrideSet: Boolean(settings.apiKeyOverride),
            modelOverride: settings.modelOverride ?? "",
            // dsh-cc-switch-0.1.6:index:state-snapshot
            fallbackModels: settings.fallbackModels ?? DEFAULTS.fallbackModels,
            codexOnlyRetries: settings.codexOnlyRetries ?? DEFAULTS.codexOnlyRetries,
            canonicalResponses: settings.canonicalResponses ?? DEFAULTS.canonicalResponses,
        },
        providers,
        discovery,
        ccSwitchPath,
    };
}
async function safeRead(read, ns) {
    try {
        const doc = (await read(ns));
        return (doc?.bridge ?? doc ?? {});
    }
    catch {
        return {};
    }
}
async function defaultRead(_key) {
    return undefined;
}
async function defaultMutate(_next) {
    /* no-op: settings service was never injected */
}
function defaultCcSwitchPath() {
    if (process.platform === "win32") {
        return process.env.CC_SWITCH_HOME ?? `${process.env.USERPROFILE ?? ""}\\.cc-switch`;
    }
    if (process.platform === "darwin") {
        return process.env.CC_SWITCH_HOME ?? `${process.env.HOME ?? ""}/.cc-switch`;
    }
    return process.env.CC_SWITCH_HOME ?? `${process.env.HOME ?? ""}/.cc-switch`;
}
export { CcSwitchStore } from "./ccswitch/store.js";
export { CodexAdapter } from "./llm/codex-adapter.js";
export { CcSwitchAdapter } from "./llm/ccswitch-adapter.js";
export { discoverModels, listReasoningEfforts } from "./discovery/models.js";
export { SETTINGS_NAMESPACE, CODEX_NAMESPACE, AUTHZ_FLOW_KEY, DEFAULTS, validate, } from "./settings/namespace.js";
