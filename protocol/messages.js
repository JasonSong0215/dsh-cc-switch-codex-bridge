// Message conversion from DSH's internal message shape to the OpenAI
// Responses / Chat Completions request shapes.
//
// HOW DSH REPRESENTS A TOOL RESULT — this is the easy thing to get wrong:
// a tool result is NOT a message with `role: "tool"`. dsh-llm's
// `createToolResultMessage` (dsh-llm/lib/types/message.js) builds a
// **user-role** message whose content is a single `tool-result` block:
//
//   { role: "user",
//     source: { kind: "tool", callId },
//     content: [{ type: "tool-result", toolCallId, content: ContentBlock[], isError? }] }
//
// Both builders below lift those blocks out of the user turn and emit them in
// their own wire shape. When that is missed, every assistant `function_call` /
// `tool_calls` entry looks unanswered and the provider rejects the request:
//   "No tool output found for function call <id>."
//
// `reasoning` blocks are deliberately NOT replayed: DSH's ReasoningBlock is
// `{ type: 'reasoning'; text: string }` with no id and no encrypted payload, so
// it cannot be echoed as a Responses `reasoning` item, and folding it into
// `content` would inject the model's private monologue into the transcript.
export function buildResponsesInput(messages, options = {}) {
    // dsh-cc-switch-0.1.6:messages:canonical
    const canonical = options.canonical === true;
    const out = [];
    for (const m of messages) {
        if (!m)
            continue;
        if (m.role === "system") {
            // System instructions go through the `instructions` parameter; skip here.
            continue;
        }
        if (m.role === "developer") {
            out.push({ role: "developer", content: responsesContent(m.content, "input_text", canonical) });
            continue;
        }
        const results = collectToolResults(m);
        if (results.length > 0) {
            // Tool outputs first: in the Responses API an item order of
            // `function_call` -> `function_call_output` must not be interleaved with
            // a fresh user turn.
            for (const r of results) {
                out.push({
                    type: "function_call_output",
                    call_id: r.toolCallId,
                    output: r.output,
                });
            }
            const text = stringifyContent(m.content);
            if (text.length > 0)
                out.push({ role: "user", content: responsesContent(text, "input_text", canonical) });
            continue;
        }
        if (m.role === "user" || m.role === "tool") {
            if (m.role === "user") {
                out.push({ role: "user", content: responsesContent(m.content, "input_text", canonical) });
            }
            continue;
        }
        if (m.role === "assistant") {
            const blocks = collectAssistantBlocks(m);
            if (blocks.text.length > 0) {
                out.push({ role: "assistant", content: responsesContent(blocks.text, "output_text", canonical) });
            }
            // A Responses `function_call` is a TOP-LEVEL item, not a member of an
            // assistant message's `tool_calls` array (that is the chat shape).
            for (const call of blocks.calls) {
                out.push({
                    type: "function_call",
                    call_id: call.id,
                    name: call.name,
                    arguments: call.arguments,
                });
            }
            continue;
        }
    }
    return out;
}
export function buildChatInput(messages, system) {
    const out = [];
    const list = messages.filter(Boolean);
    // The `system` argument and a system message in the history describe the same
    // preamble. DSH normally supplies it only through `system`, but a caller that
    // also inlines it must not produce a doubled system turn.
    const historyHasSystem = list.some((m) => m.role === "system" || m.role === "developer");
    if (system && !historyHasSystem)
        out.push({ role: "system", content: system });
    for (const m of list) {
        if (m.role === "system" || m.role === "developer") {
            const text = stringifyContent(m.content);
            const prev = out[out.length - 1];
            if (prev && prev.role === "system" && prev.content === text)
                continue;
            out.push({ role: "system", content: text });
            continue;
        }
        const results = collectToolResults(m);
        if (results.length > 0) {
            // Every `tool` message must sit immediately after the assistant turn that
            // requested it, so emit the outputs before any residual user text.
            for (const r of results) {
                out.push({
                    role: "tool",
                    tool_call_id: r.toolCallId,
                    content: r.output,
                });
            }
            const text = stringifyContent(m.content);
            if (text.length > 0)
                out.push({ role: "user", content: text });
            continue;
        }
        if (m.role === "user" || m.role === "tool") {
            if (m.role === "user") {
                out.push({ role: "user", content: stringifyContent(m.content) });
            }
            continue;
        }
        if (m.role === "assistant") {
            const blocks = collectAssistantBlocks(m);
            const msg = {
                role: "assistant",
                content: blocks.text.length > 0 ? blocks.text : null,
            };
            if (blocks.calls.length > 0) {
                msg.tool_calls = blocks.calls.map((c) => ({
                    id: c.id,
                    type: "function",
                    function: { name: c.name, arguments: c.arguments },
                }));
            }
            out.push(msg);
            continue;
        }
    }
    return out;
}
/**
 * Extract every `tool-result` block carried by a message, in order.
 *
 * The canonical DSH shape is a `user` message holding `tool-result` blocks; the
 * dedicated `tool` role is accepted defensively so a future/older shape still
 * converts. A block with no usable call id is dropped, because an output that
 * cannot be correlated to a call is rejected upstream anyway.
 */
