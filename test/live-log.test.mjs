// 实时日志测试：node test/live-log.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLiveLog, defaultLiveLogPath, prettyPath } from "../lib/live-log.js";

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-live-"));
const file = path.join(dir, "nested", "live.log");

async function main() {
  console.log("实时日志");

  await test("默认路径在 ~/.dsh/other-agents 下，展示时缩成 ~", () => {
    const p = defaultLiveLogPath();
    assert.match(p, /\.dsh\/other-agents\/live\.log$/);
    assert.match(prettyPath(p), /^~\/\.dsh\/other-agents\/live\.log$/);
    assert.equal(prettyPath("/tmp/x.log"), "/tmp/x.log");
  });

  await test("增量正文、事件、结束行按顺序落盘，且事件前有换行", () => {
    const live = createLiveLog({ filePath: file, tag: "reviewer/abc12345", endpoint: "http://10.0.1.6:8642/v1", question: "  多行\n brief  " });
    assert.equal(live.enabled, true);
    live.event("→ 请求（SSE）");
    live.delta("你好");
    live.delta("，世界");
    live.event("keepalive ×1");
    live.delta("续写");
    live.close("结束 · ok · 1.0s");
    const text = fs.readFileSync(file, "utf8");
    const lines = text.trimEnd().split("\n");
    assert.match(lines[0], /── consult 开始 · http:\/\/10\.0\.1\.6:8642\/v1/);
    assert.match(lines[1], /brief: 多行 brief/, "brief 应压成一行");
    assert.match(text, /\[T\+[\d.]+s\]\[reviewer\/abc12345\] → 请求（SSE）/);
    assert.match(text, /你好，世界\n\[T\+[\d.]+s\]\[reviewer\/abc12345\] keepalive ×1\n续写\n/);
    assert.match(text, /结束 · ok · 1\.0s\n$/);
  });

  await test("同一路径多次调用是追加，不互相覆盖", () => {
    const before = fs.readFileSync(file, "utf8").length;
    const live = createLiveLog({ filePath: file, tag: "t2", endpoint: "ep" });
    live.delta("第二次");
    live.close("done");
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.length > before);
    assert.ok(text.includes("第二次"));
  });

  await test("超过 maxBytes 时清空重来", () => {
    const small = path.join(dir, "small.log");
    fs.mkdirSync(path.dirname(small), { recursive: true });
    fs.writeFileSync(small, "x".repeat(2000));
    const live = createLiveLog({ filePath: small, tag: "t3", endpoint: "ep", maxBytes: 1000 });
    live.delta("fresh");
    live.close("done");
    const text = fs.readFileSync(small, "utf8");
    assert.ok(!text.startsWith("x"), "旧内容应被清空");
    assert.ok(text.includes("fresh"));
  });

  await test("目录不可写时静默降级，不抛错", () => {
    const live = createLiveLog({ filePath: "/proc/definitely-not-writable/x.log", tag: "t4", endpoint: "ep" });
    assert.equal(live.enabled, false);
    live.event("noop");
    live.delta("noop");
    live.close("noop");
  });

  console.log(`\n通过 ${passed} 项`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
