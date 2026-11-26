// dsh-other-agents — 实时日志（tail -f 可看）
//
// 每次 consult 把「连接状态 / 远端增量正文 / keepalive / 远端工具进度 / 结束状态」
// 逐行追加到同一个日志文件。用同步写（单次调用几十~几百个极小写入），
// 失败一律吞掉：日志只是观测手段，绝不能影响调用本身。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 默认日志路径：~/.dsh/other-agents/live.log */
export function defaultLiveLogPath() {
  return path.join(os.homedir(), ".dsh", "other-agents", "live.log");
}

/** 便于展示的路径（home 目录缩成 ~） */
export function prettyPath(p) {
  if (!p) return "";
  const home = os.homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function oneLine(text, max = 200) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 打开（必要时创建）一份实时日志。
 * @param {object} options
 * @param {string} options.filePath  日志文件绝对路径
 * @param {string} options.tag       行前缀，如 "reviewer/3f9a1c2b"
 * @param {string} options.endpoint
 * @param {string} options.question  本次 brief（会截断成一行）
 * @param {number} [options.maxBytes] 超过则清空重来，默认 8MB
 * @returns {{path:string,event:(s:string)=>void,delta:(s:string)=>void,close:(s?:string)=>void,enabled:boolean}}
 */
export function createLiveLog(options) {
  const filePath = options.filePath || defaultLiveLogPath();
  const tag = options.tag || "?";
  const started = Date.now();
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 8 * 1024 * 1024;
  let fd = null;
  let lineOpen = false;
  let closed = false;

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(filePath).size;
    } catch {
      size = 0;
    }
    if (size > maxBytes) fs.truncateSync(filePath, 0);
    fd = fs.openSync(filePath, "a");
  } catch {
    fd = null;
  }

  const secs = () => {
    const t = (Date.now() - started) / 1000;
    return t < 100 ? t.toFixed(1) : t.toFixed(0);
  };

  const write = (text) => {
    if (fd === null) return;
    try {
      fs.writeSync(fd, text);
    } catch {
      // 磁盘满/权限问题：静默放弃后续写入，避免拖累调用
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      fd = null;
    }
  };

  const event = (text) => {
    if (fd === null) return;
    if (lineOpen) {
      write("\n");
      lineOpen = false;
    }
    write(`[T+${secs()}s][${tag}] ${text}\n`);
  };

  const delta = (text) => {
    if (fd === null || !text) return;
    write(text);
    lineOpen = true;
  };

  const close = (finalText = "") => {
    if (closed) return;
    closed = true;
    if (fd === null) return;
    if (lineOpen) write("\n");
    write(`[T+${secs()}s][${tag}] ${finalText || "结束"}\n`);
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    fd = null;
  };

  event(`── consult 开始 · ${oneLine(options.endpoint, 120)} · ${new Date().toLocaleString("zh-CN", { hour12: false })}`);
  if (options.question) event(`brief: ${oneLine(options.question)}`);

  return { path: filePath, enabled: fd !== null, event, delta, close };
}
