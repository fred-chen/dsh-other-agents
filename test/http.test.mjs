// HTTP 传输层测试：node test/http.test.mjs
// 重点：SSE 逐行解析、整体超时不依赖 undici 的 300s 默认值、取消传播。
import assert from "node:assert/strict";
import http from "node:http";
import { httpPostJson } from "../lib/http.js";
import { applySseLine, createSseState, finalizeSse } from "../lib/core.js";

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  console.log("HTTP 传输");

  await test("SSE：逐行解析出正文 / usage / keepalive / [DONE]", async () => {
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const lines = [
        'data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}',
        "",
        ": keepalive",
        "",
        'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}',
        "",
        'data: {"choices":[{"delta":{"content":"，世界"},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}',
        "",
        "data: [DONE]",
        "",
      ];
      let i = 0;
      const tick = () => {
        if (i >= lines.length) {
          res.end();
          return;
        }
        res.write(lines[i++] + "\n");
        setTimeout(tick, 5);
      };
      tick();
    });
    const state = createSseState();
    const result = await httpPostJson({
      url: `http://127.0.0.1:${port}/v1/chat/completions`,
      headers: { "content-type": "application/json" },
      body: "{}",
      timeoutMs: 5000,
      onLine: (line) => applySseLine(state, line),
    });
    assert.equal(result.status, 200);
    assert.ok(result.contentType.includes("text/event-stream"));
    assert.ok(result.bytes > 0);
    const parsed = finalizeSse(state);
    assert.equal(parsed.ok, true, parsed.error);
    assert.equal(parsed.answer, "你好，世界");
    assert.equal(parsed.usage.total, 15);
    assert.ok(state.keepalives >= 1, `keepalives=${state.keepalives}`);
    assert.equal(state.done, true);
    server.close();
  });

  await test("服务端迟迟不回头部：由我们自己的 timeoutMs 截断（不等 300s）", async () => {
    const { server, port } = await listen((req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      }, 3000);
    });
    const t0 = Date.now();
    const result = await httpPostJson({
      url: `http://127.0.0.1:${port}/x`,
      headers: { "content-type": "application/json" },
      body: "{}",
      timeoutMs: 250,
    });
    const elapsed = Date.now() - t0;
    assert.equal(result.timedOut, true);
    assert.equal(result.errorCode, "TIMEOUT");
    assert.ok(elapsed < 1500, `应在 ~250ms 结束，实际 ${elapsed}ms`);
    server.close();
  });

  await test("调用方 abort 会传播为取消，而不是 HTTP 0 的假响应", async () => {
    const { server, port } = await listen(() => {
      /* 永不响应 */
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 60);
    const result = await httpPostJson({
      url: `http://127.0.0.1:${port}/x`,
      headers: { "content-type": "application/json" },
      body: "{}",
      timeoutMs: 5000,
      signal: controller.signal,
    });
    assert.equal(result.aborted, true);
    assert.equal(result.errorCode, "ABORTED");
    assert.ok(result.transportError.length > 0);
    server.closeAllConnections?.();
    server.close();
  });

  await test("非 SSE 响应（服务端忽略 stream）也能拿到正文", async () => {
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "一次性回复" }, finish_reason: "stop" }] }));
    });
    const result = await httpPostJson({
      url: `http://127.0.0.1:${port}/v1/chat/completions`,
      headers: { "content-type": "application/json" },
      body: "{}",
      timeoutMs: 3000,
    });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.bodyText).choices[0].message.content, "一次性回复");
    server.close();
  });

  console.log("SSE 累加器（纯逻辑）");

  await test("keepalive / 工具事件只计数，不进正文", () => {
    const state = createSseState();
    applySseLine(state, ": keepalive");
    applySseLine(state, "event: hermes.tool.progress");
    applySseLine(state, 'data: {"choices":[{"delta":{"content":"A"}}]}');
    assert.equal(state.keepalives, 1);
    assert.equal(state.toolEvents, 1);
    assert.equal(state.answer, "A");
  });

  await test("错误载荷与 hermes.failed 被判为失败", () => {
    const s1 = createSseState();
    applySseLine(s1, 'data: {"error":{"message":"upstream down"}}');
    assert.match(finalizeSse(s1).error, /upstream down/);

    const s2 = createSseState();
    applySseLine(s2, 'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"error"}],"hermes":{"failed":true,"error":"Connection error."}}');
    assert.equal(finalizeSse(s2).ok, false);
    assert.match(finalizeSse(s2).error, /Connection error/);
  });

  await test("流里没有任何正文 → 明确报错，而不是空回答", () => {
    const state = createSseState();
    applySseLine(state, ": keepalive");
    const parsed = finalizeSse(state);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /没有正文/);
  });

  console.log(`\n通过 ${passed} 项`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
