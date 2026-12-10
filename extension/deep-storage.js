"use strict";

const deepDrives = new Map();
const deepAdvice = {
  system: ["系统管理", "如果需要释放系统空间，到 Windows「设置 → 系统 → 存储 → 临时文件」核对可处理项目。更新与组件目录交由 Windows 维护。"],
  diagnostic: ["诊断记录", "日志、事件记录与转储可能用于排障或审计。请保留现有记录，通过应用或 IT 管理员确认保留期限和归档方式。"],
  appCache: ["应用缓存", "已识别为浏览器缓存目录。需要释放空间时，在浏览器清除数据界面只选择缓存，保留密码和个人设置。"],
  appData: ["应用数据", "此处可能保存配置、数据库或安装所需文件。先在所属应用中核实用途，优先使用应用自带的存储管理。"],
  temp: ["临时文件", "属于已识别的临时目录。先保存工作并关闭相关程序，再到 Windows 存储设置核对可清理项目。"],
  tempReview: ["疑似临时文件", "目录名或扩展名带有临时文件标记。先在所属应用中确认用途与清理方式，仍在编辑或安装时请保留。"],
  unknown: ["用途待确认", "查看所属目录与文件名，确认用途后再决定保留、备份或移动。"]
};
const deepDirectoryPageSize = 40;
const deepNumber = new Intl.NumberFormat("zh-CN");

function deepParent(path) {
  const index = path.lastIndexOf("\\");
  return index < 0 ? "" : path.slice(0, index);
}

function deepHint(category) {
  return Object.hasOwn(deepAdvice, category) ? deepAdvice[category] : deepAdvice.unknown;
}

function deepDriveState(drive) {
  const key = machine + "/" + drive.id;
  if (!deepDrives.has(key)) {
    deepDrives.set(key, {key, drive, path:"", mode:"browse", query:"", directoryPage:0});
  }
  const state = deepDrives.get(key);
  state.drive = drive;
  return state;
}

function redrawDeep(state) {
  const box = $("deep-storage");
  if (box?.dataset.volumeKey === state.key) box.replaceWith(deepStorageCard(state.drive));
}

function deepProgressText(data) {
  return "已读 " + deepNumber.format(data.files) + " 个文件、" + deepNumber.format(data.folders) +
    " 个目录 · " + cleanupSize(data.bytes) + " · 跳过 " + deepNumber.format(data.skipped) + " 项";
}

function updateDeepProgress(state, data) {
  state.progress = data;
  if ($("deep-storage")?.dataset.volumeKey !== state.key) return;
  const line = $("deep-progress");
  if (line) line.textContent = deepProgressText(data);
  const path = $("deep-current");
  if (path) path.textContent = state.drive.id + "\\" + (data.path || "");
}

function clearDeepFilePage(state) {
  state.fileRequest?.abort();
  state.fileRequest = null;
  state.filePage = null;
}

async function scanDeepDrive(state) {
  if (state.scan) return;
  const controller = new AbortController();
  state.scan = controller;
  state.progress = null;
  state.notice = "";
  clearDeepFilePage(state);
  redrawDeep(state);
  const folders = new Map();
  try {
    await nativeRequest({op:"deepScan", kind:"device", id:state.drive.id}, {
      signal:controller.signal,
      onProgress:progress => updateDeepProgress(state, progress),
      onRows:rows => {
        for (const item of rows) {
          if (item.kind === "deepFolder" && typeof item.path === "string") folders.set(item.path, item);
        }
      }
    });
    if (!folders.has("")) throw Error("本机组件未能返回卷的扫描范围，请重试。");
    const before = state.result;
    const children = new Map();
    const focus = [], growth = [];
    for (const item of folders.values()) {
      if (!item.path) continue;
      const parent = deepParent(item.path);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(item);
      if (item.adviceRoot) focus.push(item);
      const old = before?.folders.get(item.path);
      if (old && !old.skipped && !item.skipped && item.bytes > old.bytes) {
        item.growth = item.bytes - old.bytes;
        growth.push(item);
      }
    }
    const bySize = (a,b) => b.bytes - a.bytes || a.path.localeCompare(b.path);
    for (const list of children.values()) list.sort(bySize);
    focus.sort(bySize);
    growth.sort((a,b) => b.growth - a.growth || bySize(a,b));
    state.result = {folders, children, focus, growth, time:Date.now(), previousTime:before?.time};
    state.path = ""; state.mode = "browse"; state.query = ""; state.directoryPage = 0;
  } catch (error) {
    state.notice = error.name === "AbortError" ? "扫描已停止。" : "全盘分析失败 · " + error.message;
  } finally {
    state.scan = null;
    redrawDeep(state);
  }
}

