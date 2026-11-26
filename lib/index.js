// dsh-other-agents — 宿主插件
//
// 给主会话配一位（或多位）「另一台机器上的协作 agent」：
//   1. 设置桥（/api/dsh-other-agents/*）：插件设置页读写 agent 档案（端点 / key / 描述 / 标签）。
//   2. 系统提示词段落：把 agent 名单 + 何时用/怎么用注入主会话，让模型知道该主动找人。
//   3. other_agents_list / other_agents_consult 两个工具：
//      - list 看名单与擅长领域；
//      - consult 按 mode + 描述挑人、组 self-contained brief、带上工作区附件、
//        调远端 agent，并把它的话原样回收到工具结果里（渲染时标注为外部数据）。
//
// key 只存在于宿主侧配置里；对外（设置桥 / 工具输出 / 日志）永远只有打码提示。

import { defineTool } from "@deepseek-ai/dsh-tools";
import { SettingsConflictError } from "@deepseek-ai/dsh-settings";
import z from "@deepseek-ai/schemastery";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";

import { httpPostJson } from "./http.js";
import { createLiveLog, defaultLiveLogPath, prettyPath } from "./live-log.js";
import {
  CONSULT_TOOL_OUTPUT_SCHEMA,
  CONSULT_TOOL_PARAMETERS,
  LIST_TOOL_OUTPUT_SCHEMA,
  LIST_TOOL_PARAMETERS,
  MAX_FILE_CHARS,
  MAX_FILES,
  MODES,
  appendThread,
  createSseState,
  applySseLine,
  finalizeSse,
  buildRequest,
  buildPromptSection,
  buildUserMessage,
  cleanString,
  fnv1aHex,
  clampNumber,
  findAgent,
  makeThreadKey,
  maskSecret,
  mergeAgentSecrets,
  normalizeConfig,
  parseCompletion,
  pickAgent,
  publicConfig,
  freshRemoteSessionId,
  remoteSessionIdFor,
  resolveHistoryMode,
  renderConsultText,
  renderListText,
} from "./core.js";

const PLUGIN_VERSION = "0.1.4";
const NS = "other-agents";
const BRIDGE_PREFIX = "/api/dsh-other-agents";
const THREAD_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_THREADS = 48;
const TOOL_TIMEOUT_SLACK_MS = 60_000;

//#region 配置读写

/** schemastery 的 Config 代理值要 .get() 才能拿到普通对象。 */
function resolveConfig(config) {
  if (config === null || typeof config !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(config)) {
    out[key] = value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value;
  }
  return out;
}

function agentBaseUrl(agent) {
  const endpoint = String(agent.endpoint || "").replace(/\/+$/, "");
  const apiPath = String(agent.apiPath || "/chat/completions");
  return endpoint.endsWith(apiPath) ? endpoint.slice(0, -apiPath.length) : endpoint;
}

//#endregion
//#region 设置桥

function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    return undefined;
  }
}

function makeBridgeRoutes(handlers) {
  return handlers.map(({ path, handler }) => ({
    kind: "exact",
    path,
    handler: async (req, res) => {
      if (req.method !== "POST") {
        writeJson(res, 405, { ok: false, code: "method-not-allowed", message: "use POST" });
        return;
      }
      try {
        await handler(req, res);
      } catch (error) {
        writeJson(res, 500, { ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) });
      }
    },
  }));
}

//#endregion
//#region 工具

function makeTimeoutController(exec, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const forward = () => controller.abort();
  if (exec && exec.signal && typeof exec.signal.addEventListener === "function") {
    if (exec.signal.aborted) controller.abort();
    else exec.signal.addEventListener("abort", forward, { once: true });
  }
  const dispose = () => {
    clearTimeout(timer);
    if (exec && exec.signal && typeof exec.signal.removeEventListener === "function") {
      exec.signal.removeEventListener("abort", forward);
    }
  };
  return { controller, dispose, get timedOut() { return timedOut; } };
}

