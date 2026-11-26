// dsh-other-agents — 最小 HTTP POST 客户端（node:http / node:https）
//
// 为什么不用全局 fetch：
//   Node/undici 的 fetch 有 300s 的默认 headersTimeout / bodyTimeout。远端 agent
//   在非流式请求下要等整段生成结束才返回响应头，一旦超过 300s 就会被底层掐断，
//   报出 "fetch failed"（我们自己的 900s 预算根本没机会生效）。
//   这里直接用 node:http，不受这些默认值影响：整体截止时间由调用方 timeoutMs 决定，
//   期间只要远端有数据（SSE 的 content / keepalive）就会持续读取。
//
// 另外它同时承担 SSE 读取：把每一行交给 onLine，由 core 的 SSE 累加器解析。

import http from "node:http";
import https from "node:https";
import { Buffer } from "node:buffer";

/**
 * 发一个 JSON POST 并按行回调（SSE 用）。非 SSE 响应会把正文聚合到 bodyText。
 *
 * @param {object} options
 * @param {string} options.url          完整 URL
 * @param {Record<string,string>} options.headers
 * @param {string} options.body         JSON 文本
 * @param {number} options.timeoutMs    整体截止时间（我们自己的预算）
 * @param {AbortSignal} [options.signal]
 * @param {(line: string) => void} [options.onLine]  收到一行（已去掉行尾 \r\n）时调用
 * @returns {Promise<{
 *   status: number, headers: Record<string,string>, contentType: string,
 *   bodyText: string, transportError: string, errorCode: string,
 *   timedOut: boolean, aborted: boolean, bytes: number, lines: number
 * }>}
 */
export function httpPostJson(options) {
  const { url, headers, body, timeoutMs, signal, onLine } = options;
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      resolve({ status: 0, headers: {}, contentType: "", bodyText: "", transportError: `URL 不合法：${url}`, errorCode: "BAD_URL", timedOut: false, aborted: false, bytes: 0, lines: 0 });
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    const state = { status: 0, headers: {}, contentType: "", bodyText: "", transportError: "", errorCode: "", timedOut: false, aborted: false, bytes: 0, lines: 0 };
    let settled = false;
    let timer;
    let decoder = null;
    let pending = "";

    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
      resolve({ ...state, ...extra });
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        state.status = res.statusCode || 0;
        state.headers = res.headers;
        state.contentType = String(res.headers["content-type"] || "");
        const isSse = state.contentType.includes("text/event-stream");
        decoder = new TextDecoder("utf-8");

        const handleText = (text) => {
          if (isSse) {
            pending += text;
            let idx;
            while ((idx = pending.indexOf("\n")) >= 0) {
              const line = pending.slice(0, idx).replace(/\r$/, "");
              pending = pending.slice(idx + 1);
              state.lines += 1;
              try {
                onLine?.(line);
              } catch {
                // 解析回调的问题不应打断读取
              }
            }
          } else {
            state.bodyText += text;
          }
        };

        res.on("data", (chunk) => {
          state.bytes += chunk.length;
          try {
            handleText(decoder.decode(chunk, { stream: true }));
          } catch {
            // 编码异常时退化为 latin1 解码，避免整条请求失败
            state.bodyText += chunk.toString("latin1");
          }
        });
        res.on("end", () => {
          try {
            const tail = decoder.decode();
            if (tail) handleText(tail);
          } catch {
            // ignore
          }
          if (pending) {
            state.lines += 1;
            try {
              onLine?.(pending.replace(/\r$/, ""));
            } catch {
              // ignore
            }
            pending = "";
          }
          finish();
        });
        res.on("error", (error) => {
          state.transportError = error instanceof Error ? error.message : String(error);
          state.errorCode = error && error.code ? String(error.code) : "RES_ERROR";
          finish();
        });
      }
    );

    const onAbort = () => {
      state.aborted = true;
      state.errorCode = "ABORTED";
      state.transportError = "aborted by caller";
      req.destroy(new Error("aborted by caller"));
      finish();
    };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        state.timedOut = true;
        state.errorCode = "TIMEOUT";
        state.transportError = `request timed out after ${timeoutMs}ms`;
        req.destroy(new Error(state.transportError));
        finish();
      }, timeoutMs);
    }

    req.on("error", (error) => {
      if (settled) return;
      state.transportError = error instanceof Error ? error.message : String(error);
      state.errorCode = state.errorCode || (error && error.code ? String(error.code) : "REQ_ERROR");
      if (state.timedOut) state.errorCode = "TIMEOUT";
      if (state.aborted) state.errorCode = "ABORTED";
      finish();
    });

    req.write(body);
    req.end();
  });
}
