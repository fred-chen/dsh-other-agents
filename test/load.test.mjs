// 宿主加载 + 工具执行测试：node test/load.test.mjs
// 用 mock ctx 模拟宿主服务（tools / systemPrompt / webServer / settings），
// 用本地 stub HTTP server 代替远端 agent，验证请求形态、线程续聊、失败与取消、设置桥。
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply, NS } from "../lib/index.js";

const LIVE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "oa-load-live-"));
const LIVE_LOG_FILE = path.join(LIVE_DIR, "live.log");

const PLUGIN_CONFIG = {
  enabled: true,
  guidanceMode: "compact",
  defaultAgentId: "reviewer",
  maxContextChars: 40000,
  timeoutMs: 30000,
  liveLog: true,
  liveLogPath: LIVE_LOG_FILE,
  agents: [
    {
      id: "reviewer",
      displayName: "评审专家",
      endpoint: "",
      apiKey: "hermes-secret-value-123456",
      model: "reviewer",
      description: "存储技术评审专家，能做代码 review 与设计评审",
      tags: ["review", "code-review", "design-review"],
      modes: ["review-code", "review-design", "discuss", "test"],
      enabled: true,
    },
  ],
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeHost(config) {
  const tools = new Map();
  const sections = new Map();
  const routes = new Map();
  let revision = 1;

  const applyOps = (ops) => {
    for (const op of ops) {
      if (op.op !== "set" || !Array.isArray(op.path) || op.path.length !== 1) continue;
      config[op.path[0]] = op.value;
    }
    revision += 1;
  };

  const settings = {
    configure() {},
    describe() {
      return [{ ns: NS, revision, value: clone(config) }];
    },
    async mutate(ns, ops) {
      assert.equal(ns, NS);
      applyOps(ops);
    },
  };

  const scoped = (services) => {
    const api = {
      effect(fn) {
        const dispose = fn();
        return dispose;
      },
      on() {},
    };
    if (services.includes("settings")) api.settings = settings;
    if (services.includes("webServer")) {
      api.webServer = {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      };
    }
    if (services.includes("systemPrompt")) {
      api.systemPrompt = {
        section({ name, order, text }) {
          sections.set(name, { name, order, text });
          return () => sections.delete(name);
        },
      };
    }
    if (services.includes("tools")) {
      api.tools = {
        register(definition) {
          tools.set(definition.name, definition);
          return () => tools.delete(definition.name);
        },
      };
    }
    return api;
  };

  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    fiber: {},
    on() {},
    effect(fn) {
      return fn();
    },
    inject(services, callback) {
      callback(scoped(services));
    },
  };
  return { ctx, tools, sections, routes, config };
}

function callRoute(routes, path, payload) {
  const route = routes.get(path);
  if (!route) throw new Error(`route not registered: ${path}`);
  const body = Buffer.from(JSON.stringify(payload ?? {}));
  const req = (async function* () {
    yield body;
  })();
  req.method = "POST";
  let status = 0;
  let text = "";
  const headers = {};
  const res = {
    writeHead(code) {
      status = code;
    },
    setHeader(key, value) {
      headers[key] = value;
    },
    end(chunk) {
      text += chunk ?? "";
    },
  };
  return route.handler(req, res).then(() => ({ status, body: text ? JSON.parse(text) : undefined, headers }));
}

function startStub(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          parsed = undefined;
        }
        requests.push({ url: req.url, headers: req.headers, body: parsed });
        handler(req, res, parsed, requests.length);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, port: server.address().port }));
  });
}