function collectToolResults(m) {
    const out = [];
    if (m.role === "tool") {
        const id = pickId(m.toolCallId, m.tool_call_id, m.callId, m.source?.callId);
        if (id)
            out.push({ toolCallId: id, output: renderToolOutput(m.content, m.isError) });
        return out;
    }
    const content = m.content;
    if (!Array.isArray(content))
        return out;
    for (const block of content) {
        if (!block || block.type !== "tool-result")
            continue;
        const id = pickId(block.toolCallId, block.callId, m.source?.callId);
        if (!id)
            continue;
        out.push({
            toolCallId: id,
            output: renderToolOutput(block.content, block.isError),
        });
    }
    return out;
}
function pickId(...candidates) {
    for (const c of candidates) {
        if (typeof c === "string" && c.length > 0)
            return c;
    }
    return "";
}
function renderToolOutput(content, isError) {
    const text = stringifyContent(content);
    if (!isError)
        return text;
    return text.length > 0 ? `[tool error] ${text}` : "[tool error] (no output)";
}
/**
 * Render one turn's content for the Responses API.
 *
 * \`content: "text"\` is the documented shorthand; the part array
 * (\`[{ type: "input_text", text }]\`) is the form the official client sends.
 * Some gateways route on payload shape, so both forms are available.
 *
 * Media blocks are deliberately NOT converted: the Responses API wants images
 * as \`input_image\` parts carrying a URL, and this bridge has no URL to give,
 * so those turns keep the flattened text form instead of emitting a part the
 * provider cannot read.
 */
function responsesContent(content, type, canonical) {
    if (!canonical)
        return stringifyContent(content);
    const parts = canonicalParts(content, type);
    return parts === null ? stringifyContent(content) : parts;
}
function canonicalParts(content, type) {
    if (typeof content === "string")
        return [{ type, text: content }];
    if (!Array.isArray(content))
        return [{ type, text: String(content ?? "") }];
    const parts = [];
    for (const block of content) {
        if (typeof block === "string") {
            parts.push({ type, text: block });
            continue;
        }
        if (block?.type === "text") {
            parts.push({ type, text: block.text ?? "" });
            continue;
        }
        if (block?.type === "image" || block?.type === "file")
            return null;
    }
    return parts.length > 0 ? parts : [{ type, text: "" }];
}
// dsh-cc-switch-0.1.6:messages:responses-content-helper
function stringifyContent(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content
            .map((b) => {
            if (typeof b === "string")
                return b;
            if (b?.type === "text")
                return b.text ?? "";
            if (b?.type === "image")
                return `<image:${b.attachment?.name ?? "blob"}>`;
            if (b?.type === "file")
                return `<file:${b.attachment?.name ?? "blob"}>`;
            // `reasoning` and `tool-result` blocks contribute no visible text.
            return "";
        })
            .join("");
    }
    return String(content ?? "");
}
function collectAssistantBlocks(m) {
    let text = "";
    const calls = [];
    const content = m.content;
    if (typeof content === "string")
        text = content;
    else if (Array.isArray(content)) {
        for (const block of content) {
            if (!block)
                continue;
            if (block.type === "text")
                text += block.text ?? "";
            else if (block.type === "tool-call") {
                const id = pickId(block.id, block.toolCallId);
                if (!id)
                    continue;
                calls.push({
                    id,
                    name: block.name ?? "",
                    arguments: coerceArguments(block.arguments),
                });
            }
        }
    }
    return { text, calls };
}
function coerceArguments(args) {
    if (typeof args === "string")
        return args;
    if (args === undefined || args === null)
        return "{}";
    try {
        return JSON.stringify(args);
    }
    catch {
        return "{}";
    }
}