/** 读工作区附件：相对路径按会话 cwd 解析，失败的文件作为 error 条目传下去。 */
async function readAttachments(files, cwd) {
  const list = Array.isArray(files) ? files.filter((item) => typeof item === "string" && item.trim()).slice(0, MAX_FILES) : [];
  const out = [];
  for (const raw of list) {
    const target = isAbsolute(raw) ? raw : resolvePath(cwd, raw);
    try {
      const content = await readFile(target, "utf8");
      out.push({ path: raw, content: content.slice(0, MAX_FILE_CHARS) });
    } catch (error) {
      out.push({ path: raw, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}

function buildListTool({ current }) {
  return defineTool({
    name: "other_agents_list",
    description:
      "List the configured external collaboration agents: their id, what each one is good at (description/tags/modes), model, endpoint and whether a key is configured. Call this when you need a second-opinion reviewer/tester/discussant and are unsure which agent fits, or before other_agents_consult to choose an agentId.",
    parameters: LIST_TOOL_PARAMETERS,
    output: {
      schema: LIST_TOOL_OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: "text", text: renderListText(value) }];
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const cfg = current();
      const includeDisabled = args?.includeDisabled === true;
      const agents = cfg.agents
        .filter((agent) => includeDisabled || agent.enabled !== false)
        .map((agent) => ({
          id: agent.id,
          displayName: agent.displayName,
          description: agent.description,
          tags: [...agent.tags],
          modes: [...agent.modes],
          model: agent.model,
          endpoint: agent.endpoint,
          enabled: agent.enabled,
          isDefault: agent.id === cfg.defaultAgentId,
          hasKey: Boolean(agent.apiKey || agent.apiKeyEnv),
          timeoutMs: agent.timeoutMs > 0 ? agent.timeoutMs : cfg.timeoutMs,
        }));
      return {
        ok: agents.length > 0,
        agents,
        defaultAgentId: cfg.defaultAgentId,
        note:
          agents.length === 0
            ? "没有任何可用 agent：请在 设置 → 插件 → other-agents 添加端点与 key。"
            : "调用 other_agents_consult 时用 agentId 指定它；省略 agentId 则按 mode/描述自动挑。",
      };
    },
  });
}

function buildConsultTool({ current, threads, busy, log, timeoutMs }) {
  return defineTool({
    name: "other_agents_consult",
    description:
      "Hand a task to an external collaboration agent that runs on its own machine with its own tools (terminal, web, document processing), and get its answer back. Use it when the user asks for another agent to review code, review a design, check an implementation, provide a second-perspective test plan, or discuss a question. The remote agent does not see this conversation, so `question` must be self-contained: goal + known facts + what you want back. Pass large material as workspace file paths in `files`. Reuse the returned threadId to continue the same discussion.",
    parameters: CONSULT_TOOL_PARAMETERS,
    timeoutMs,
    output: {
      schema: CONSULT_TOOL_OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: "text", text: renderConsultText(value) }];
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const started = Date.now();
      const cfg = current();
      if (!cfg.enabled) {
        return {
          ok: false,
          agentId: "",
          displayName: "",
          mode: cleanString(args?.mode, 32) || "discuss",
          pickedReason: "",
          answer: "",
          error: "other-agents 插件当前已停用（设置 → 插件 → other-agents）。",
          elapsedMs: 0,
          threadId: "",
          usage: { input: 0, output: 0, total: 0 },
          contextChars: 0,
          filesIncluded: [],
          truncated: false,
        };
      }

      const mode = MODES.includes(args?.mode) ? args.mode : "discuss";
      const picked = pickAgent(cfg, {
        agentId: args?.agentId,
        mode,
        question: args?.question,
        context: args?.context,
      });
      const agent = picked.agent;
      const base = {
        ok: false,
        agentId: agent?.id ?? "",
        displayName: agent?.displayName ?? "",
        mode,
        pickedReason: picked.reason,
        answer: "",
        error: "",
        elapsedMs: 0,
        threadId: "",
        remoteSessionId: "",
        historyMessages: 0,
        streamed: false,
        keepalives: 0,
        liveLog: "",
        usage: { input: 0, output: 0, total: 0 },
        contextChars: 0,
        filesIncluded: [],
        truncated: false,
      };
      if (!agent) {
        return { ...base, error: "没有可用的外部 agent（先检查插件设置里的档案与 enabled）。", elapsedMs: Date.now() - started };
      }

      const sessionId =
        exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id ?? exec?.session?.id ?? "default";
      const cwd = exec?.agent?.session?.header?.cwd ?? process.cwd();
      const threadId = cleanString(args?.threadId, 120) || makeThreadKey(sessionId, agent.id);
      if (busy.has(threadId)) {
        return { ...base, threadId, error: "该讨论线程已有一次调用在飞，等它结束后再用同一个 threadId 继续。", elapsedMs: Date.now() - started };
      }
      busy.add(threadId);
      let live = null;
      try {
        const reset = args?.newThread === true;
        const stored = reset ? undefined : threads.get(threadId);
        const previous = stored?.messages ?? [];
        const attachments = await readAttachments(args?.files, cwd);
        const packed = buildUserMessage({
          mode,
          question: args?.question,
          context: args?.context,
          files: attachments,
          maxContextChars: cfg.maxContextChars,
        });

        // 远端会话：threadId → 稳定的远端 session id（重启后同 threadId 仍能接上同一个远端会话）。
        // newThread 会给一个全新的远端会话，无法与旧会话续上。
        const historyMode = resolveHistoryMode(agent);
        const useSession = Boolean(agent.sessionHeader) && historyMode === "session";
        const remoteSessionId = useSession
          ? reset
            ? freshRemoteSessionId()
            : stored?.remoteSessionId || remoteSessionIdFor(threadId)
          : "";

        const systemMessages = agent.systemPrompt ? [{ role: "system", content: agent.systemPrompt }] : [];
        // session 模式：只发本轮新消息，历史由远端会话持有（否则会在远端会话里重复累积）
        // full 模式：每轮重发本地历史
        // 实时日志（另开终端 tail -f 可看）：连接状态 / 远端增量正文 / keepalive / 远端工具进度
        if (cfg.liveLog) {
          live = createLiveLog({
            filePath: cfg.liveLogPath || defaultLiveLogPath(),
            tag: `${agent.id}/${fnv1aHex(threadId).slice(0, 8)}`,
            endpoint: agent.endpoint,
            question: packed.text,
          });
          if (live.path) base.liveLog = prettyPath(live.path);
          live.event(`模式 ${mode} · ${useSession ? `会话 session(${remoteSessionId})` : "无会话（重发本地历史）"} · 本地历史 ${previous.length} 条 · 上下文 ${packed.usedChars} 字`);
        }

        const messagesForSession = [...systemMessages, { role: "user", content: packed.text }];
        const messagesWithHistory = [...systemMessages, ...previous, { role: "user", content: packed.text }];
        let historyMessages = useSession ? 0 : previous.length;

        const timeoutMs = agent.timeoutMs > 0 ? agent.timeoutMs : cfg.timeoutMs;
        // 默认走 SSE：远端在生成/跑工具期间会持续推 content / keepalive，请求不会长时间无数据；
        // 非流式则要等整段生成结束才回头部，会被底层 300s 默认超时掐断。
        const wantStream = agent.streamMode !== "off";

        let sentMessages = [];
        let sentSid = "";
        let loggedLen = 0;
        let loggedKeep = 0;
        let loggedTools = 0;
        let loggedStart = false;
        async function send(messages, sessionId, streamEnabled) {
          sentMessages = messages;
          sentSid = sessionId || "";
          loggedLen = 0;
          loggedKeep = 0;
          loggedTools = 0;
          loggedStart = false;
          live?.event(`→ 请求（${streamEnabled ? "SSE" : "非流式"}${sessionId ? `，会话 ${sessionId}` : ""}）`);
          const request = buildRequest(agent, messages, sessionId, { stream: streamEnabled });
          const sseState = streamEnabled ? createSseState() : undefined;
          const result = await httpPostJson({
            url: request.url,
            headers: request.headers,
            body: JSON.stringify(request.body),
            timeoutMs,
            signal: exec?.signal,
            onLine: sseState
              ? (line) => {
                  applySseLine(sseState, line);
                  if (!live) return;
                  if (sseState.answer.length > loggedLen) {
                    if (!loggedStart) {
                      live.event("── 远端开始输出（正文如下，原样）");
                      loggedStart = true;
                    }
                    live.delta(sseState.answer.slice(loggedLen));
                    loggedLen = sseState.answer.length;
                  }
                  if (sseState.keepalives > loggedKeep) {
                    live.event(`keepalive ×${sseState.keepalives}`);
                    loggedKeep = sseState.keepalives;
                  }
                  if (sseState.toolEvents > loggedTools) {
                    live.event(`远端工具进度 #${sseState.toolEvents}${sseState.eventName ? ` (${sseState.eventName})` : ""}`);
                    loggedTools = sseState.toolEvents;
                  }
                }
              : undefined,
          });
          let parsedBody;
          if (!String(result.contentType || "").includes("text/event-stream")) {
            try {
              parsedBody = JSON.parse(result.bodyText);
            } catch {
              parsedBody = undefined;
            }
          }
          return { ...result, body: parsedBody, sse: sseState };
        }

        let attempt = await send(useSession ? messagesForSession : messagesWithHistory, useSession ? remoteSessionId : undefined, wantStream);
        if (attempt.transportError) {
          live?.event(`传输失败 ${attempt.errorCode || ""} ${attempt.transportError} · 已收 ${attempt.bytes || 0}B`);
        }
        let usedSessionId = useSession ? remoteSessionId : "";
        let sessionFallback = false;
        let streamFallback = false;
        const attemptText = String(attempt.bodyText || "");

        // 会话头不被支持/会话失效时，退回无状态：不带 header + 重发本地历史
        const sessionBroken =
          useSession &&
          !attempt.transportError &&
          (attempt.status === 404 ||
            attempt.status === 410 ||
            (/session/i.test(attemptText) && [400, 409, 422, 500].includes(attempt.status)));
        if (sessionBroken) {
          sessionFallback = true;
          live?.event(`远端不认会话头（HTTP ${attempt.status}），退回无状态并重发本地历史`);
          usedSessionId = "";
          historyMessages = previous.length;
          attempt = await send(messagesWithHistory, undefined, wantStream);
        }

        // 远端不认识 stream:true 时，退回一次性响应再试一次
        const bodyNow = String(attempt.bodyText || "");
        const streamRejected =
          wantStream &&
          !attempt.transportError &&
          [400, 404, 422, 500, 501].includes(attempt.status) &&
          /stream|sse|unsupported|not support/i.test(bodyNow);
        if (streamRejected) {
          streamFallback = true;
          live?.event(`远端拒绝 stream:true（HTTP ${attempt.status}），退回非流式重试`);
          attempt = await send(sentMessages, sentSid, false);
        }

        const { status, transportError } = attempt;
        const sseStats = attempt.sse
          ? `（远端已推送 ${attempt.sse.events} 个事件 / ${attempt.sse.keepalives} 次保活${attempt.sse.answer ? `，收到 ${attempt.sse.answer.length} 字正文` : ""}）`
          : "";
        if (transportError) {
          let message;
          if (attempt.timedOut) message = `调用超时（${(timeoutMs / 1000).toFixed(0)}s）：agent ${agent.id} 没在期限内返回${sseStats}。可以缩小 brief、或调大该 agent 的 timeoutMs 后重试。`;
          else if (attempt.aborted) message = "调用被取消。";
          else message = `网络/连接失败：${attempt.errorCode || ""} ${transportError}${sseStats}（端点 ${agent.endpoint}；也请确认远端 agent 的上游模型没有停）。`;
          live?.event(`失败：${message}`);
          live?.close(`结束 · 失败 · ${((Date.now() - started) / 1000).toFixed(1)}s`);
          return {
            ...base,
            threadId,
            error: message,
            elapsedMs: Date.now() - started,
            contextChars: packed.usedChars,
            filesIncluded: packed.filesIncluded,
            truncated: packed.truncated,
          };
        }

        const isSse = attempt.sse !== undefined && String(attempt.contentType || "").includes("text/event-stream");
        const parsed = isSse ? finalizeSse(attempt.sse) : parseCompletion(status, attempt.bodyText, attempt.body);
        if (!parsed.ok) {
          const partial = attempt.sse && attempt.sse.answer ? `（远端已输出 ${attempt.sse.answer.length} 字后中断）` : "";
          live?.event(`失败：${parsed.error}${partial}`);
          live?.close(`结束 · 失败 · ${((Date.now() - started) / 1000).toFixed(1)}s`);
          return {
            ...base,
            threadId,
            error: `${parsed.error}${partial}`,
            elapsedMs: Date.now() - started,
            remoteSessionId: usedSessionId,
            historyMessages,
            usage: parsed.usage,
            contextChars: packed.usedChars,
            filesIncluded: packed.filesIncluded,
            truncated: packed.truncated,
          };
        }
        if (!isSse && parsed.answer) {
          live?.event("── 远端返回（非流式，正文如下）");
          live?.delta(parsed.answer);
        }
        if (sessionFallback) {
          log.warn?.(`other-agents: agent ${agent.id} 不接受会话头 ${agent.sessionHeader}（HTTP ${status}），已退回无状态模式并重发本地历史`);
        }
        if (streamFallback) {
          log.warn?.(`other-agents: agent ${agent.id} 不接受 stream:true（HTTP ${status}），已退回非流式`);
        }

        threads.set(threadId, {
          messages: appendThread(previous, packed.text, parsed.answer),
          remoteSessionId: usedSessionId || remoteSessionId,
          updatedAt: Date.now(),
        });
        // 线程表兜底清理：最多 MAX_THREADS 条，过期 2 小时
        const now = Date.now();
        for (const [key, entry] of threads) {
          if (now - entry.updatedAt > THREAD_TTL_MS) threads.delete(key);
        }
        while (threads.size > MAX_THREADS) {
          const oldest = [...threads.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
          if (!oldest) break;
          threads.delete(oldest[0]);
        }

        log.debug?.(`other-agents: consult ${agent.id} (${mode}) ok in ${Date.now() - started}ms`);
        live?.event(`完成 · HTTP ${status} · 流式=${isSse} · 正文 ${parsed.answer.length} 字 · tokens=${parsed.usage.total || 0} · 保活 ${attempt.sse ? attempt.sse.keepalives : 0} 次`);
        live?.close(`结束 · ok · ${((Date.now() - started) / 1000).toFixed(1)}s`);
        return {
          ok: true,
          agentId: agent.id,
          displayName: agent.displayName,
          mode,
          pickedReason: picked.reason,
          answer: parsed.answer,
          error: "",
          elapsedMs: Date.now() - started,
          threadId,
          remoteSessionId: usedSessionId,
          historyMessages,
          streamed: Boolean(isSse),
          keepalives: attempt.sse ? attempt.sse.keepalives : 0,
          liveLog: base.liveLog,
          usage: parsed.usage,
          contextChars: packed.usedChars,
          filesIncluded: packed.filesIncluded,
          truncated: packed.truncated,
        };
      } finally {
        live?.close();
        busy.delete(threadId);
      }
    },
  });
}

//#endregion
//#region 插件

const AgentSchema = z.object({
  id: z.string().default(""),
  displayName: z.string().default(""),
  endpoint: z.string().default(""),
  apiKey: z.string().default(""),
  apiKeyEnv: z.string().default(""),
  model: z.string().default(""),
  apiPath: z.string().default("/chat/completions"),
  description: z.string().default(""),
  tags: z.array(z.string()).default([]),
  modes: z.array(z.string()).default([]),
  timeoutMs: z.number().default(0),
  sessionHeader: z.string().default(""),
  historyMode: z.string().default(""),
  streamMode: z.string().default("auto"),
  systemPrompt: z.string().default(""),
  enabled: z.boolean().default(true),
});

const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  guidanceMode: z.string().default("compact").volatile(),
  defaultAgentId: z.string().default("").volatile(),
  maxContextChars: z.number().default(120000).volatile(),
  timeoutMs: z.number().default(1800000).volatile(),
  liveLog: z.boolean().default(true).volatile(),
  liveLogPath: z.string().default("").volatile(),
  agents: z.array(AgentSchema).default([]).volatile(),
});

