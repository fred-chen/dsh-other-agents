// dsh-other-agents — 浏览器端设置页
//
// 无构建步骤：由宿主 __ModuleLoader__ 加载，工厂函数里只 require("react")，
// 通过 plugins.row.config slot 渲染 设置 → 插件 → other-agents 的配置卡片。
//
// 桥接契约（宿主 lib/index.js）：
//   POST /api/dsh-other-agents/describe  -> { ok:true, value:{ ns, version, revision?, config } }
//   POST /api/dsh-other-agents/save      -> 200 { ok:true, value:同 describe } | { ok:false, code, message }
//   POST /api/dsh-other-agents/test      -> { ok:boolean, value:{ reachable,status,latencyMs,models[],keyPreview,message } }
//
// describe 里永远没有 apiKey 明文，只有 hasKey / keyHint；保存时 apiKey 留空 = 沿用旧 key。

window.__ModuleLoader__.load({
  id: "dsh-other-agents",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const react = require("react");
    const createElement = react.createElement;
    const { useState, useEffect, useCallback } = react;

    const BRIDGE_PREFIX = "/api/dsh-other-agents";

    const GUIDANCE_OPTIONS = [
      { value: "off", label: "off — 不注入提示词（工具仍可用）" },
      { value: "compact", label: "compact — 注入 agent 名单 + 使用规则" },
      { value: "detailed", label: "detailed — 名单 + 使用规则 + 协作说明" },
    ];
    const GUIDANCE_VALUES = ["off", "compact", "detailed"];

    const MODES = [
      { value: "discuss", label: "讨论" },
      { value: "review-code", label: "代码 review" },
      { value: "review-design", label: "设计评审" },
      { value: "review-impl", label: "实现核查" },
      { value: "test", label: "测试" },
    ];
    const MODE_VALUES = MODES.map((mode) => mode.value);

    const HISTORY_OPTIONS = [
      { value: "session", label: "session — 只发新消息（历史由远端会话持有）" },
      { value: "full", label: "full — 每轮重发本地历史" },
    ];
    const HISTORY_VALUES = ["session", "full"];

    const STREAM_OPTIONS = [
      { value: "auto", label: "auto — 优先 SSE 流式（推荐）" },
      { value: "off", label: "off — 一次性等完整响应" },
    ];
    const STREAM_VALUES = ["auto", "off"];

    const DEFAULT_MAX_CONTEXT_CHARS = 120000;
    const DEFAULT_TIMEOUT_MS = 1800000;
    const MIN_MAX_CONTEXT_CHARS = 2000;
    const MAX_MAX_CONTEXT_CHARS = 400000;
    const MIN_TIMEOUT_MS = 5000;
    const MAX_TIMEOUT_MS = 3600000;

    //#region css
    const css = [
      ".doag-page{display:flex;flex-direction:column;gap:16px;color:inherit;font-size:14px;line-height:1.5}",
      ".doag-card{border:1px solid rgba(0,0,0,.08);border-radius:12px;background:rgba(255,255,255,.72);padding:14px 16px;display:flex;flex-direction:column;gap:10px}",
      "@media (prefers-color-scheme: dark){.doag-card{background:rgba(30,30,32,.7);border-color:rgba(255,255,255,.08)}}",
      ".doag-title{font-weight:600;font-size:14px;margin:0}",
      ".doag-hint{color:#6e6e73;font-size:12px;margin:0}",
      "@media (prefers-color-scheme: dark){.doag-hint{color:#a1a1a6}}",
      ".doag-warn{color:#b45309;font-size:12px;margin:0}",
      "@media (prefers-color-scheme: dark){.doag-warn{color:#f59e0b}}",
      ".doag-error{color:#dc2626;font-size:12px;margin:0;white-space:pre-wrap;word-break:break-word}",
      "@media (prefers-color-scheme: dark){.doag-error{color:#f87171}}",
      ".doag-ok{color:#16a34a;font-size:12px;margin:0}",
      "@media (prefers-color-scheme: dark){.doag-ok{color:#4ade80}}",
      ".doag-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
      ".doag-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px}",
      ".doag-field{display:flex;flex-direction:column;gap:4px;min-width:0}",
      ".doag-fieldWide{grid-column:1 / -1}",
      ".doag-label{font-size:12px;font-weight:500;display:flex;align-items:center;gap:6px}",
      ".doag-input,.doag-select,.doag-textarea{border:1px solid rgba(0,0,0,.12);border-radius:8px;padding:6px 10px;font:inherit;font-size:13px;color:inherit;background:rgba(0,0,0,.03);width:100%;box-sizing:border-box}",
      ".doag-textarea{min-height:80px;resize:vertical}",
      "@media (prefers-color-scheme: dark){.doag-input,.doag-select,.doag-textarea{border-color:rgba(255,255,255,.12);background:rgba(255,255,255,.05)}}",
      ".doag-input:focus-visible,.doag-select:focus-visible,.doag-textarea:focus-visible{outline:none;border-color:#0071e3}",
      ".doag-btn{border:1px solid rgba(0,0,0,.14);border-radius:8px;padding:6px 14px;font:inherit;font-size:13px;cursor:pointer;background:transparent;color:inherit}",
      ".doag-btn:hover:not(:disabled){background:rgba(0,0,0,.05)}",
      "@media (prefers-color-scheme: dark){.doag-btn:hover:not(:disabled){background:rgba(255,255,255,.07)}}",
      ".doag-btnPrimary{background:#0071e3;border-color:#0071e3;color:#fff}",
      ".doag-btnPrimary:hover:not(:disabled){background:#0a84ff}",
      ".doag-btnDanger{color:#dc2626}",
      "@media (prefers-color-scheme: dark){.doag-btnDanger{color:#f87171}}",
      ".doag-btn:disabled{opacity:.5;cursor:default}",
      ".doag-agent{border:1px solid rgba(0,0,0,.08);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:10px}",
      "@media (prefers-color-scheme: dark){.doag-agent{border-color:rgba(255,255,255,.1)}}",
      ".doag-agentOff{border-style:dashed;opacity:.85}",
      ".doag-agentHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".doag-chip{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(0,113,227,.12);color:#0071e3;white-space:nowrap}",
      "@media (prefers-color-scheme: dark){.doag-chip{color:#64a7ff}}",
      ".doag-badge{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(245,158,11,.15);color:#b45309;white-space:nowrap}",
      "@media (prefers-color-scheme: dark){.doag-badge{color:#f59e0b}}",
      ".doag-checks{display:flex;gap:14px;flex-wrap:wrap;padding-top:2px}",
      ".doag-check{display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer}",
      ".doag-toggle{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}",
      ".doag-result{border:1px dashed rgba(0,0,0,.15);border-radius:10px;padding:10px 12px;font-size:13px;white-space:pre-wrap;word-break:break-word}",
      "@media (prefers-color-scheme: dark){.doag-result{border-color:rgba(255,255,255,.18)}}",
      ".doag-details{border-top:1px dashed rgba(0,0,0,.1);padding-top:8px}",
      "@media (prefers-color-scheme: dark){.doag-details{border-top-color:rgba(255,255,255,.12)}}",
      ".doag-details summary{cursor:pointer;font-size:12px;color:#6e6e73;margin-bottom:8px}",
      "@media (prefers-color-scheme: dark){.doag-details summary{color:#a1a1a6}}",
      ".doag-empty{color:#6e6e73;font-size:13px;font-style:italic;margin:0}",
      ".doag-testHint{color:#6e6e73;font-size:11px;margin:0}",
      ".doag-testHint:empty{display:none}",
      "@media (prefers-color-scheme: dark){.doag-testHint{color:#8e8e93}}",
      ".doag-keybox{font-size:11px;color:#6e6e73;word-break:break-word}",
      "@media (prefers-color-scheme: dark){.doag-keybox{color:#a1a1a6}}",
    ];
    (function injectCss() {
      if (typeof document === "undefined") return;
      if (document.getElementById("doag-styles")) return;
      const style = document.createElement("style");
      style.id = "doag-styles";
      style.textContent = css.join("\n");
      document.head.appendChild(style);
    })();
    //#endregion

    //#region 桥接
    /**
     * 统一桥接调用：网络失败 / 非 2xx / 非 JSON 响应都转成 { ok:false, code, message }。
     * 非 2xx 时优先保留宿主 body.code（如 settings-conflict），便于页面识别冲突。
     */
    async function bridgeCall(path, payload) {
      let response;
      try {
        response = await fetch(`${BRIDGE_PREFIX}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload ?? {}),
        });
      } catch (error) {
        return {
          ok: false,
          code: "network",
          message: "无法连接宿主接口：" + (error && error.message ? error.message : String(error)),
        };
      }
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (!response.ok) {
        const code = body && typeof body.code === "string" ? body.code : "http-" + response.status;
        const detail = body && (body.message || body.error);
        return { ok: false, code, message: `接口返回 ${response.status}${detail ? "：" + detail : ""}` };
      }
      if (body === null || typeof body !== "object") {
        return {
          ok: false,
          code: "bad-response",
          message: "接口返回了无法解析的内容（宿主插件版本可能与页面不一致，请刷新后重试）",
        };
      }
      return body;
    }
    const bridgeDescribe = () => bridgeCall("/describe", {});
    const bridgeSave = (payload) => bridgeCall("/save", payload);
    const bridgeTest = (payload) => bridgeCall("/test", payload);
    //#endregion

    //#region 工具函数
    function trimText(value) {
      return typeof value === "string" ? value.trim() : "";
    }

    function intOr(value, fallback) {
      const num = Number(value);
      return Number.isFinite(num) ? Math.round(num) : fallback;
    }

    function clampInt(value, min, max, fallback) {
      return Math.min(Math.max(intOr(value, fallback), min), max);
    }

    function newAgentId(agents) {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const candidate = "agent-" + Math.random().toString(36).slice(2, 8);
        if (!(agents || []).some((agent) => agent.id === candidate)) return candidate;
      }
      return "agent-" + Date.now().toString(36);
    }

    /** 逗号分隔的标签文本 -> 去重后的数组（与宿主 normalizeTags 的限制对齐：最多 24 个、每个 32 字符）。 */
    function parseTags(text) {
      const out = [];
      const seen = new Set();
      for (const raw of String(text || "").split(/[,，、]/)) {
        const tag = raw.trim().slice(0, 32);
        if (!tag) continue;
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
        if (out.length >= 24) break;
      }
      return out;
    }

    function toggleValue(list, value, checked) {
      const current = Array.isArray(list) ? list : [];
      if (checked) return current.includes(value) ? current : current.concat([value]);
      return current.filter((item) => item !== value);
    }

    function knownModes(list) {
      const out = [];
      for (const item of Array.isArray(list) ? list : []) {
        if (MODE_VALUES.includes(item) && !out.includes(item)) out.push(item);
      }
      return out;
    }

    /** describe 的 config -> 可编辑草稿（apiKey 永远从空白开始；apiKeyEnv 只是变量名，会回显）。 */
    function toDraftAgent(agent) {
      const source = agent && typeof agent === "object" ? agent : {};
      const id = typeof source.id === "string" ? source.id : "";
      return {
        id,
        originalId: id,
        displayName: typeof source.displayName === "string" ? source.displayName : "",
        endpoint: typeof source.endpoint === "string" ? source.endpoint : "",
        model: typeof source.model === "string" ? source.model : "",
        apiKey: "",
        apiKeyEnv: typeof source.apiKeyEnv === "string" ? source.apiKeyEnv : "",
        sessionHeader: typeof source.sessionHeader === "string" ? source.sessionHeader : "",
        historyMode: typeof source.historyMode === "string" ? source.historyMode : "",
        streamMode: STREAM_VALUES.includes(source.streamMode) ? source.streamMode : "auto",
        apiPath: typeof source.apiPath === "string" ? source.apiPath : "/chat/completions",
        description: typeof source.description === "string" ? source.description : "",
        tagsText: Array.isArray(source.tags) ? source.tags.join(", ") : "",
        modes: knownModes(source.modes),
        timeoutMs: Number.isFinite(source.timeoutMs) ? source.timeoutMs : 0,
        systemPrompt: typeof source.systemPrompt === "string" ? source.systemPrompt : "",
        enabled: source.enabled !== false,
        hasKey: Boolean(source.hasKey),
        keyHint: typeof source.keyHint === "string" && source.keyHint ? source.keyHint : "未配置",
      };
    }

    function makeBlankAgent(agents) {
      return {
        id: newAgentId(agents),
        originalId: "",
        displayName: "",
        endpoint: "",
        model: "",
        apiKey: "",
        apiKeyEnv: "",
        sessionHeader: "",
        historyMode: "",
        streamMode: "auto",
        apiPath: "/chat/completions",
        description: "",
        tagsText: "",
        modes: [],
        timeoutMs: 0,
        systemPrompt: "",
        enabled: true,
        hasKey: false,
        keyHint: "未配置",
      };
    }

    function configToDraft(config) {
      const source = config && typeof config === "object" ? config : {};
      return {
        enabled: source.enabled !== false,
        guidanceMode: GUIDANCE_VALUES.includes(source.guidanceMode) ? source.guidanceMode : "compact",
        defaultAgentId: typeof source.defaultAgentId === "string" ? source.defaultAgentId : "",
        maxContextChars: Number.isFinite(source.maxContextChars) ? source.maxContextChars : DEFAULT_MAX_CONTEXT_CHARS,
        timeoutMs: Number.isFinite(source.timeoutMs) ? source.timeoutMs : DEFAULT_TIMEOUT_MS,
        agents: (Array.isArray(source.agents) ? source.agents : []).map(toDraftAgent),
      };
    }

    /** 草稿 -> save body 里的 agent 项（只发契约字段；apiKey 留空时省略，宿主会沿用旧值）。 */
    function agentToPayload(agent) {
      const payload = {
        id: trimText(agent.id),
        displayName: trimText(agent.displayName),
        endpoint: trimText(agent.endpoint).replace(/\/+$/, ""),
        apiKeyEnv: trimText(agent.apiKeyEnv),
        model: trimText(agent.model),
        apiPath: trimText(agent.apiPath),
        description: typeof agent.description === "string" ? agent.description : "",
        tags: parseTags(agent.tagsText),
        modes: knownModes(agent.modes),
        timeoutMs: clampInt(agent.timeoutMs, 0, MAX_TIMEOUT_MS, 0),
        sessionHeader: trimText(agent.sessionHeader),
        historyMode: HISTORY_VALUES.includes(agent.historyMode) ? agent.historyMode : "",
        streamMode: STREAM_VALUES.includes(agent.streamMode) ? agent.streamMode : "auto",
        systemPrompt: typeof agent.systemPrompt === "string" ? agent.systemPrompt : "",
        enabled: agent.enabled !== false,
      };
      const apiKey = trimText(agent.apiKey);
      if (apiKey) payload.apiKey = apiKey;
      return payload;
    }

    function buildSavePayload(draft, revision) {
      const payload = {
        enabled: draft.enabled !== false,
        guidanceMode: GUIDANCE_VALUES.includes(draft.guidanceMode) ? draft.guidanceMode : "compact",
        defaultAgentId: trimText(draft.defaultAgentId),
        maxContextChars: clampInt(draft.maxContextChars, MIN_MAX_CONTEXT_CHARS, MAX_MAX_CONTEXT_CHARS, DEFAULT_MAX_CONTEXT_CHARS),
        timeoutMs: clampInt(draft.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
        agents: draft.agents.map(agentToPayload),
      };
      if (typeof revision === "number") payload.expectedRevision = revision;
      return payload;
    }

    /** 保存前在客户端拦住宿主一定会丢弃/搞乱的输入（端点/模型缺失、id 重复等）。 */
    function validateDraft(draft) {
      const issues = [];
      if (!draft || !Array.isArray(draft.agents)) return ["配置数据不完整（agents 不是数组），请重新加载"];

      const seen = new Set();
      const ids = new Set(draft.agents.map((agent) => trimText(agent.id)));
      draft.agents.forEach((agent, index) => {
        const id = trimText(agent.id);
        const label = trimText(agent.displayName) || id || `第 ${index + 1} 个 agent`;
        if (!id) {
          issues.push(`${label}：id 不能为空（工具入参 agentId 用它）`);
        } else if (/\s/.test(id)) {
          issues.push(`${label}：id 不能包含空白字符`);
        } else if (id.length > 64) {
          issues.push(`${label}：id 最长 64 个字符`);
        } else if (seen.has(id)) {
          issues.push(`${label}：id "${id}" 重复，必须唯一`);
        } else {
          seen.add(id);
        }
        const endpoint = trimText(agent.endpoint);
        if (!endpoint) {
          issues.push(`${label}：endpoint 不能为空`);
        } else if (!/^https?:\/\//i.test(endpoint)) {
          issues.push(`${label}：endpoint 需以 http:// 或 https:// 开头`);
        }
        if (!trimText(agent.model)) {
          issues.push(`${label}：model 不能为空`);
        }
      });

      const defaultAgentId = trimText(draft.defaultAgentId);
      if (defaultAgentId && !ids.has(defaultAgentId)) {
        issues.push(`默认 agent id "${defaultAgentId}" 不在当前列表里（改 id 后请重新选择默认 agent）`);
      }
      return issues;
    }
    //#endregion

    //#region 基础控件
    function Field(props) {
      return createElement(
        "label",
        { className: "doag-field" + (props.wide ? " doag-fieldWide" : "") },
        createElement("span", { className: "doag-label" }, props.label),
        props.children,
        props.hint ? createElement("span", { className: "doag-hint" }, props.hint) : null
      );
    }

    function TextInput(props) {
      return createElement("input", {
        className: "doag-input",
        type: props.type || "text",
        value: props.value ?? "",
        placeholder: props.placeholder || "",
        disabled: props.disabled === true,
        onChange: (event) => props.onChange(event.target.value),
      });
    }

    function NumberInput(props) {
      return createElement("input", {
        className: "doag-input",
        type: "number",
        min: props.min ?? 0,
        max: props.max,
        step: 1,
        value: String(props.value ?? 0),
        disabled: props.disabled === true,
        onChange: (event) => {
          const raw = event.target.value;
          if (raw === "") {
            props.onChange(0);
            return;
          }
          const num = Number(raw);
          props.onChange(Number.isFinite(num) ? Math.round(num) : 0);
        },
      });
    }

    function Select(props) {
      return createElement(
        "select",
        {
          className: "doag-select",
          value: props.value ?? "",
          disabled: props.disabled === true,
          onChange: (event) => props.onChange(event.target.value),
        },
        props.placeholder ? createElement("option", { value: "" }, props.placeholder) : null,
        (props.options || []).map((option) =>
          createElement("option", { key: option.value, value: option.value }, option.label)
        )
      );
    }

    function Toggle(props) {
      return createElement(
        "label",
        { className: "doag-toggle" },
        createElement("input", {
          type: "checkbox",
          checked: props.checked === true,
          onChange: (event) => props.onChange(event.target.checked),
        }),
        props.label
      );
    }

    function ModeChecks(props) {
      const current = Array.isArray(props.value) ? props.value : [];
      return createElement(
        "div",
        { className: "doag-checks" },
        MODES.map((mode) =>
          createElement(
            "label",
            { key: mode.value, className: "doag-check" },
            createElement("input", {
              type: "checkbox",
              checked: current.includes(mode.value),
              onChange: (event) => props.onChange(toggleValue(current, mode.value, event.target.checked)),
            }),
            mode.label
          )
        )
      );
    }
    //#endregion

    //#region agent 卡片
    function AgentCard(props) {
      const { agent, index, isDefault, test, globalTimeoutMs, onChange, onRemove, onTest } = props;
      const update = (patch) => onChange(index, patch);
      const isNew = !agent.originalId;
      const idChanged = Boolean(agent.originalId) && trimText(agent.id) !== agent.originalId;
      const testing = Boolean(test && test.testing);
      const hasTypedKey = Boolean(trimText(agent.apiKey));

      let apiKeyHint;
      if (hasTypedKey) apiKeyHint = "保存后替换已保存的 key";
      else if (agent.hasKey) apiKeyHint = "留空 = 沿用已保存的 key（" + agent.keyHint + "）";
      else apiKeyHint = "留空 = 不配置 key（端点无需鉴权时可留空）";

      let idHint = "唯一引用名，工具入参 agentId 用它；建议小写字母/数字/-/_。";
      if (idChanged) idHint = "id 已改动：旧 id 的 key 不会沿用，需要重新填写 apiKey。";

      const testHint = isNew
        ? "新增 agent 保存后才能测试连接。"
        : idChanged
          ? "测试的是已保存的配置（旧 id：" + agent.originalId + "），当前修改需保存后生效。"
          : "测试使用已保存的配置；端点/key 修改需先保存。";

      const resultLines = [];
      if (test && test.result) {
        const value = test.result.value;
        if (test.result.ok) {
          resultLines.push("✅ " + ((value && value.message) || "端点可达"));
        } else {
          resultLines.push("⚠️ " + (test.result.message || (value && value.message) || "测试失败"));
        }
        if (value) {
          const meta = [];
          if (typeof value.status === "number") meta.push("HTTP " + value.status);
          if (typeof value.latencyMs === "number") meta.push(value.latencyMs + "ms");
          if (meta.length > 0) resultLines.push(meta.join(" · "));
          if (Array.isArray(value.models) && value.models.length > 0) {
            const shown = value.models.slice(0, 12).join(", ");
            resultLines.push("模型：" + shown + (value.models.length > 12 ? " …" : ""));
          }
          if (value.keyPreview) resultLines.push("key：" + value.keyPreview);
        }
      }

      return createElement(
        "div",
        { className: "doag-agent" + (agent.enabled === false ? " doag-agentOff" : "") },
        createElement(
          "div",
          { className: "doag-agentHead" },
          createElement(
            "strong",
            null,
            agent.displayName || trimText(agent.id) || `新 agent ${index + 1}`
          ),
          isDefault ? createElement("span", { className: "doag-chip" }, "默认") : null,
          agent.enabled === false ? createElement("span", { className: "doag-chip" }, "已停用") : null,
          isNew ? createElement("span", { className: "doag-badge" }, "新（未保存）") : null,
          idChanged ? createElement("span", { className: "doag-badge" }, "id 已改动") : null,
          createElement("span", { style: { flex: 1 } }),
          createElement(
            "button",
            {
              className: "doag-btn doag-btnDanger",
              type: "button",
              onClick: () => onRemove(index),
            },
            "删除"
          )
        ),
        createElement(
          "div",
          { className: "doag-grid" },
          createElement(
            Field,
            { label: "id", hint: idHint },
            createElement(TextInput, {
              value: agent.id,
              placeholder: "例如 reviewer",
              onChange: (value) => update({ id: value }),
            })
          ),
          createElement(
            Field,
            { label: "显示名称" },
            createElement(TextInput, {
              value: agent.displayName,
              placeholder: "例如 Hermes 评审专家（10.0.1.6）",
              onChange: (value) => update({ displayName: value }),
            })
          ),
          createElement(
            Field,
            { label: "Endpoint（base URL）", hint: "OpenAI 兼容 base URL，插件自己拼 apiPath" },
            createElement(TextInput, {
              value: agent.endpoint,
              placeholder: "http://10.0.1.6:8642/v1",
              onChange: (value) => update({ endpoint: value }),
            })
          ),
          createElement(
            Field,
            { label: "Model", hint: "端点 /models 列出的模型名（可先测试连接查看）" },
            createElement(TextInput, {
              value: agent.model,
              placeholder: "reviewer",
              onChange: (value) => update({ model: value }),
            })
          ),
          createElement(
            Field,
            { label: "apiPath", hint: "留空 = /chat/completions" },
            createElement(TextInput, {
              value: agent.apiPath,
              placeholder: "/chat/completions",
              onChange: (value) => update({ apiPath: value }),
            })
          ),
          createElement(
            Field,
            { label: "apiKey", hint: apiKeyHint },
            createElement(TextInput, {
              value: agent.apiKey,
              type: "password",
              placeholder: agent.hasKey ? "留空沿用已保存的 key" : "（可选）Bearer key",
              onChange: (value) => update({ apiKey: value }),
            })
          ),
          createElement(
            Field,
            { label: "apiKeyEnv", hint: "环境变量名（优先于 apiKey）；留空 = 沿用已保存值" },
            createElement(TextInput, {
              value: agent.apiKeyEnv,
              placeholder: agent.hasKey ? "例如 HERMES_API_KEY（可选）" : "（可选）例如 HERMES_API_KEY",
              onChange: (value) => update({ apiKeyEnv: value }),
            })
          ),
          createElement(
            Field,
            { label: "timeoutMs", hint: `0 或留空 = 继承全局（${globalTimeoutMs}ms）` },
            createElement(NumberInput, {
              value: agent.timeoutMs,
              min: 0,
              max: MAX_TIMEOUT_MS,
              onChange: (value) => update({ timeoutMs: value }),
            })
          )
        ),
        createElement(
          Field,
          { label: "擅长描述 description", wide: true, hint: "主模型按这段描述挑人，写得越具体越好（最多 800 字）" },
          createElement("textarea", {
            className: "doag-textarea",
            value: agent.description || "",
            placeholder: "例如：资深存储技术评审专家，自带终端与联网工具，擅长代码 review、设计评审、实现一致性核查与补测试用例。",
            onChange: (event) => update({ description: event.target.value }),
          })
        ),
        createElement(
          Field,
          { label: "标签 tags（逗号分隔）", wide: true, hint: "参与挑人打分，最多 24 个；例如 review, code-review, design-review, test" },
          createElement(TextInput, {
            value: agent.tagsText,
            placeholder: "review, code-review, design-review, implementation, test, discuss",
            onChange: (value) => update({ tagsText: value }),
          })
        ),
        createElement(
          Field,
          { label: "支持的协作模式 modes", wide: true, hint: "勾选即显式声明；全不勾选 = 由描述/标签推断" },
          createElement(ModeChecks, {
            value: agent.modes,
            onChange: (value) => update({ modes: value }),
          })
        ),
        createElement(
          "details",
          { className: "doag-details" },
          createElement("summary", null, "高级：会话连续性 / systemPrompt"),
          createElement(
            Field,
            { label: "sessionHeader", hint: "远端识别会话的请求头名；留空 = 无状态（每轮重发历史）。例：X-Hermes-Session-Id" },
            createElement(TextInput, {
              value: agent.sessionHeader || "",
              placeholder: "X-Hermes-Session-Id",
              onChange: (value) => update({ sessionHeader: value }),
            })
          ),
          createElement(
            Field,
            { label: "historyMode", hint: "session = 只发新消息（历史在远端会话里）；full = 每轮重发本地历史；留空 = 自动" },
            createElement(Select, {
              value: agent.historyMode || "",
              placeholder: "自动（有 sessionHeader → session）",
              options: HISTORY_OPTIONS,
              onChange: (value) => update({ historyMode: value }),
            })
          ),
          createElement(
            Field,
            { label: "streamMode", hint: "auto = 用 SSE 流式（远端生成/跑工具期间持续有数据，避免几百秒无响应被底层掐断）；off = 一次性响应" },
            createElement(Select, {
              value: agent.streamMode || "auto",
              options: STREAM_OPTIONS,
              onChange: (value) => update({ streamMode: value }),
            })
          ),
          createElement(
            Field,
            { label: "systemPrompt", wide: true, hint: "作为 system 消息发给该 agent；留空 = 只发 user 消息（最多 4000 字）" },
            createElement("textarea", {
              className: "doag-textarea",
              value: agent.systemPrompt || "",
              placeholder: "（可选）例如：你是一位外部评审专家，回答只给结论与依据，不寒暄。",
              onChange: (event) => update({ systemPrompt: event.target.value }),
            })
          )
        ),
        createElement(
          "div",
          { className: "doag-row" },
          createElement(Toggle, {
            checked: agent.enabled !== false,
            label: "启用该 agent",
            onChange: (value) => update({ enabled: value }),
          }),
          createElement("span", { style: { flex: 1 } }),
          createElement(
            "button",
            {
              className: "doag-btn",
              type: "button",
              disabled: testing || isNew,
              onClick: () => onTest(index),
            },
            testing ? "测试中…" : "测试连接"
          )
        ),
        createElement("p", { className: "doag-testHint" }, testHint),
        testing ? createElement("p", { className: "doag-hint" }, "正在请求 /models（最长 15 秒）…") : null,
        resultLines.length > 0
          ? createElement("div", { className: "doag-result" }, resultLines.join("\n"))
          : null,
        agent.hasKey && !hasTypedKey
          ? createElement("p", { className: "doag-keybox" }, "已保存 key：" + agent.keyHint)
          : null
      );
    }
    //#endregion

    //#region 设置页
    function OtherAgentsCard() {
      const [data, setData] = useState(null);
      const [draft, setDraft] = useState(null);
      const [baseline, setBaseline] = useState("");
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState("");
      const [notice, setNotice] = useState("");
      const [testState, setTestState] = useState({});

      const load = useCallback(async () => {
        setLoading(true);
        setError("");
        setNotice("");
        const result = await bridgeDescribe();
        if (result && result.ok && result.value && result.value.config) {
          const next = configToDraft(result.value.config);
          setData(result.value);
          setDraft(next);
          setBaseline(JSON.stringify(next));
          setTestState({});
        } else {
          setDraft(null);
          setError("无法读取插件配置：" + ((result && result.message) || "未知错误"));
        }
        setLoading(false);
      }, []);

      useEffect(() => {
        void load();
      }, [load]);

      const save = useCallback(async () => {
        if (!draft) return;
        const issues = validateDraft(draft);
        if (issues.length > 0) {
          setNotice("");
          setError("请先修正以下问题：\n- " + issues.join("\n- "));
          return;
        }
        setSaving(true);
        setError("");
        setNotice("");
        const result = await bridgeSave(buildSavePayload(draft, data && data.revision));
        if (result && result.ok && result.value && result.value.config) {
          const next = configToDraft(result.value.config);
          setData(result.value);
          setDraft(next);
          setBaseline(JSON.stringify(next));
          setTestState({});
          setNotice("已保存。新配置已写入设置文档，工具与提示词已按新配置刷新。");
        } else if (result && result.code === "settings-conflict") {
          setError("配置已被其他窗口修改（revision 冲突）。已重新加载最新配置，请把刚才的修改重新填一遍后再保存。");
          const reloaded = await bridgeDescribe();
          if (reloaded && reloaded.ok && reloaded.value && reloaded.value.config) {
            const next = configToDraft(reloaded.value.config);
            setData(reloaded.value);
            setDraft(next);
            setBaseline(JSON.stringify(next));
            setTestState({});
          }
        } else {
          setError((result && result.message) || "保存失败");
        }
        setSaving(false);
      }, [draft, data]);

      const runTest = useCallback(
        async (index) => {
          if (!draft || !Array.isArray(draft.agents)) return;
          const agent = draft.agents[index];
          if (!agent || !agent.originalId) return;
          setTestState((prev) => ({ ...prev, [index]: { testing: true, result: null } }));
          const result = await bridgeTest({ agentId: agent.originalId });
          let entry;
          if (result && result.ok) {
            entry = { testing: false, result: { ok: true, value: result.value || null, message: "" } };
          } else if (result && result.value) {
            entry = {
              testing: false,
              result: { ok: false, value: result.value, message: result.value.message || (result && result.message) || "测试失败" },
            };
          } else {
            entry = {
              testing: false,
              result: { ok: false, value: null, message: (result && result.message) || "测试失败" },
            };
          }
          setTestState((prev) => ({ ...prev, [index]: entry }));
        },
        [draft]
      );

      const updateGlobal = (patch) => {
        setNotice("");
        setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
      };

      const updateAgent = (index, patch) => {
        setNotice("");
        setDraft((prev) => {
          if (!prev) return prev;
          const oldAgent = prev.agents[index];
          const agents = prev.agents.map((agent, i) => (i === index ? { ...agent, ...patch } : agent));
          let defaultAgentId = prev.defaultAgentId;
          const patchHasId = patch && Object.prototype.hasOwnProperty.call(patch, "id");
          if (patchHasId && oldAgent && defaultAgentId === oldAgent.id) {
            defaultAgentId = patch.id;
          }
          return { ...prev, agents, defaultAgentId };
        });
      };

      const addAgent = () => {
        setNotice("");
        setDraft((prev) => (prev ? { ...prev, agents: prev.agents.concat([makeBlankAgent(prev.agents)]) } : prev));
      };

      const removeAgent = (index) => {
        setNotice("");
        setDraft((prev) => {
          if (!prev) return prev;
          const removed = prev.agents[index];
          const agents = prev.agents.filter((_, i) => i !== index);
          let defaultAgentId = prev.defaultAgentId;
          if (removed && defaultAgentId === removed.id) {
            defaultAgentId = agents[0] ? agents[0].id : "";
          }
          return { ...prev, agents, defaultAgentId };
        });
        setTestState({});
      };

      if (loading) {
        return createElement("div", { className: "doag-page" }, createElement("p", { className: "doag-hint" }, "加载插件配置…"));
      }
      if (!draft) {
        return createElement(
          "div",
          { className: "doag-page" },
          createElement("p", { className: "doag-error" }, error || "配置不可用"),
          createElement(
            "div",
            { className: "doag-row" },
            createElement(
              "button",
              { className: "doag-btn", type: "button", onClick: () => void load() },
              "重试"
            )
          )
        );
      }

      const version = data && data.version ? String(data.version) : "0.1.0";
      const revision = data && typeof data.revision === "number" ? data.revision : null;
      const isDirty = Boolean(baseline) && JSON.stringify(draft) !== baseline;
      const agentOptions = draft.agents.map((agent, index) => ({
        value: agent.id,
        label: (agent.displayName ? agent.displayName + " (" + agent.id + ")" : agent.id) || `agent ${index + 1}`,
      }));
      const defaultOptions = draft.defaultAgentId && !agentOptions.some((option) => option.value === draft.defaultAgentId)
        ? agentOptions.concat([{ value: draft.defaultAgentId, label: draft.defaultAgentId + "（不在列表）" }])
        : agentOptions;

      return createElement(
        "div",
        { className: "doag-page" },
        createElement(
          "div",
          { className: "doag-card" },
          createElement(
            "div",
            { className: "doag-row" },
            createElement(Toggle, {
              checked: draft.enabled !== false,
              label: "启用 other-agents",
              onChange: (value) => updateGlobal({ enabled: value }),
            }),
            createElement("span", { className: "doag-chip" }, "v" + version),
            revision !== null ? createElement("span", { className: "doag-chip" }, "revision " + revision) : null,
            isDirty ? createElement("span", { className: "doag-badge" }, "有未保存修改") : null,
            createElement("span", { style: { flex: 1 } })
          ),
          createElement(
            "p",
            { className: "doag-hint" },
            "让主会话把 code review / 设计评审 / 实现核查 / 测试 / 讨论交给另一台机器上的外部 agent。停用后 other_agents_* 工具不注册、提示词也不注入。"
          ),
          createElement(
            "div",
            { className: "doag-grid" },
            createElement(
              Field,
              { label: "guidanceMode", hint: "决定注入主会话的系统提示词详细程度" },
              createElement(Select, {
                value: draft.guidanceMode,
                options: GUIDANCE_OPTIONS,
                onChange: (value) => updateGlobal({ guidanceMode: value || "compact" }),
              })
            ),
            createElement(
              Field,
              { label: "defaultAgentId", hint: "工具省略 agentId 时优先使用它" },
              createElement(Select, {
                value: draft.defaultAgentId,
                options: defaultOptions,
                placeholder: "（不指定，自动用第一个可用 agent）",
                onChange: (value) => updateGlobal({ defaultAgentId: value }),
              })
            ),
            createElement(
              Field,
              { label: "maxContextChars", hint: `单次 brief 的上下文预算（${MIN_MAX_CONTEXT_CHARS}–${MAX_MAX_CONTEXT_CHARS}），超出截断并注明` },
              createElement(NumberInput, {
                value: draft.maxContextChars,
                min: MIN_MAX_CONTEXT_CHARS,
                max: MAX_MAX_CONTEXT_CHARS,
                onChange: (value) => updateGlobal({ maxContextChars: value }),
              })
            ),
            createElement(
              Field,
              { label: "timeoutMs", hint: `全局兜底超时 ms（${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS}）；单个 agent 可覆盖` },
              createElement(NumberInput, {
                value: draft.timeoutMs,
                min: MIN_TIMEOUT_MS,
                max: MAX_TIMEOUT_MS,
                onChange: (value) => updateGlobal({ timeoutMs: value }),
              })
            )
          )
        ),
        createElement(
          "div",
          { className: "doag-card" },
          createElement(
            "div",
            { className: "doag-row" },
            createElement("h3", { className: "doag-title" }, "外部 agent 档案"),
            createElement("span", { className: "doag-chip" }, draft.agents.length + " 个"),
            createElement("span", { style: { flex: 1 } }),
            createElement(
              "button",
              { className: "doag-btn", type: "button", onClick: addAgent },
              "+ 添加 agent"
            )
          ),
          createElement(
            "p",
            { className: "doag-hint" },
            "每个 agent = 另一台机器上的 OpenAI 兼容端点。主模型按 description / tags / modes 挑人；key 只保存在宿主配置里，页面只显示打码提示。"
          ),
          draft.agents.length === 0
            ? createElement(
                "div",
                null,
                createElement("p", { className: "doag-empty" }, "还没有 agent，点击「+ 添加 agent」创建。"),
                createElement(
                  "p",
                  { className: "doag-warn" },
                  "没有任何可用 agent 时，工具会返回空名单，主会话无法挑人；建议至少保留默认的 reviewer。"
                )
              )
            : draft.agents.map((agent, index) => {
                const isDefault = draft.defaultAgentId
                  ? agent.id === draft.defaultAgentId
                  : index === 0;
                return createElement(AgentCard, {
                  key: agent.originalId || agent.id || "new-" + index,
                  agent,
                  index,
                  isDefault,
                  test: testState[index],
                  globalTimeoutMs: draft.timeoutMs,
                  onChange: updateAgent,
                  onRemove: removeAgent,
                  onTest: (targetIndex) => void runTest(targetIndex),
                });
              })
        ),
        createElement(
          "div",
          { className: "doag-card" },
          error ? createElement("p", { className: "doag-error" }, error) : null,
          notice ? createElement("p", { className: "doag-ok" }, notice) : null,
          createElement(
            "div",
            { className: "doag-row" },
            createElement(
              "button",
              {
                className: "doag-btn doag-btnPrimary",
                type: "button",
                disabled: saving,
                onClick: () => void save(),
              },
              saving ? "保存中…" : "保存"
            ),
            createElement(
              "button",
              {
                className: "doag-btn",
                type: "button",
                disabled: saving || loading,
                onClick: () => void load(),
              },
              "放弃修改并重新加载"
            )
          ),
          createElement(
            "p",
            { className: "doag-hint" },
            "保存会写入设置文档；apiKey 留空时宿主沿用已保存的值（页面永远拿不到 key 明文）。改 id 等于新 agent，旧 key 不会带过去。"
          )
        )
      );
    }
    //#endregion

    function summaryText() {
      return "维护外部协作 agent：端点 / key / 擅长领域 / 协作模式";
    }

    const inject = ["slots"];

    function apply(ctx) {
      // 插件管理页：设置 → 插件 → other-agents → 行配置页
      ctx.slots.inject("plugins.row.config", () =>
        ctx.slots.register(
          {
            name: "plugins.row.config",
            key: "dsh-other-agents#other-agents",
          },
          (slotProps) =>
            slotProps && slotProps.view === "summary"
              ? summaryText()
              : createElement(OtherAgentsCard, null)
        )
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
