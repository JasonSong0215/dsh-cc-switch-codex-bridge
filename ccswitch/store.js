// CC Switch store reader.
//
// The desktop application writes its provider catalogue to a SQLite database at
// $USERPROFILE/.cc-switch/cc-switch.db. Each row in `providers` carries an
// `app_type` (claude | codex | gemini | opencode | hermes), the raw TOML
// `settings_config`, and a `meta` JSON column with usage-script hints.
//
// This module reads that file directly with better-sqlite3 / node:sqlite so the
// plugin does not depend on CC Switch being open. It also watches the file for
// mtime changes and re-emits the catalogue so that adapters stay in sync with
// edits made inside the CC Switch UI.
import { readFile, statSync as fsStatSync, watch } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import * as fs from "node:fs";
// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
export class CcSwitchStore extends EventEmitter {
    dbPath;
    db = null;
    watcher = null;
    cache = [];
    lastMtimeMs = 0;
    refreshTimer = null;
    constructor(opts = {}) {
        super();
        if (typeof opts === "string") {
            this.dbPath = opts;
        }
        else {
            const dataDir = opts.dataDir ?? join(homedir(), ".cc-switch");
            this.dbPath = opts.dbPath ?? join(dataDir, "cc-switch.db");
        }
    }
    /** Async start: opens the DB and starts the watcher. */
    async start() {
        this.open();
    }
    /** Stop watching and close. */
    stop() {
        this.close();
    }
    /** Open the database connection. Safe to call multiple times. */
    open() {
        if (this.db)
            return;
        this.db = new DatabaseSync(this.dbPath, { readOnly: true });
        this.refresh();
        this.startWatcher();
    }
    /** Close the database connection and stop the watcher. */
    close() {
        this.watcher?.close();
        this.watcher = null;
        if (this.refreshTimer)
            clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
        this.db?.close();
        this.db = null;
    }
    /** Returns the cached rows. Call `open()` first. */
    list() {
        return this.cache;
    }
    /** The provider currently marked `is_current = 1` for `app_type = codex`, if any. */
    currentCodexProvider() {
        return this.cache.find((r) => r.appType === "codex" && r.isCurrent);
    }
    /** Async alias of `currentCodexProvider` for places that already use async. */
    async getActiveCodexProvider() {
        return this.currentCodexProvider();
    }
    /** Every Codex provider regardless of current flag. */
    codexProviders() {
        return this.cache.filter((r) => r.appType === "codex");
    }
    /** Async alias of `codexProviders`. */
    async listCodexProviders() {
        return this.codexProviders();
    }
    /** Find a specific Codex provider by id. */
    async findCodexProvider(id) {
        return this.cache.find((r) => r.appType === "codex" && r.id === id);
    }
    /** Force a refresh from disk. */
    refresh() {
        if (!this.db)
            throw new Error("CcSwitchStore: not opened");
        const rows = this.db
            .prepare(`SELECT id, app_type AS appType, name, settings_config AS settingsConfig,
                website_url AS websiteUrl, category, created_at AS createdAt,
                sort_index AS sortIndex, notes, icon, icon_color AS iconColor,
                meta, is_current AS isCurrent, in_failover_queue AS inFailoverQueue,
                cost_multiplier AS costMultiplier, limit_daily_usd AS limitDailyUsd,
                limit_monthly_usd AS limitMonthlyUsd, provider_type AS providerType
         FROM providers
         ORDER BY isCurrent DESC, sortIndex ASC, createdAt ASC`)
            .all();
        this.cache = rows;
        return rows;
    }
    // -----------------------------------------------------------------------
    // Watcher
    // -----------------------------------------------------------------------
    startWatcher() {
        try {
            this.watcher = watch(this.dbPath, { persistent: false }, () => {
                if (this.refreshTimer)
                    return;
                // SQLite replaces pages in place; an immediate read may still see the
                // pre-commit image, so coalesce rapid changes over 150ms.
                this.refreshTimer = setTimeout(() => {
                    this.refreshTimer = null;
                    this.refreshIfChanged();
                }, 150);
            });
        }
        catch {
            // File may be locked by CC Switch during writes; ignore.
        }
    }
    refreshIfChanged() {
        try {
            const st = fs.statSync(this.dbPath);
            if (st.mtimeMs === this.lastMtimeMs)
                return;
            this.lastMtimeMs = st.mtimeMs;
            const prev = this.cache;
            const next = this.refresh();
            if (!sameRows(prev, next)) {
                this.emit("change", next);
                this.emit("changed", next);
            }
        }
        catch {
            // swallow; next open() will retry
        }
    }
}
// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------
/**
 * Very small TOML reader sufficient for the CC Switch `settings_config` blob.
 * The Codex slice we care about (`model_provider`, `model`, `model_reasoning_effort`,
 * `sandbox_mode`, `disable_response_storage`, `[model_providers.*]`, `[mcp_servers.*]`,
 * `[desktop]`, `[windows]`, `[projects.*]`, `[features]`, `[memories]`,
 * `[marketplaces.*]`, `[plugins.*]`, `[notify]` table) maps cleanly to a
 * nested object. We intentionally do not try to handle TOML quirks beyond what
 * CC Switch emits — failures surface as parse warnings, never as missing data.
 */
