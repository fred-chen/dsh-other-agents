// 纯逻辑单测：node test/core.test.mjs
import assert from "node:assert/strict";
import {
  MODES,
  appendThread,
  buildModeBrief,
  buildPromptSection,
  buildRequest,
  buildUrl,
  buildUserMessage,
  cleanString,
  findAgent,
  maskSecret,
  mergeAgentSecrets,
  normalizeAgents,
  normalizeConfig,
  parseCompletion,
  pickAgent,
  publicConfig,
  remoteSessionIdFor,
  freshRemoteSessionId,
  resolveHistoryMode,
} from "../lib/core.js";

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
}

const AGENTS = [
  {
    id: "reviewer",
    displayName: "评审专家",
    endpoint: "http://10.0.1.6:8642/v1",
    apiKey: "hermes-abcdefghijklmnopqrstuvwxyz-1234",
    model: "reviewer",
    description: "资深存储技术评审专家，擅长代码 review 与设计评审",
    tags: ["review", "code-review", "design-review"],
    modes: ["review-code", "review-design"],
  },
  {
    id: "tester",
    displayName: "测试专家",
    endpoint: "http://10.0.1.7:9000/v1",
    apiKeyEnv: "TESTER_KEY",
    model: "qa",
    description: "黑盒测试与失败模式分析",
    tags: ["test", "qa"],
    modes: ["test"],
    enabled: true,
  },
];

console.log("normalize / 配置");

test("丢弃缺 endpoint 或 model 的档案，并按 id 去重", () => {
  const agents = normalizeAgents([
    { id: "a", endpoint: "http://x/v1", model: "m" },
    { id: "a", endpoint: "http://y/v1", model: "m2" },
    { id: "b", endpoint: "", model: "m" },
    { id: "c", endpoint: "http://z/v1", model: "" },
    { endpoint: "http://w/v1", model: "m" },
  ]);
  assert.equal(agents.length, 3);
  assert.deepEqual(agents.map((agent) => agent.id).slice(0, 2), ["a", "a2"]);
  assert.ok(agents[2].id.length > 0);
});

test("端点去尾斜杠、apiPath 补斜杠", () => {
  const [agent] = normalizeAgents([{ id: "a", endpoint: "http://x/v1///", model: "m", apiPath: "chat" }]);
  assert.equal(agent.endpoint, "http://x/v1");
  assert.equal(agent.apiPath, "/chat");
});

test("defaultAgentId 失效时回落到第一个可用 agent", () => {
  const cfg = normalizeConfig({ defaultAgentId: "不存在", agents: AGENTS });
  assert.equal(cfg.defaultAgentId, "reviewer");
});

test("timeoutMs / maxContextChars 被夹到合法区间", () => {
  const cfg = normalizeConfig({ timeoutMs: 1, maxContextChars: 10, agents: AGENTS });
  assert.equal(cfg.timeoutMs, 5000);
  assert.equal(cfg.maxContextChars, 2000);
});

test("guidanceMode 非法值回落 compact", () => {
  assert.equal(normalizeConfig({ guidanceMode: "verbose" }).guidanceMode, "compact");
  assert.equal(normalizeConfig({ guidanceMode: "off" }).guidanceMode, "off");
});

console.log("密钥");

test("对外配置不含 key 明文，只有打码提示", () => {
  const cfg = normalizeConfig({ agents: AGENTS });
  const view = publicConfig(cfg);
  const text = JSON.stringify(view);
  assert.ok(!text.includes("abcdefghijklmnop"), "不得泄漏 key 中段");
  assert.equal(view.agents[0].hasKey, true);
  assert.match(view.agents[0].keyHint, /^herme/);
  assert.equal(view.agents[1].hasKey, true);
  assert.match(view.agents[1].keyHint, /TESTER_KEY/);
  // apiKeyEnv 只是变量名，回显给设置页才能往返（否则页面会把旧变量名清掉）
  assert.equal(view.agents[1].apiKeyEnv, "TESTER_KEY");
  assert.equal(view.agents[0].apiKeyEnv, "");
});

test("maskSecret 对短 key 也只给星号", () => {
  assert.equal(maskSecret("abc"), "***");
  assert.ok(!maskSecret("abcdefghijklmn").includes("defg"));
});

test("回存打码 key 时保留旧 key；显式新 key 覆盖", () => {
  const previous = normalizeAgents(AGENTS);
  const masked = maskSecret(previous[0].apiKey);
  const kept = mergeAgentSecrets([{ ...previous[0], apiKey: masked }], previous);
  assert.equal(kept[0].apiKey, previous[0].apiKey);
  const replaced = mergeAgentSecrets([{ ...previous[0], apiKey: "brand-new-key" }], previous);
  assert.equal(replaced[0].apiKey, "brand-new-key");
});

test("给新 key 时清掉旧 apiKeyEnv（否则 env 优先级会挡掉新 key）", () => {
  const previous = normalizeAgents(AGENTS);
  assert.equal(previous[1].apiKeyEnv, "TESTER_KEY");
  const next = mergeAgentSecrets([{ ...previous[1], apiKey: "literal-key" }], previous);
  assert.equal(next[0].apiKey, "literal-key");
  assert.equal(next[0].apiKeyEnv, "");
});

