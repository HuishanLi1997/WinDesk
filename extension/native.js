"use strict";
function nativeRequest(request, {signal, onRows, onProgress} = {}) {
  return new Promise((resolve, reject) => {
    const cancel = () => finish(new DOMException("已停止读取。", "AbortError"));
    if (signal?.aborted) { reject(new DOMException("已停止读取。", "AbortError")); return; }
    if (!globalThis.chrome?.runtime?.connectNative) {
      reject(new Error("请在 Windows 版 Edge 或 Chrome 中，通过已安装的 WinDesk 扩展打开管理台。"));
      return;
    }
    const port = chrome.runtime.connectNative("local.windesk.manager");
    const rows = [];
    let settled = false, timer;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      port.disconnect();
      if (error) reject(error); else resolve(result);
    }
    function armTimer() {
      clearTimeout(timer);
      if (request.op === "createDialog") return;
      timer = setTimeout(() => finish(new Error("本机组件响应超时。")), request.op === "list" ? 90000 : 180000);
    }
    port.onMessage.addListener(message => {
      if (settled) return;
      armTimer();
      if (message.type === "rows" && ["list","diskScan","cleanupAdvice","deepScan","deepFiles"].includes(request.op) && Array.isArray(message.rows)) {
        if (onRows) onRows(message.rows);
        else rows.push(...message.rows);
      } else if (message.type === "progress" && ["deepScan","deepFiles"].includes(request.op)) {
        onProgress?.(message);
      } else if (message.type === "done") {
        finish(null, { ...message, rows });
      } else if (message.type === "error") {
        finish(Object.assign(new Error(message.message), { code: message.code }));
      } else {
        finish(new Error("本机组件返回了无法识别的数据，请重新安装组件。"));
      }
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message;
      if (!settled) finish(new Error(detail || "本机组件已断开连接。"));
    });
    signal?.addEventListener("abort", cancel, {once:true});
    armTimer();
    try { port.postMessage({ version: "1", ...request }); }
    catch (error) { finish(error); }
  });
}