async function readDeepFilePage(state, cursors = [""]) {
  state.fileRequest?.abort();
  const controller = new AbortController();
  state.fileRequest = controller;
  const page = {cursors, loading:true};
  state.filePage = page;
  redrawDeep(state);
  try {
    const reply = await nativeRequest({op:"deepFiles", kind:"device", id:state.drive.id,
      path:state.path, after:cursors.at(-1)}, {signal:controller.signal});
    const meta = reply.rows.find(r => r.kind === "deepPage");
    if (!meta) throw Error("本机组件未返回文件页信息，请重新读取。");
    page.files = reply.rows.filter(r => r.kind === "deepFile");
    page.more = meta.more && page.files.length > 0;
    page.skipped = meta.skipped;
  } catch (error) {
    page.error = error.message;
  } finally {
    if (state.fileRequest === controller) {
      page.loading = false;
      state.fileRequest = null;
      if (state.mode === "browse" && !state.query) redrawDeep(state);
    }
  }
}

function openDeepFolder(state, path) {
  state.path = path;
  state.mode = "browse"; state.query = ""; state.directoryPage = 0;
  readDeepFilePage(state);
}

function appendDeepFiles(area, state) {
  const page = state.filePage;
  const header = el("div", undefined, "deep-section-head");
  header.append(el("h3", "此目录的文件"));
  area.append(header);
  if (!page) {
    header.append(button("查看此目录的文件", () => readDeepFilePage(state)));
    return;
  }
  if (page.loading) {area.append(el("p", "正在读取当前目录…", "muted")); return;}
  if (page.error) {
    header.append(button("重试读取文件", () => readDeepFilePage(state, page.cursors)));
    area.append(el("p", page.error, "muted"));
    return;
  }
  const files = page.files;
  if (page.skipped) area.append(el("p", "本次读取有 " + deepNumber.format(page.skipped) + " 项被跳过。", "muted"));
  if (!files.length) area.append(el("p", "本页没有读到文件。", "muted"));
  else {
    const body = table(area, ["文件名", "逻辑大小", "修改时间", "处理建议"]);
    for (const file of files) {
      const [label, hint] = deepHint(file.category);
      const details = el("details", undefined, "deep-file-hint");
      let reason = hint;
      if (file.category === "temp" && file.modified) {
        const age = (Date.now() - Date.parse(file.modified)) / 86400000;
        if (Number.isFinite(age)) {
          reason = (age >= 7 ? "已有至少 7 天未修改，可核对是否仍在使用。" : "最近 7 天有修改记录，当前工作可能仍会用到。") + hint;
        }
      }
      details.append(el("summary", label), el("p", reason));
      row(body, [file.name, cleanupSize(file.bytes), file.modified ? stamp(file.modified) : "未知", details]);
    }
  }
  if (page.more || page.cursors.length > 1) {
    const pages = el("div", undefined, "deep-paging");
    const prev = button("上一页文件", () => readDeepFilePage(state, page.cursors.slice(0,-1)));
    const next = button("下一页文件", () => readDeepFilePage(state, [...page.cursors, files.at(-1).name]));
    prev.disabled = page.cursors.length < 2; next.disabled = !page.more;
    pages.append(prev, el("span", "第 " + page.cursors.length + " 页 · 按文件名排列", "muted"), next);
    area.append(pages);
  }
}

