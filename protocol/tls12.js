// 钉死 TLSv1.2 的 fetch 替身。
//
// 2026-12-09 实测：gateway.example.com 的 TLS1.3 新建握手约一半概率被 RST
// （裸 fetch 13/25 成功），而 maxVersion=TLSv1.2 时 25/25 全部成功。
// undici 的全局 fetch 无法指定 TLS 版本，所以这里用 node:https 自建一个
// fetch 形状的替代品：ok/status/statusText/headers/body(Web ReadableStream)/
// text()/json()，支持 AbortSignal，默认不做整请求超时（聊天流不能被 15s 掐断），
// 由调用方通过 init.timeoutMs 指定空闲超时。
import https from "node:https";
import http from "node:http";
// dsh-cc-switch-0.1.6:tls12:plain-http

function abortError() {
    const e = new Error("The operation was aborted");
    e.name = "AbortError";
    return e;
}

const DEFAULT_RETRIES = 2;

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

// 只有“响应头还没到就断了”的错误才重试：此时请求尚未产出任何内容，
// 重发不会造成重复消费或状态副作用。
function isResetError(e) {
    const code = e?.code;
    if (code === "ECONNRESET" || code === "EPIPE" || code === "ECONNABORTED" || code === "ETIMEDOUT")
        return true;
    return /socket hang up|other side closed/i.test(String(e?.message ?? ""));
}

export async function tls12Fetch(url, init = {}) {
    const retries = Number.isInteger(init.retries) ? init.retries : DEFAULT_RETRIES;
    const requestImpl = init.requestImpl ?? tls12Request;
    let attempt = 0;
    for (;;) {
        try {
            return await requestImpl(url, init);
        }
        catch (e) {
            if (attempt >= retries || init.signal?.aborted || !isResetError(e))
                throw e;
            attempt++;
            // 2026-12-09 实测：ai-proxy 偶发在上游卡住约 19s 后直接 RST（一个响应字节都不给），
            // 同请求重发通常立刻成功；不重试就只能让用户手动重问。
            console.warn(`tls12Fetch 连接被重置（${e.code ?? e.message}），第 ${attempt}/${retries} 次重试`);
            await sleep(200 * attempt);
        }
    }
}

export async function tls12Request(url, init = {}) {
    const target = new URL(url);
    const headers = {};
    for (const [k, v] of Object.entries(init.headers ?? {}))
        headers[k] = String(v);
    const payload = init.body;
    const timeoutMs = init.timeoutMs ?? 0;
    const signal = init.signal;

    return await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (e) => {
            if (!settled) {
                settled = true;
                reject(e);
            }
        };
        // dsh-cc-switch-0.1.6:tls12:scheme-select
        const transport = target.protocol === "http:" ? http : https;
        const req = transport.request({
            hostname: target.hostname,
            port: target.port || 443,
            path: `${target.pathname}${target.search}`,
            method: init.method ?? "GET",
            headers,
            maxVersion: "TLSv1.2",
            // 必须显式传 0：Node 22 的 https.globalAgent 默认 timeout=5000，
            // 不写这一项就会被继承，聊天首 token 稍慢就被 5s 空闲超时掐断
            // （报错还会把配置值 0 印成 "after 0ms"）。
            timeout: timeoutMs,
        }, (incoming) => {
            settled = true;
            let stream = null;
            const text = () => new Promise((ok, bad) => {
                const chunks = [];
                incoming.on("data", (c) => chunks.push(c));
                incoming.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
                incoming.on("error", bad);
            });
            resolve({
                ok: incoming.statusCode >= 200 && incoming.statusCode < 300,
                status: incoming.statusCode,
                statusText: incoming.statusMessage ?? "",
                headers: incoming.headers,
                get body() {
                    if (!stream) {
                        stream = new ReadableStream({
                            start(controller) {
                                incoming.on("data", (c) => controller.enqueue(new Uint8Array(c)));
                                incoming.on("end", () => controller.close());
                                incoming.on("error", (e) => controller.error(e));
                            },
                            cancel() {
                                incoming.destroy();
                            },
                        });
                    }
                    return stream;
                },
                text,
                json: async () => JSON.parse(await text()),
            });
        });
        if (timeoutMs > 0)
            req.on("timeout", () => req.destroy(new Error(`tls12Fetch socket idle timeout after ${timeoutMs}ms`)));
        req.on("error", fail);
        if (signal) {
            if (signal.aborted) {
                req.destroy();
                return fail(abortError());
            }
            signal.addEventListener("abort", () => {
                req.destroy();
                fail(abortError());
            }, { once: true });
        }
        if (payload)
            req.write(payload);
        req.end();
    });
}
