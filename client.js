window.__ModuleLoader__.load({
    id: "@dsh-cc-switch/codex-bridge",
    factory: (require) => {
        var module = { exports: {} };
        var exports = module.exports;
        var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => () => (mod || (cb((mod = { exports: {} }).exports, mod), cb = null), mod.exports);
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target, mod));
let __mod_react_jsx_runtime = require("react/jsx-runtime"); __mod_react_jsx_runtime = __toESM(__mod_react_jsx_runtime, 1); const { jsx: _jsx, jsxs: _jsxs } = __mod_react_jsx_runtime;
// Web client entry. Registers a settings panel that the user can open
// from the DSH sidebar Settings tab. The panel talks to the host process
// through `host.call('plugin.<key>.action', payload)` JSON-RPC; the host
// returns a `state.snapshot` object containing the active CC Switch
// provider, all configured providers, current effective settings, and
// the discovery result.
let React = require("react"); React = __toESM(React, 1);
let __mod_react = require("react"); __mod_react = __toESM(__mod_react, 1); const { useEffect: useEffect, useState: useState, useCallback: useCallback, useMemo: useMemo } = __mod_react;
const RPC_NAMESPACE = "cc-switch-codex";
module.exports.default = function Client(_props) {
    // Register the panel with the DSH sidebar; the actual insertion is
    // delegated to the host so we keep React lifecycle simple.
    useEffect(() => {
        globalThis.host?.call?.("plugin.register-panel", {
            namespace: RPC_NAMESPACE,
            id: "settings",
            title: "CC Switch · Codex",
            icon: "plug",
            order: 50,
        }).catch(() => undefined);
    }, []);
    return _jsx(BridgePanel, {});
}
function BridgePanel() {
    const ctx = useHostContext();
    const [snapshot, setSnapshot] = useState(null);
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const refresh = useCallback(async () => {
        setError(null);
        try {
            const next = await ctx.host.call("plugin.cc-switch-codex.state.snapshot", {});
            setSnapshot(next);
        }
        catch (e) {
            setError(e?.message ?? String(e));
        }
    }, [ctx.host]);
    useEffect(() => {
        void refresh();
        const off = ctx.bus.on("plugin.cc-switch-codex.changed", refresh);
        return () => off();
    }, [refresh, ctx.bus]);
    const call = useCallback(async (action, payload = {}) => {
        setBusy(true);
        setError(null);
        try {
            const out = await ctx.host.call(`plugin.cc-switch-codex.${action}`, payload);
            await refresh();
            return out;
        }
        catch (e) {
            setError(e?.message ?? String(e));
            throw e;
        }
        finally {
            setBusy(false);
        }
    }, [ctx.host, refresh]);
    if (!snapshot) {
        return _jsx(PanelShell, { title: "CC Switch \u00B7 Codex", subtitle: "Loading\u2026", children: error && _jsx(ErrorBox, { children: error }) });
    }
    const bridge = snapshot.bridge;
    const providers = snapshot.providers;
    const discovery = snapshot.discovery;
    return (_jsxs(PanelShell, { title: "CC Switch \u00B7 Codex", subtitle: `Data dir: ${snapshot.ccSwitchPath}`, actions: _jsx("button", { className: "btn btn-secondary", disabled: busy, onClick: () => call("actions.refresh"), children: busy ? "Refreshing…" : "Refresh" }), children: [_jsxs(Section, { title: "Active provider", children: [_jsxs("p", { className: "muted", children: ["The provider currently used by DSH for the ", _jsx("code", { children: "ccswitch" }), " route. Pick one to switch the active route, or leave it on the highlighted row to follow CC Switch's own current-provider selection."] }), _jsxs("table", { className: "table", children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", {}), _jsx("th", { children: "Name" }), _jsx("th", { children: "Base URL" }), _jsx("th", { children: "Model" }), _jsx("th", { children: "Wire" }), _jsx("th", { children: "Reasoning" }), _jsx("th", { children: "Sandbox" }), _jsx("th", { children: "Approval" })] }) }), _jsxs("tbody", { children: [providers.map((p) => (_jsxs("tr", { className: p.isCurrent ? "row-current" : undefined, children: [_jsx("td", { children: _jsx("input", { type: "radio", name: "active-provider", checked: bridge.activeProviderId === p.id || (!bridge.activeProviderId && p.isCurrent), onChange: () => call("actions.setActiveProvider", { providerId: p.id }) }) }), _jsxs("td", { children: [p.name, p.isCurrent ? " (current in CC Switch)" : ""] }), _jsx("td", { children: _jsx("code", { children: p.baseUrl }) }), _jsx("td", { children: _jsx("code", { children: p.model }) }), _jsx("td", { children: p.wireApi }), _jsx("td", { children: p.reasoningEffort }), _jsx("td", { children: p.sandboxMode }), _jsx("td", { children: p.approvalMode })] }, p.id))), _jsxs("tr", { children: [_jsx("td", { children: _jsx("input", { type: "radio", name: "active-provider", checked: !bridge.activeProviderId, onChange: () => call("actions.setActiveProvider", { providerId: "" }) }) }), _jsx("td", { colSpan: 7, children: _jsx("em", { children: "Follow CC Switch's current provider" }) })] })] })] })] }), _jsxs(Section, { title: "Permission / reasoning controls", children: [_jsx(Field, { label: "Sandbox mode", children: _jsxs("select", { value: bridge.sandboxMode, onChange: (e) => call("actions.updateSettings", { sandboxMode: e.target.value }), children: [_jsx("option", { value: "read-only", children: "read-only" }), _jsx("option", { value: "workspace-write", children: "workspace-write" }), _jsx("option", { value: "danger-full-access", children: "danger-full-access" })] }) }), _jsx(Field, { label: "Approval policy", children: _jsxs("select", { value: bridge.approvalMode, onChange: (e) => call("actions.updateSettings", { approvalMode: e.target.value }), children: [_jsx("option", { value: "never", children: "never" }), _jsx("option", { value: "on-request", children: "on-request" }), _jsx("option", { value: "on-failure", children: "on-failure" }), _jsx("option", { value: "untrusted", children: "untrusted" })] }) }), _jsx(Field, { label: "Reasoning effort", children: _jsxs("select", { value: bridge.reasoningEffort, onChange: (e) => call("actions.updateSettings", { reasoningEffort: e.target.value }), children: [_jsx("option", { value: "low", children: "low" }), _jsx("option", { value: "medium", children: "medium" }), _jsx("option", { value: "high", children: "high" }), _jsx("option", { value: "xhigh", children: "xhigh" })] }) }), _jsx(Field, { label: "Wire protocol", children: _jsxs("select", { value: bridge.wireApi, onChange: (e) => call("actions.updateSettings", { wireApi: e.target.value }), children: [_jsx("option", { value: "auto", children: "auto (Responses \u2192 Chat fallback)" }), _jsx("option", { value: "responses", children: "responses" }), _jsx("option", { value: "chat", children: "chat (ChatCompletions)" })] }) })] }), _jsxs(Section, { title: "Overrides (advanced)", children: [_jsx(Field, { label: "Override base URL", children: _jsx("input", { type: "text", placeholder: "leave empty to use provider default", defaultValue: bridge.baseUrlOverride, onBlur: (e) => call("actions.updateSettings", { baseUrlOverride: e.target.value }) }) }), _jsx(Field, { label: "Override model", children: _jsx("input", { type: "text", placeholder: "leave empty to use provider model", defaultValue: bridge.modelOverride, onBlur: (e) => call("actions.updateSettings", { modelOverride: e.target.value }) }) }), _jsxs(Field, { label: "Override API key", children: [_jsx("input", { type: "password", placeholder: bridge.apiKeyOverrideSet ? "(set, hidden)" : "leave empty to use provider key", onBlur: (e) => call("actions.updateSettings", { apiKeyOverride: e.target.value }) }), _jsx("small", { className: "muted", children: "Stored in DSH settings; only a boolean is shown above." })] })] }), _jsxs(Section, { title: "Discovered models", children: [_jsxs("p", { className: "muted", children: ["Source: ", _jsx("strong", { children: discovery.source }), " (", discovery.models.length, " models)"] }), _jsx("ul", { className: "list", children: discovery.models.slice(0, 24).map((m) => (_jsxs("li", { children: [_jsx("code", { children: m.id }), " ", _jsx("span", { className: "muted", children: m.name })] }, m.id))) }), discovery.models.length > 24 && (_jsxs("p", { className: "muted", children: ["\u2026and ", discovery.models.length - 24, " more."] }))] }), error && _jsx(ErrorBox, { children: error })] }));
}
function PanelShell({ title, subtitle, actions, children, }) {
    const styles = useStyles();
    return (_jsxs("div", { style: styles.shell, children: [_jsxs("header", { style: styles.header, children: [_jsxs("div", { children: [_jsx("h2", { style: styles.title, children: title }), subtitle && _jsx("p", { style: styles.subtitle, children: subtitle })] }), actions && _jsx("div", { style: styles.actions, children: actions })] }), _jsx("div", { style: styles.body, children: children })] }));
}
function Section({ title, children }) {
    const styles = useStyles();
    return (_jsxs("section", { style: styles.section, children: [_jsx("h3", { style: styles.sectionTitle, children: title }), _jsx("div", { style: styles.sectionBody, children: children })] }));
}
function Field({ label, children }) {
    const styles = useStyles();
    return (_jsxs("label", { style: styles.field, children: [_jsx("span", { style: styles.fieldLabel, children: label }), _jsx("span", { style: styles.fieldControl, children: children })] }));
}
function ErrorBox({ children }) {
    const styles = useStyles();
    return _jsx("div", { style: styles.error, children: children });
}
function useStyles() {
    return useMemo(() => ({
        shell: { display: "flex", flexDirection: "column", gap: 16, padding: 16, color: "var(--dsh-fg)" },
        header: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 },
        title: { margin: 0, fontSize: 18, fontWeight: 600 },
        subtitle: { margin: "4px 0 0 0", color: "var(--dsh-fg-muted)", fontSize: 12 },
        actions: { display: "flex", gap: 8 },
        body: { display: "flex", flexDirection: "column", gap: 16 },
        section: { background: "var(--dsh-bg-elevated)", borderRadius: 8, padding: 16, display: "flex", flexDirection: "column", gap: 8 },
        sectionTitle: { margin: 0, fontSize: 14, fontWeight: 600 },
        sectionBody: { display: "flex", flexDirection: "column", gap: 8 },
        field: { display: "flex", alignItems: "center", gap: 12 },
        fieldLabel: { width: 180, fontSize: 13, color: "var(--dsh-fg-muted)" },
        fieldControl: { flex: 1, display: "flex", alignItems: "center", gap: 8 },
        error: { background: "var(--dsh-danger-bg, #2a1212)", color: "var(--dsh-danger-fg, #f88)", padding: 12, borderRadius: 6, fontFamily: "monospace", fontSize: 12 },
    }), []);
}
function useHostContext() {
    const g = globalThis;
    return useMemo(() => ({
        host: g.host ?? { call: async () => { throw new Error("host.call not available"); } },
        bus: g.hostBus ?? { on: () => () => undefined },
        React,
    }), []);
}

        return module.exports;
    }
});