function renderDeepDirectory(area, state) {
  area.replaceChildren();
  const {result, mode, path} = state;
  const prefix = state.drive.id + "\\";
  const query = state.query.trim().replaceAll("/", "\\").toLowerCase();
  const flattened = Boolean(query) || mode !== "browse";
  let items;
  if (query) {
    if (result.search?.query !== query) {
      const matches = [];
      for (const item of result.folders.values()) {
        if (item.path && (prefix + item.path).toLowerCase().includes(query)) matches.push(item);
      }
      matches.sort((a,b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
      result.search = {query, matches};
    }
    items = result.search.matches;
    area.append(el("p", "找到 " + deepNumber.format(items.length) + " 个匹配的目录。", "muted"));
  } else if (mode === "advice") {
    items = result.focus;
    area.append(el("p", "按已读大小排列。点击目录可核对分类依据与文件。", "muted"));
  } else if (mode === "growth") {
    items = result.growth;
    area.append(el("p", result.previousTime
      ? "与 " + stamp(result.previousTime) + " 比较。只列两次均完整读到的同路径目录，父目录包含子目录。"
      : "下次在此页面重新扫描同一卷后，可比较两次读到的目录大小。", "muted"));
  } else {
    items = result.children.get(path) || [];
    const current = result.folders.get(path);
    const loc = el("div", undefined, "deep-location");
    if (path) loc.append(button("上一级", () => openDeepFolder(state, deepParent(path))));
    loc.append(el("strong", prefix + path));
    area.append(loc);
    if (current.category !== "unknown") {
      const [label, guidance] = deepHint(current.category);
      area.append(el("p", label + " · " + guidance, "cleanup-help"));
    }
    if (current.skipped) area.append(el("p", "此范围跳过 " + deepNumber.format(current.skipped) + " 项，大小为已读部分。", "muted"));
  }
  if (items.length) {
    const body = table(area, [flattened ? "目录路径" : "子目录", "已读大小", mode === "growth" && !query ? "增长量" : "文件数", "类别"]);
    const start = state.directoryPage * deepDirectoryPageSize;
    for (const dir of items.slice(start, start + deepDirectoryPageSize)) {
      const name = flattened ? dir.path : dir.path.slice(dir.path.lastIndexOf("\\") + 1);
      const open = button(name, () => openDeepFolder(state, dir.path), "link");
      const count = mode === "growth" && !query ? "+" + cleanupSize(dir.growth) : deepNumber.format(dir.files);
      row(body, [open, cleanupSize(dir.bytes), count, deepHint(dir.category)[0]]);
    }
    if (items.length > deepDirectoryPageSize) {
      const pages = el("div", undefined, "deep-paging");
      const prev = button("上一页目录", () => {state.directoryPage--; renderDeepDirectory(area, state);});
      const next = button("下一页目录", () => {state.directoryPage++; renderDeepDirectory(area, state);});
      prev.disabled = !start; next.disabled = start + deepDirectoryPageSize >= items.length;
      pages.append(prev, el("span", (start+1) + "–" + Math.min(start+deepDirectoryPageSize,items.length) + " / " + items.length, "muted"), next);
      area.append(pages);
    }
  } else if (!query && (mode !== "growth" || result.previousTime)) {
    const empty = {browse:"未读到子目录。", advice:"未找到已识别的重点目录。", growth:"在可比较的目录中未发现增长。"};
    area.append(el("p", empty[mode], "muted"));
  }
  if (!flattened) appendDeepFiles(area, state);
}

function deepStorageCard(drive) {
  const box = card("全盘深度分析");
  const state = deepDriveState(drive);
  box.id = "deep-storage"; box.dataset.volumeKey = state.key;
  const header = el("div", undefined, "cleanup-heading");
  header.append(box.firstElementChild);
  box.append(header);
  if (drive.driveType !== "Fixed" || !deepSupported) {
    box.append(el("p", drive.driveType !== "Fixed" ? "全盘分析适用于本地固定卷。"
      : "运行新版 install.cmd 更新本机组件，重新加载扩展后即可扫描全盘。", "muted"));
    return box;
  }
  if (state.scan) {
    header.append(button("停止扫描", () => state.scan?.abort()));
    const status = el("p", state.progress ? deepProgressText(state.progress) : "正在读取卷目录…", "muted");
    status.id = "deep-progress"; status.setAttribute("role", "status");
    const path = el("small", drive.id + "\\" + (state.progress?.path || ""), "deep-current");
    path.id = "deep-current";
    box.append(status, path);
    return box;
  }
  header.append(button(state.result ? "重新全盘分析" : "开始全盘分析", () => scanDeepDrive(state), "action primary"));
  if (state.notice) {
    const notice = el("p", state.notice, "muted"); notice.setAttribute("role", "status"); box.append(notice);
  }
  if (!state.result) {
    box.append(el("p", "扫描此卷可读取的目录和文件，可逐层查看占用、搜索 AppData 或应用目录，并核对处理建议。扫描只读取文件信息。", "muted"));
    return box;
  }
  const result = state.result;
  const root = result.folders.get("");
  box.append(el("p", stamp(result.time) + " · " + deepProgressText({
    files:root.files, folders:result.folders.size, skipped:root.skipped, bytes:root.bytes
  }) + "。统计为逻辑大小。", "muted"));
  const tools = el("div", undefined, "deep-toolbar");
  const content = el("div", undefined, "deep-contents");
  const search = el("input");
  search.type = "search"; search.placeholder = "搜索目录路径，如 Feelaware"; search.value = state.query;
  search.setAttribute("aria-label", "搜索全盘目录路径");
  search.oninput = () => {
    state.query = search.value; state.directoryPage = 0;
    renderDeepDirectory(content, state);
  };
  const views = [["browse","逐层浏览"],["advice","重点目录"],["growth","增长最多"]];
  tools.append(select("目录视图", views, state.mode, mode => {
    state.mode = mode; state.query = ""; search.value = ""; state.directoryPage = 0;
    renderDeepDirectory(content, state);
  }), search);
  box.append(tools, content);
  renderDeepDirectory(content, state);
  return box;
}