test("只改 apiKeyEnv 时保留旧 key", () => {
  const previous = normalizeAgents(AGENTS);
  const next = mergeAgentSecrets([{ ...previous[0], apiKey: "", apiKeyEnv: "NEW_ENV" }], previous);
  assert.equal(next[0].apiKey, previous[0].apiKey);
  assert.equal(next[0].apiKeyEnv, "NEW_ENV");
});

console.log("挑人");

test("显式 agentId 优先", () => {
  const cfg = normalizeConfig({ agents: AGENTS });
  const picked = pickAgent(cfg, { agentId: "tester", mode: "review-code" });
  assert.equal(picked.agent.id, "tester");
});

test("按 mode 挑到支持该模式的 agent", () => {
  const cfg = normalizeConfig({ agents: AGENTS });
  assert.equal(pickAgent(cfg, { mode: "review-code" }).agent.id, "reviewer");
  assert.equal(pickAgent(cfg, { mode: "test" }).agent.id, "tester");
});

test("没有任何信号时用 defaultAgentId", () => {
  const cfg = normalizeConfig({ defaultAgentId: "tester", agents: AGENTS });
  const picked = pickAgent(cfg, { mode: "discuss" });
  assert.equal(picked.agent.id, "tester");
  assert.match(picked.reason, /默认/);
});

test("停用的 agent 不参与挑选", () => {
  const cfg = normalizeConfig({ agents: [{ ...AGENTS[0], enabled: false }, AGENTS[1]] });
  assert.equal(pickAgent(cfg, { mode: "review-code" }).agent.id, "tester");
});

test("没有可用 agent 时返回 undefined", () => {
  const cfg = normalizeConfig({ agents: [{ ...AGENTS[0], enabled: false }] });
  assert.equal(pickAgent(cfg, { mode: "discuss" }).agent, undefined);
});

test("findAgent 找不到时返回 undefined", () => {
  const cfg = normalizeConfig({ agents: AGENTS });
  assert.equal(findAgent(cfg, "nope"), undefined);
  assert.equal(findAgent(cfg, "reviewer").model, "reviewer");
});

console.log("组包");

test("brief 带上 mode 模板、问题、上下文与附件", () => {
  const packed = buildUserMessage({
    mode: "review-code",
    question: "这段代码有并发问题吗？",
    context: "背景：单写多读",
    files: [{ path: "src/a.py", content: "x = 1\n" }],
    maxContextChars: 20000,
  });
  assert.match(packed.text, /严格的 code review/);
  assert.match(packed.text, /这段代码有并发问题吗/);
  assert.match(packed.text, /### src\/a\.py/);
  assert.match(packed.text, /x = 1/);
  assert.deepEqual(packed.filesIncluded, ["src/a.py"]);
  assert.equal(packed.truncated, false);
});

test("附件读取失败不会让整包失败", () => {
  const packed = buildUserMessage({
    mode: "test",
    question: "q",
    files: [{ path: "missing.md", error: "ENOENT" }],
    maxContextChars: 20000,
  });
  assert.match(packed.text, /读取失败：ENOENT/);
  assert.deepEqual(packed.filesIncluded, []);
});

test("超出预算会截断并注明", () => {
  const packed = buildUserMessage({
    mode: "discuss",
    question: "q".repeat(5000),
    maxContextChars: 2000,
    files: [{ path: "big.txt", content: "z".repeat(50000) }],
  });
  assert.equal(packed.truncated, true);
  assert.ok(packed.text.length <= 2100, `实际 ${packed.text.length}`);
  assert.match(packed.text, /已截断/);
});

test("所有 mode 都有模板", () => {
  for (const mode of MODES) {
    assert.ok(buildModeBrief(mode).length > 10, mode);
  }
});

console.log("提示词段落");

test("正常配置注入名单与使用规则", () => {
  const text = buildPromptSection({ config: { agents: AGENTS, defaultAgentId: "reviewer" } });
  assert.match(text, /other_agents_consult/);
  assert.match(text, /`reviewer`/);
  assert.match(text, /`tester`/);
  assert.match(text, /何时使用/);
  assert.match(text, /threadId/);
});

test("停用/关闭/无人时不注入", () => {
  assert.equal(buildPromptSection({ config: { enabled: false, agents: AGENTS } }), null);
  assert.equal(buildPromptSection({ config: { guidanceMode: "off", agents: AGENTS } }), null);
  assert.equal(buildPromptSection({ config: { agents: [] } }), null);
});

console.log("请求与解析");

test("URL 拼接：base + apiPath 不重复", () => {
  const [agent] = normalizeAgents([{ id: "a", endpoint: "http://h:1/v1", model: "m" }]);
  assert.equal(buildUrl(agent), "http://h:1/v1/chat/completions");
  const [full] = normalizeAgents([
    { id: "b", endpoint: "http://h:1/v1/chat/completions", model: "m", apiPath: "/chat/completions" },
  ]);
  assert.equal(buildUrl(full), "http://h:1/v1/chat/completions");
});

test("请求头带 Bearer（apiKey 或 apiKeyEnv）", () => {
  const [agent] = normalizeAgents([{ id: "a", endpoint: "http://h/v1", model: "m", apiKey: "k" }]);
  const req = buildRequest(agent, [{ role: "user", content: "hi" }]);
  assert.equal(req.headers.authorization, "Bearer k");
  assert.deepEqual(req.body, { model: "m", messages: [{ role: "user", content: "hi" }], stream: false });

  process.env.UNIT_TEST_KEY = "env-key";
  const [envAgent] = normalizeAgents([{ id: "b", endpoint: "http://h/v1", model: "m", apiKeyEnv: "UNIT_TEST_KEY" }]);
  assert.equal(buildRequest(envAgent, []).headers.authorization, "Bearer env-key");
  delete process.env.UNIT_TEST_KEY;
});

test("解析成功的 chat.completion", () => {
  const parsed = parseCompletion(200, "{}", {
    choices: [{ message: { content: "答复正文" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.answer, "答复正文");
  assert.deepEqual(parsed.usage, { input: 12, output: 7, total: 19 });
});

test("解析 responses API 形态", () => {
  const parsed = parseCompletion(200, "{}", {
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "resp 文本" }] }],
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.answer, "resp 文本");
});

test("远端内部失败（hermes.failed / finish_reason:error）被识别为失败", () => {
  const parsed = parseCompletion(200, "{}", {
    choices: [{ message: { content: "API call failed after 3 retries: Connection error." }, finish_reason: "error" }],
    hermes: { failed: true, error: "Connection error." },
  });
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /Connection error/);
});

test("HTTP 错误体 / 非 JSON / 空回复都被识别", () => {
  assert.equal(parseCompletion(500, '{"error":{"message":"boom"}}', { error: { message: "boom" } }).ok, false);
  assert.match(parseCompletion(200, "<html>bad gateway</html>", undefined).error, /非 JSON/);
  assert.match(parseCompletion(200, "{}", { choices: [{ message: { content: "" } }] }).error, /空回复/);
});

console.log("远端会话");

test("remoteSessionIdFor：同 threadId 稳定、格式安全、不同 thread 不同 id", () => {
  const a = remoteSessionIdFor("sess-1::reviewer");
  const b = remoteSessionIdFor("sess-1::reviewer");
  const c = remoteSessionIdFor("sess-2::reviewer");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^dsh-[0-9a-f]{16}$/);
});

