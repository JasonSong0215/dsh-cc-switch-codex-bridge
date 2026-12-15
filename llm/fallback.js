// dsh-cc-switch-0.1.6:llm:fallback-module
// Recovery helpers for the entitlement-refusal path.
//
// When an upstream refuses a model because the account may only be used by
// the official Codex client, the bridge can walk a list of alternative models
// served by the same provider instead of failing the whole turn.
//
// No request is ever rewritten to look like another client: the recovery only
// changes WHICH model the turn runs on.

/**
 * Parse the configured fallback model list.
 *
 * Accepts a comma, semicolon or whitespace separated string. The model that
 * is already in use is never repeated -- the list is a recovery path, not a
 * rotation.
 */
export function parseFallbackModels(spec, currentModel) {
    const out = [];
    const seen = new Set(currentModel ? [currentModel] : []);
    for (const raw of String(spec ?? "").split(/[\s,;]+/)) {
        const id = raw.trim();
        if (!id || seen.has(id))
            continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

/**
 * Clamp the retry budget for the entitlement refusal.
 *
 * 0 disables the same-model retry entirely; the ceiling keeps a stuck
 * upstream from turning one turn into an unbounded retry loop.
 */
export function clampRetries(value) {
    const n = Number(value);
    if (!Number.isFinite(n))
        return 2;
    return Math.max(0, Math.min(5, Math.trunc(n)));
}

/**
 * Read a settings section without letting a settings-service hiccup take down
 * the call.
 *
 * The bridge settings service exposes one section per namespace and answers
 * \`read()\` (no key) with the whole section; \`read("bridge")\` would look up
 * a literal "bridge" key inside it and yield undefined. Both shapes are tried
 * so the helpers work regardless of which one the host implements.
 */
export async function readSection(settingsNs) {
    for (const key of [undefined, "bridge", "codex"]) {
        try {
            const doc = await settingsNs?.read?.(key);
            if (doc && typeof doc === "object")
                return doc;
        }
        catch {
            // try the next shape
        }
    }
    return {};
}