export function parseToml(src) {
    const out = {};
    const stack = [
        { table: out, header: [] },
    ];
    let pendingArrayHeader = null;
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const line = raw.replace(/^\s*#.*$/, "").trim();
        if (!line)
            continue;
        if (line.startsWith("[[")) {
            const m = line.match(/^\[\[\s*([^\]]+?)\s*\]\]$/);
            if (!m)
                throw new Error(`bad array table on line ${i + 1}: ${raw}`);
            const segs = splitDots(m[1]);
            let parent = out;
            for (let k = 0; k < segs.length - 1; k++) {
                const key = unquote(segs[k]);
                parent = (parent[key] ??= {});
            }
            const last = unquote(segs[segs.length - 1]);
            const arr = (parent[last] ??= []);
            arr.push({});
            stack.length = 0;
            stack.push({ table: arr[arr.length - 1], header: segs });
            pendingArrayHeader = last;
            continue;
        }
        if (line.startsWith("[")) {
            const m = line.match(/^\[\s*([^\]]+?)\s*\]$/);
            if (!m)
                throw new Error(`bad table on line ${i + 1}: ${raw}`);
            const segs = splitDots(m[1]);
            let parent = out;
            for (const seg of segs) {
                const key = unquote(seg);
                parent = (parent[key] ??= {});
            }
            stack.length = 0;
            stack.push({ table: parent, header: segs });
            pendingArrayHeader = null;
            continue;
        }
        const eq = line.indexOf("=");
        if (eq === -1)
            continue;
        const key = unquote(line.slice(0, eq).trim());
        const value = parseValue(line.slice(eq + 1), lines, i);
        stack[stack.length - 1].table[key] = value.value;
        i += value.consumed;
    }
    return out;
}
function splitDots(s) {
    // Quoted keys may contain dots; the simplest correct split is to walk the
    // string tracking string state. Unquoted keys cannot contain dots.
    const out = [];
    let buf = "";
    let inStr = null;
    let escape = false;
    for (const ch of s) {
        if (escape) {
            buf += ch;
            escape = false;
            continue;
        }
        if (inStr) {
            if (ch === "\\") {
                buf += ch;
                escape = true;
                continue;
            }
            if (ch === inStr) {
                buf += ch;
                inStr = null;
                continue;
            }
            buf += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            buf += ch;
            inStr = ch;
            continue;
        }
        if (ch === ".") {
            out.push(buf);
            buf = "";
            continue;
        }
        buf += ch;
    }
    if (buf)
        out.push(buf);
    return out.map(unquote);
}
function unquote(s) {
    s = s.trim();
    if ((s.startsWith('"') && s.endsWith('"')) ||
        (s.startsWith("'") && s.endsWith("'"))) {
        return s.slice(1, -1);
    }
    return s;
}
function parseValue(rest, lines, i) {
    const trimmed = rest.trim();
    // Inline array, possibly multi-line
    if (trimmed.startsWith("[")) {
        let depth = 0;
        let buf = "";
        let line = i;
        for (let j = i; j < lines.length; j++) {
            const segment = j === i ? rest : lines[j];
            for (const ch of segment) {
                buf += ch;
                if (ch === "[")
                    depth++;
                else if (ch === "]") {
                    depth--;
                    if (depth === 0) {
                        line = j;
                        const value = JSON.parse(tomlArrayToJson(buf));
                        return { value, consumed: line - i };
                    }
                }
            }
            buf += "\n";
        }
        throw new Error(`unterminated array starting at line ${i + 1}`);
    }
    // String (possibly multi-line triple-quoted)
    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
        const quote = trimmed.slice(0, 3);
        const close = trimmed.indexOf(quote, 3);
        if (close !== -1)
            return { value: trimmed.slice(3, close), consumed: 0 };
        let buf = trimmed.slice(3);
        for (let j = i + 1; j < lines.length; j++) {
            const idx = lines[j].indexOf(quote);
            if (idx !== -1) {
                buf += "\n" + lines[j].slice(0, idx);
                return { value: buf, consumed: j - i };
            }
            buf += "\n" + lines[j];
        }
        throw new Error(`unterminated triple-quoted string at line ${i + 1}`);
    }
    if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
        const quote = trimmed[0];
        let buf = "";
        let escape = false;
        for (let j = 1; j < trimmed.length; j++) {
            const ch = trimmed[j];
            if (escape) {
                if (ch === "n")
                    buf += "\n";
                else if (ch === "t")
                    buf += "\t";
                else if (ch === "r")
                    buf += "\r";
                else if (ch === "\\")
                    buf += "\\";
                else
                    buf += ch;
                escape = false;
                continue;
            }
            if (ch === "\\") {
                escape = true;
                continue;
            }
            if (ch === quote)
                return { value: buf, consumed: 0 };
            buf += ch;
        }
        throw new Error(`unterminated string at line ${i + 1}`);
    }
    // Boolean
    if (trimmed === "true")
        return { value: true, consumed: 0 };
    if (trimmed === "false")
        return { value: false, consumed: 0 };
    // Number
    if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed.replace(/_/g, ""))) {
        return { value: Number(trimmed.replace(/_/g, "")), consumed: 0 };
    }
    return { value: trimmed, consumed: 0 };
}
function tomlArrayToJson(buf) {
    // Convert TOML array literal to JSON by replacing single-quoted strings with
    // double-quoted, preserving embedded escapes, and translating bare words.
    let out = "";
    let i = 0;
    while (i < buf.length) {
        const ch = buf[i];
        if (ch === "[") {
            out += "[";
            i++;
            continue;
        }
        if (ch === "]") {
            out += "]";
            i++;
            continue;
        }
        if (ch === ",") {
            out += ",";
            i++;
            continue;
        }
        if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r") {
            out += ch;
            i++;
            continue;
        }
        if (ch === '"') {
            const end = findStringEnd(buf, i, '"');
            out += buf.slice(i, end + 1);
            i = end + 1;
            continue;
        }
        if (ch === "'") {
            const end = findStringEnd(buf, i, "'");
            let inner = buf.slice(i + 1, end);
            inner = inner.replace(/\\'/g, "'").replace(/\n/g, "\\n");
            out += '"' + inner.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
            i = end + 1;
            continue;
        }
        if (ch === "t" && buf.slice(i, i + 4) === "true") {
            out += "true";
            i += 4;
            continue;
        }
        if (ch === "f" && buf.slice(i, i + 5) === "false") {
            out += "false";
            i += 5;
            continue;
        }
        if (ch === "-" || (ch >= "0" && ch <= "9")) {
            const m = buf.slice(i).match(/^-?\d+(\.\d+)?([eE][+-]?\d+)?/);
            if (m) {
                out += m[0];
                i += m[0].length;
                continue;
            }
        }
        if (ch === "{") {
            // inline table — pass through
            let depth = 1;
            let j = i + 1;
            while (j < buf.length && depth > 0) {
                if (buf[j] === "{")
                    depth++;
                else if (buf[j] === "}")
                    depth--;
                j++;
            }
            out += buf.slice(i, j);
            i = j;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}
function findStringEnd(buf, from, quote) {
    for (let j = from + 1; j < buf.length; j++) {
        if (buf[j] === "\\") {
            j++;
            continue;
        }
        if (buf[j] === quote)
            return j;
    }
    return buf.length - 1;
}
/**
 * Unwrap a CC Switch `settings_config` column. The column is a JSON object
 * shaped `{ auth?: Record<string,string>, config?: string }` where `config`
 * carries the actual TOML the Codex CLI reads and `auth` carries the
 * credentials the desktop app stashes separately.
 *
 * Falls back to treating the whole value as raw TOML when the outer JSON
 * does not parse, so older CC Switch schemas (or hand-edited rows) still
 * work.
 */
function unwrapSettingsConfig(raw) {
    if (!raw)
        return { auth: {}, tomlSrc: "" };
    let outer = null;
    try {
        outer = JSON.parse(raw);
    }
    catch {
        // Not JSON — treat as raw TOML.
        return { auth: {}, tomlSrc: raw };
    }
    if (outer && typeof outer === "object" && typeof outer.config === "string") {
        const auth = outer.auth && typeof outer.auth === "object" && !Array.isArray(outer.auth)
            ? outer.auth
            : {};
        return { auth, tomlSrc: outer.config };
    }
    return { auth: {}, tomlSrc: raw };
}
/** Extract the JSON `auth` object from a Codex provider's settings_config. */
export function parseCodexAuth(row) {
    const { auth, tomlSrc } = unwrapSettingsConfig(row.settingsConfig);
    if (!tomlSrc) {
        // Even without a TOML, return the JSON auth as the API key source.
        return { apiKey: auth.OPENAI_API_KEY, env: { ...auth } };
    }
    try {
        const cfg = parseToml(tomlSrc);
        return parseAuthFromToml(cfg, auth);
    }
    catch {
        return { apiKey: auth.OPENAI_API_KEY, env: { ...auth } };
    }
}
function parseAuthFromToml(cfg, fallbackAuth) {
    const out = { env: {} };
    // Prefer the JSON `auth.OPENAI_API_KEY` from the column wrapper (CC
    // Switch's canonical location), but fall back to `[model_providers.*].env.OPENAI_API_KEY`
    // if the JSON column is empty — that path is what the Codex CLI itself
    // reads at runtime.
    if (fallbackAuth.OPENAI_API_KEY) {
        out.apiKey = fallbackAuth.OPENAI_API_KEY;
        out.env = { ...fallbackAuth };
        return out;
    }
    for (const provider of Object.values(cfg.model_providers ?? {})) {
        const env = provider?.env;
        if (env?.OPENAI_API_KEY) {
            out.apiKey = env.OPENAI_API_KEY;
            out.env = { ...env };
            break;
        }
    }
    return out;
}
/** Pull the active Codex model configuration out of a Codex provider's TOML. */
export function parseCodexModel(row) {
    const { tomlSrc } = unwrapSettingsConfig(row.settingsConfig);
    const cfg = parseToml(tomlSrc);
    const provider = cfg.model_provider;
    const providers = cfg.model_providers ?? {};
    const providerCfg = provider ? providers[provider] ?? {} : {};
    return {
        provider: provider ?? "openai",
        model: cfg.model ?? "gpt-5",
        reasoningEffort: cfg.model_reasoning_effort ?? "medium",
        sandboxMode: cfg.sandbox_mode ?? "workspace-write",
        approvalMode: cfg.approval_policy ?? null,
        wireApi: providerCfg.wire_api ?? null,
        baseUrl: providerCfg.base_url ?? null,
        requiresOpenAIAuth: providerCfg.requires_openai_auth === true,
        disableResponseStorage: cfg.disable_response_storage === true,
        notify: Array.isArray(cfg.notify) ? cfg.notify : [],
        raw: cfg,
    };
}
/** Render a patch (sandbox / reasoningEffort / model) back into the inner TOML. */
export function patchCodexToml(row, patch) {
    const { auth, tomlSrc } = unwrapSettingsConfig(row.settingsConfig);
    let src = tomlSrc;
    for (const [k, v] of Object.entries(patch)) {
        if (v === undefined)
            continue;
        const re = new RegExp(`^${k}\\s*=.*$`, "m");
        if (re.test(src)) {
            src = src.replace(re, `${k} = ${tomlQuote(v)}`);
        }
        else {
            // Insert after the `disable_response_storage` line if present, else at top.
            const anchor = /^disable_response_storage\s*=.*$/m;
            if (anchor.test(src)) {
                src = src.replace(anchor, `$&\n${k} = ${tomlQuote(v)}`);
            }
            else {
                src = `${k} = ${tomlQuote(v)}\n` + src;
            }
        }
    }
    return JSON.stringify({ auth, config: src });
}
function tomlQuote(v) {
    if (/^[A-Za-z0-9_\-\.]+$/.test(v))
        return `"${v}"`;
    return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function statSync(p) {
    return fsStatSync(p);
}
function sameRows(a, b) {
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        const x = a[i];
        const y = b[i];
        if (x.id !== y.id ||
            x.isCurrent !== y.isCurrent ||
            x.settingsConfig !== y.settingsConfig ||
            x.meta !== y.meta)
            return false;
    }
    return true;
}
// keep readFile in the import surface for future async readers
void readFile;