test("freshRemoteSessionId 每次都不同且格式安全", () => {
  const a = freshRemoteSessionId();
  const b = freshRemoteSessionId();
  assert.notEqual(a, b);
  assert.match(a, /^dsh-[0-9a-f]{16}$/);
});

test("historyMode 默认：有 sessionHeader 用 session，否则 full", () => {
  const [withHeader] = normalizeAgents([{ id: "a", endpoint: "http://h/v1", model: "m", sessionHeader: "X-Hermes-Session-Id" }]);
  assert.equal(resolveHistoryMode(withHeader), "session");
  const [plain] = normalizeAgents([{ id: "b", endpoint: "http://h/v1", model: "m" }]);
  assert.equal(resolveHistoryMode(plain), "full");
  const [forced] = normalizeAgents([{ id: "c", endpoint: "http://h/v1", model: "m", sessionHeader: "X-S", historyMode: "full" }]);
  assert.equal(resolveHistoryMode(forced), "full");
});

test("sessionHeader 出现在对外视图里，buildRequest 会带上会话头", () => {
  const agents = normalizeAgents([{ id: "a", endpoint: "http://h/v1", model: "m", sessionHeader: "X-Hermes-Session-Id" }]);
  const view = publicConfig({ agents });
  assert.equal(view.agents[0].sessionHeader, "X-Hermes-Session-Id");
  const req = buildRequest(agents[0], [{ role: "user", content: "hi" }], "dsh-abc");
  assert.equal(req.headers["X-Hermes-Session-Id"], "dsh-abc");
  const noSid = buildRequest(agents[0], [], undefined);
  assert.equal(noSid.headers["X-Hermes-Session-Id"], undefined);
});

console.log("线程");

test("appendThread 只保留最近若干条", () => {
  let history = [];
  for (let i = 0; i < 20; i++) history = appendThread(history, `u${i}`, `a${i}`);
  assert.ok(history.length <= 24);
  assert.equal(history.at(-1).role, "assistant");
});

test("默认 timeoutMs 是 1800s（30 分钟）", () => {
  assert.equal(normalizeConfig({}).timeoutMs, 1800000);
});

test("cleanString 裁掉非字符串", () => {
  assert.equal(cleanString(123), "");
  assert.equal(cleanString("  x  "), "x");
  assert.equal(cleanString("abcdef", 3), "abc");
});

console.log(`\n通过 ${passed} 项`);