function sendJson(res, status, value) {
  const text = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

const exec = {
  signal: new AbortController().signal,
  agent: { session: { id: "sess-test", header: { cwd: "/tmp" } } },
};

// ── 测试 ───────────────────────────────────────────────────────────────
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

const OK_BODY = {
  choices: [{ message: { content: "远端评审意见：这里有问题。" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
};

async function main() {
  console.log("宿主加载");

  // stub 必须先生效：档案缺 endpoint 会被归一化丢弃，apply 时就拿不到「可用 agent」
  const stub = await startStub((req, res) => sendJson(res, 200, OK_BODY));
  const config = clone(PLUGIN_CONFIG);
  config.agents[0].endpoint = `http://127.0.0.1:${stub.port}/v1`;
  const host = makeHost(config);
  apply(host.ctx, host.config);

  await test("注册两个工具 + 提示词段落 + 三个桥接路由", () => {
    assert.ok(host.tools.has("other_agents_list"));
    assert.ok(host.tools.has("other_agents_consult"));
    const section = host.sections.get("other-agents:roster");
    assert.ok(section, "缺少 other-agents:roster 段落");
    assert.equal(section.order, 520);
    assert.match(section.text, /`reviewer`/);
    for (const path of ["describe", "save", "test"]) {
      assert.ok(host.routes.has(`/api/dsh-other-agents/${path}`), path);
    }
  });

  await test("未显式配置 timeoutMs 时，工具预算按 1800s 默认值声明（+60s 余量）", () => {
    const bare = clone(PLUGIN_CONFIG);
    delete bare.timeoutMs;
    const h = makeHost(bare);
    apply(h.ctx, h.config);
    const def = h.tools.get("other_agents_consult");
    assert.equal(def.timeoutMs, 1800_000 + 60_000, `timeoutMs=${def.timeoutMs}`);
  });

  await test("consult 工具声明了超时预算且转发取消信号", () => {
    const def = host.tools.get("other_agents_consult");
    assert.ok(def.timeoutMs >= PLUGIN_CONFIG.timeoutMs, `timeoutMs=${def.timeoutMs}`);
    assert.equal(def.isConcurrencySafe({ question: "x" }), true);
  });

  await test("list 工具不泄漏 key，字段完整", async () => {
    const value = await host.tools.get("other_agents_list").execute({}, exec);
    assert.equal(value.ok, true);
    assert.equal(value.defaultAgentId, "reviewer");
    assert.equal(value.agents.length, 1);
    assert.equal(value.agents[0].hasKey, true);
    assert.ok(!JSON.stringify(value).includes("secret-value"), "不得泄漏 key");
  });

  let firstThreadId = "";
  await test("consult 真的发出 OpenAI 兼容请求，并收到回复", async () => {
    const value = await host.tools.get("other_agents_consult").execute(
      { mode: "review-code", question: "帮我看看这段代码" },
      exec,
    );
    assert.equal(value.ok, true, value.error);
    assert.equal(value.answer, "远端评审意见：这里有问题。");
    assert.deepEqual(value.usage, { input: 100, output: 20, total: 120 });
    assert.equal(stub.requests.length, 1);
    const sent = stub.requests[0];
    assert.equal(sent.url, "/v1/chat/completions");
    assert.equal(sent.body.model, "reviewer");
    assert.equal(sent.body.stream, true, "默认 auto 应请求 SSE");
    assert.equal(sent.headers.authorization, "Bearer hermes-secret-value-123456");
    assert.equal(sent.body.messages.length, 1);
    assert.match(sent.body.messages[0].content, /严格的 code review/);
    assert.match(sent.body.messages[0].content, /帮我看看这段代码/);
    firstThreadId = value.threadId;
    assert.match(firstThreadId, /sess-test::reviewer/);
  });

  await test("带 threadId 续聊：把上一轮问答一起发过去", async () => {
    const value = await host.tools.get("other_agents_consult").execute(
      { threadId: firstThreadId, mode: "discuss", question: "那第二点展开说说" },
      exec,
    );
    assert.equal(value.ok, true, value.error);
    const sent = stub.requests.at(-1);
    assert.equal(sent.body.messages.length, 3);
    assert.equal(sent.body.messages[0].content.includes("帮我看看这段代码"), true);
    assert.equal(sent.body.messages[1].role, "assistant");
  });

  await test("newThread 会丢弃历史", async () => {
    const value = await host.tools.get("other_agents_consult").execute(
      { threadId: firstThreadId, newThread: true, question: "只问这一句" },
      exec,
    );
    assert.equal(value.ok, true, value.error);
    assert.equal(stub.requests.at(-1).body.messages.length, 1);
  });

  await test("省略 agentId 时按 mode 自动挑人", async () => {
    const value = await host.tools.get("other_agents_consult").execute({ mode: "test", question: "给我用例" }, exec);
    assert.equal(value.ok, true, value.error);
    assert.equal(value.agentId, "reviewer");
    assert.ok(value.pickedReason.length > 0, "应有挑人依据");
  });

  await test("远端内部失败（hermes.failed）不被当成正常回答", async () => {
    stub.server.close();
    const failStub = await startStub((req, res) =>
      sendJson(res, 200, {
        choices: [{ message: { content: "API call failed after 3 retries: Connection error." }, finish_reason: "error" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        hermes: { completed: false, failed: true, error: "Connection error." },
      }),
    );
    host.config.agents[0].endpoint = `http://127.0.0.1:${failStub.port}/v1`;
    const value = await host.tools.get("other_agents_consult").execute({ question: "hi" }, exec);
    assert.equal(value.ok, false);
    assert.match(value.error, /Connection error/);
    failStub.server.close();
  });

  await test("调用方取消 → 结果标注取消，而不是正常答复", async () => {
    const hangStub = await startStub(() => {
      /* 永不响应 */
    });
    host.config.agents[0].endpoint = `http://127.0.0.1:${hangStub.port}/v1`;
    const controller = new AbortController();
    const hangingExec = { ...exec, signal: controller.signal };
    const promise = host.tools.get("other_agents_consult").execute({ question: "hi" }, hangingExec);
    setTimeout(() => controller.abort(), 80);
    const value = await promise;
    assert.equal(value.ok, false);
    assert.match(value.error, /取消|超时/);
    hangStub.server.closeAllConnections?.();
    hangStub.server.close();
  });

  console.log("设置桥");

  await test("describe 返回打码 key，不泄漏明文", async () => {
    const res = await callRoute(host.routes, "/api/dsh-other-agents/describe", {});
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    const view = res.body.value.config;
    assert.equal(view.agents[0].hasKey, true);
    assert.ok(!JSON.stringify(res.body).includes("secret-value"));
    assert.match(view.agents[0].keyHint, /^herme/);
  });

  await test("save：页面回存打码 key 时沿用旧 key", async () => {
    const before = (await callRoute(host.routes, "/api/dsh-other-agents/describe", {})).body.value;
    const agents = clone(before.config.agents).map((agent) => ({ ...agent, apiKey: agent.keyHint }));
    const res = await callRoute(host.routes, "/api/dsh-other-agents/save", {
      enabled: true,
      guidanceMode: "detailed",
      defaultAgentId: "reviewer",
      maxContextChars: 50000,
      timeoutMs: 60000,
      agents,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.value.config.guidanceMode, "detailed");
    assert.equal(host.config.agents[0].apiKey, "hermes-secret-value-123456");
  });

  await test("save：残缺 agent（缺 model）被拒绝而不是静默丢弃", async () => {
    const res = await callRoute(host.routes, "/api/dsh-other-agents/save", {
      agents: [{ id: "broken", endpoint: "http://x/v1", model: "" }],
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, "invalid-agents");
  });

  await test("test 路由能探测真实端点的 /models", async () => {
    const modelsStub = await startStub((req, res) => sendJson(res, 200, { object: "list", data: [{ id: "reviewer" }] }));
    host.config.agents[0].endpoint = `http://127.0.0.1:${modelsStub.port}/v1`;
    const res = await callRoute(host.routes, "/api/dsh-other-agents/test", { agentId: "reviewer" });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true, JSON.stringify(res.body));
    assert.deepEqual(res.body.value.models, ["reviewer"]);
    assert.equal(modelsStub.requests.at(-1).url, "/v1/models");
    modelsStub.server.close();
  });

  console.log("远端会话（session header）");

  const SESSION_BODY = { choices: [{ message: { content: "session-ok" }, finish_reason: "stop" }] };
  const sessionStub = await startStub((req, res) => sendJson(res, 200, SESSION_BODY));
  const sessionConfig = clone(PLUGIN_CONFIG);
  sessionConfig.agents[0].endpoint = `http://127.0.0.1:${sessionStub.port}/v1`;
  sessionConfig.agents[0].sessionHeader = "X-Hermes-Session-Id";
  sessionConfig.agents[0].historyMode = "session";
  const sh = makeHost(sessionConfig);
  apply(sh.ctx, sh.config);
  const consult = sh.tools.get("other_agents_consult");
  const headerKey = "x-hermes-session-id";

  let sessionThread = "";
  let firstSessionId = "";
  await test("session 模式：首轮带稳定会话头，只发本轮新消息", async () => {
    const value = await consult.execute({ question: "第一问" }, exec);
    assert.equal(value.ok, true, value.error);
    assert.match(value.remoteSessionId, /^dsh-[0-9a-f]{16}$/);
    assert.equal(value.historyMessages, 0);
    const sent = sessionStub.requests.at(-1);
    assert.equal(sent.headers[headerKey], value.remoteSessionId);
    assert.equal(sent.body.messages.length, 1);
    sessionThread = value.threadId;
    firstSessionId = value.remoteSessionId;
  });

  await test("session 模式：同一个 threadId 续聊沿用同一远端会话，不重发历史", async () => {
    const value = await consult.execute({ threadId: sessionThread, question: "第二问" }, exec);
    assert.equal(value.ok, true, value.error);
    assert.equal(value.remoteSessionId, firstSessionId);
    assert.equal(value.historyMessages, 0);
    const sent = sessionStub.requests.at(-1);
    assert.equal(sent.headers[headerKey], firstSessionId);
    assert.equal(sent.body.messages.length, 1);
  });

  await test("newThread 会开一个新的远端会话（不可与旧会话续上）", async () => {
    const value = await consult.execute({ threadId: sessionThread, newThread: true, question: "重开" }, exec);
    assert.equal(value.ok, true, value.error);
    assert.notEqual(value.remoteSessionId, firstSessionId);
    assert.equal(sessionStub.requests.at(-1).headers[headerKey], value.remoteSessionId);
  });

  await test("远端拒绝会话头时：退回无状态并重发本地历史", async () => {
    const strictStub = await startStub((req, res) => {
      if (req.headers[headerKey]) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown session" } }));
        return;
      }
      sendJson(res, 200, { choices: [{ message: { content: "fallback-ok" } }, ], finish_reason: "stop" });
    });
    sh.config.agents[0].endpoint = `http://127.0.0.1:${strictStub.port}/v1`;
    const value = await consult.execute({ newThread: true, question: "退回测试" }, exec);
    assert.equal(value.ok, true, value.error);
    assert.equal(value.remoteSessionId, "");
    assert.equal(strictStub.requests.length, 2, "应有一次带 header 的失败尝试 + 一次无 header 重试");
    assert.ok(strictStub.requests[0].headers[headerKey], "第一次应尝试带会话头");
    assert.equal(strictStub.requests[1].headers[headerKey], undefined);
    strictStub.server.closeAllConnections?.();
    strictStub.server.close();
  });

  await test("historyMode=full 的 agent 不发送会话头，每轮都重发历史", async () => {
    const fullConfig = clone(PLUGIN_CONFIG);
    const fullStub = await startStub((req, res) => sendJson(res, 200, SESSION_BODY));
    fullConfig.agents[0].endpoint = `http://127.0.0.1:${fullStub.port}/v1`;
    fullConfig.agents[0].sessionHeader = "X-Hermes-Session-Id";
    fullConfig.agents[0].historyMode = "full";
    const fh = makeHost(fullConfig);
    apply(fh.ctx, fh.config);
    const tool = fh.tools.get("other_agents_consult");
    const v1 = await tool.execute({ question: "一问" }, exec);
    assert.equal(v1.ok, true, v1.error);
    assert.equal(v1.remoteSessionId, "");
    const v2 = await tool.execute({ threadId: v1.threadId, question: "二问" }, exec);
    assert.equal(v2.ok, true, v2.error);
    const sent = fullStub.requests.at(-1);
    assert.equal(sent.headers[headerKey], undefined);
    assert.equal(sent.body.messages.length, 3);
    assert.equal(v2.historyMessages, 2);
    fullStub.server.closeAllConnections?.();
    fullStub.server.close();
  });

  const sseStub = await startStub((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n');
      res.write(": keepalive\n\n");
      res.write('data: {"choices":[{"delta":{"content":"流式"},"finish_reason":null}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"答案"},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":3,"total_tokens":12}}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });

  await test("SSE 流式：工具把增量拼成完整回答，并记录 keepalive", async () => {
    const sseConfig = clone(PLUGIN_CONFIG);
    sseConfig.agents[0].endpoint = `http://127.0.0.1:${sseStub.port}/v1`;
    const hs = makeHost(sseConfig);
    apply(hs.ctx, hs.config);
    const value = await hs.tools.get("other_agents_consult").execute({ question: "ssr" }, exec);
    assert.equal(value.ok, true, value.error);
    assert.equal(value.answer, "流式答案");
    assert.equal(value.streamed, true);
    assert.ok(value.keepalives >= 1, `keepalives=${value.keepalives}`);
    assert.deepEqual(value.usage, { input: 9, output: 3, total: 12 });
    assert.equal(sseStub.requests.at(-1).body.stream, true);
  });

  await test("实时日志：调用过程与正文被写进 liveLog 指向的文件", async () => {
    fs.writeFileSync(LIVE_LOG_FILE, "");
    const cfg = clone(PLUGIN_CONFIG);
    cfg.agents[0].endpoint = `http://127.0.0.1:${sseStub.port}/v1`;
    const hs = makeHost(cfg);
    apply(hs.ctx, hs.config);
    const value = await hs.tools.get("other_agents_consult").execute({ question: "log me" }, exec);
    assert.equal(value.ok, true, value.error);
    assert.match(value.liveLog, /live\.log$/, `liveLog=${value.liveLog}`);
    const text = fs.readFileSync(LIVE_LOG_FILE, "utf8");
    assert.match(text, /── consult 开始/);
    assert.match(text, /→ 请求（SSE）/);
    assert.match(text, /流式答案/);
    assert.match(text, /结束 · ok/);
  });

  await test("远端拒绝 stream:true 时退回非流式重试一次", async () => {
    const strict = await startStub((req, res, body) => {
      if (body && body.stream === true) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stream is not supported" } }));
        return;
      }
      sendJson(res, 200, { choices: [{ message: { content: "非流式回复" }, finish_reason: "stop" }] });
    });
    const c = clone(PLUGIN_CONFIG);
    c.agents[0].endpoint = `http://127.0.0.1:${strict.port}/v1`;
    const hs = makeHost(c);
    apply(hs.ctx, hs.config);
    const value = await hs.tools.get("other_agents_consult").execute({ question: "s" }, exec);
    assert.equal(value.ok, true, value.error);
    assert.equal(value.answer, "非流式回复");
    assert.equal(strict.requests.length, 2, "应有一次 stream 失败 + 一次非流式重试");
    assert.equal(strict.requests[0].body.stream, true);
    assert.equal(strict.requests[1].body.stream, false);
    strict.server.closeAllConnections?.();
    strict.server.close();
  });

  // 关闭 main 作用域里新建的 stub，否则 node 进程会挂在 listen handle 上不退出
  for (const stub of [sessionStub, sseStub]) {
    try {
      stub.server.closeAllConnections?.();
      stub.server.close();
    } catch {
      // ignore
    }
  }

  console.log(`\n通过 ${passed} 项`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