function apply(ctx, config) {
  const current = () => normalizeConfig(resolveConfig(config));
  const logger = ctx.logger;
  const threads = new Map(); // threadId -> { messages, updatedAt }
  const busy = new Set();

  // 工具级超时预算：取全局与各 agent 的最大值再加一点余量。
  const toolTimeoutMs = () => {
    const cfg = current();
    const perAgent = cfg.agents.map((agent) => agent.timeoutMs).filter((value) => value > 0);
    return Math.max(cfg.timeoutMs, ...perAgent, 60_000) + TOOL_TIMEOUT_SLACK_MS;
  };

  let refreshPrompt = null;
  let refreshTools = null;
  const refresh = () => {
    if (typeof refreshPrompt === "function") refreshPrompt();
    if (typeof refreshTools === "function") refreshTools();
  };

  // 配置由设置文档托管，不允许宿主自动回写。
  ctx.inject(["settings"], (sctx) => {
    sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber));
    sctx.on("settings/document-updated", (namespace) => {
      if (String(namespace) === NS) refresh();
    });
  });

  // 设置页桥
  ctx.inject(["webServer", "settings"], (sctx) => {
    const myDescriptor = () =>
      sctx.settings.describe({ redactSecrets: true }).find((candidate) => String(candidate.ns) === NS);

    const describeValue = () => {
      const descriptor = myDescriptor();
      return {
        ok: true,
        value: {
          ns: NS,
          version: PLUGIN_VERSION,
          revision: descriptor ? descriptor.revision : undefined,
          config: publicConfig(current()),
        },
      };
    };

    sctx.effect(() => {
      const routes = makeBridgeRoutes([
        {
          path: `${BRIDGE_PREFIX}/describe`,
          handler: async (_req, res) => writeJson(res, 200, describeValue()),
        },
        {
          path: `${BRIDGE_PREFIX}/save`,
          handler: async (req, res) => {
            const body = await readJsonBody(req);
            if (body === undefined) {
              writeJson(res, 400, { ok: false, code: "bad-request", message: "malformed JSON body" });
              return;
            }
            if (!Array.isArray(body.agents)) {
              writeJson(res, 400, { ok: false, code: "bad-request", message: "agents 必须是数组" });
              return;
            }
            // 用归一化结果校验：残缺档案（缺 endpoint/model）不允许静默丢弃
            const previous = current().agents;
            const merged = mergeAgentSecrets(body.agents, previous);
            const normalized = normalizeConfig({ ...current(), ...body, agents: merged }).agents;
            if (normalized.length !== body.agents.length) {
              writeJson(res, 400, {
                ok: false,
                code: "invalid-agents",
                message: "有 agent 缺少 endpoint 或 model（或 id 重复），请补齐后重试",
              });
              return;
            }
            const ops = [
              { op: "set", path: ["enabled"], value: body.enabled !== false },
              {
                op: "set",
                path: ["guidanceMode"],
                value: ["off", "compact", "detailed"].includes(body.guidanceMode) ? body.guidanceMode : "compact",
              },
              { op: "set", path: ["defaultAgentId"], value: cleanString(body.defaultAgentId, 64) },
              { op: "set", path: ["maxContextChars"], value: clampNumber(body.maxContextChars, 2000, 400000) ?? 120000 },
              { op: "set", path: ["timeoutMs"], value: clampNumber(body.timeoutMs, 5000, 3600000) ?? 1800000 },
              { op: "set", path: ["agents"], value: normalized },
            ];
            const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : undefined;
            try {
              await sctx.settings.mutate(NS, ops, expectedRevision);
            } catch (error) {
              if (error instanceof SettingsConflictError) {
                writeJson(res, 409, { ok: false, code: "settings-conflict", message: error.message });
                return;
              }
              writeJson(res, 500, { ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) });
              return;
            }
            refresh();
            writeJson(res, 200, describeValue());
          },
        },
        {
          path: `${BRIDGE_PREFIX}/test`,
          handler: async (req, res) => {
            const body = (await readJsonBody(req)) ?? {};
            const agent = findAgent(current(), body.agentId);
            if (!agent) {
              writeJson(res, 404, { ok: false, code: "agent-not-found", message: `找不到 agent：${body.agentId ?? ""}` });
              return;
            }
            const started = Date.now();
            const url = `${agentBaseUrl(agent)}/models`;
            const headers = { accept: "application/json" };
            const key = agent.apiKeyEnv ? process.env[agent.apiKeyEnv] || "" : agent.apiKey;
            if (key) headers.authorization = `Bearer ${key}`;
            const timeout = makeTimeoutController(undefined, 15_000);
            try {
              const response = await fetch(url, { headers, signal: timeout.controller.signal });
              const text = await response.text();
              let models = [];
              try {
                const parsed = JSON.parse(text);
                if (Array.isArray(parsed?.data)) models = parsed.data.map((item) => item?.id).filter((id) => typeof id === "string");
              } catch {
                models = [];
              }
              const ok = response.ok && models.length > 0;
              writeJson(res, 200, {
                ok,
                value: {
                  reachable: response.ok,
                  status: response.status,
                  latencyMs: Date.now() - started,
                  models,
                  keyPreview: maskSecret(key),
                  message: ok
                    ? `端点可达，模型：${models.join(", ")}`
                    : `端点可达（HTTP ${response.status}）但模型列表为空或不可解析；请确认路径与 key`,
                },
              });
            } catch (error) {
              const message = timeout.timedOut
                ? `连接超时（15s）：${url}`
                : `连接失败：${error instanceof Error ? error.message : String(error)}（${url}）`;
              writeJson(res, 200, { ok: false, value: { reachable: false, latencyMs: Date.now() - started, models: [], message } });
            } finally {
              timeout.dispose();
            }
          },
        },
      ]);
      const disposers = routes.map((route) => sctx.webServer.register(route));
      return () => {
        for (const dispose of disposers) dispose();
      };
    }, "other-agents: settings bridge");
  });

  // 系统提示词：让主会话知道「有外部 agent 可用」
  ctx.inject(["systemPrompt"], (sctx) => {
    let disposeSection = null;
    refreshPrompt = () => {
      if (disposeSection) {
        disposeSection();
        disposeSection = null;
      }
      const text = buildPromptSection({ config: current() });
      if (text) {
        disposeSection = sctx.systemPrompt.section({ name: "other-agents:roster", order: 520, text });
      }
    };
    sctx.effect(() => {
      refreshPrompt();
      return () => {
        if (disposeSection) {
          disposeSection();
          disposeSection = null;
        }
      };
    }, "other-agents: dynamic roster prompt");
  });

  // 工具
  ctx.inject(["tools"], (sctx) => {
    const disposers = [];
    refreshTools = () => {
      while (disposers.length > 0) {
        const dispose = disposers.pop();
        try {
          dispose?.();
        } catch {
          // 卸载失败不影响重新注册
        }
      }
      if (!current().enabled) return;
      try {
        disposers.push(sctx.tools.register(buildListTool({ current })));
        disposers.push(
          sctx.tools.register(buildConsultTool({ current, threads, busy, log: logger, timeoutMs: toolTimeoutMs() })),
        );
      } catch (error) {
        logger.warn(
          `other-agents: 工具注册失败（${error instanceof Error ? error.message : String(error)}）——请检查宿主 dsh-tools 版本`,
        );
      }
    };
    sctx.effect(() => {
      refreshTools();
      return () => {
        while (disposers.length > 0) {
          const dispose = disposers.pop();
          try {
            dispose?.();
          } catch {
            // ignore
          }
        }
      };
    }, "other-agents: tools");
  });

  logger.info(
    `other-agents: ready (${PLUGIN_VERSION}) — ${current().agents.length} 个 agent；在 设置 → 插件 → other-agents 维护端点与 key`,
  );
}

export { Config, apply, PLUGIN_VERSION, NS, BRIDGE_PREFIX };
