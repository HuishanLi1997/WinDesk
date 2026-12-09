/* Per-browser, per-machine history. Pass partial category keys when some rows were inaccessible.
   Record a disk change once its free space differs by at least 1 GiB from the
   last reported value. Keep 200 observations and 100 settled operations, plus
   all pending operations. A pending write older than 15 min is unconfirmed. */
(() => {
  "use strict";
  const local = chrome.storage.local;
  const maxEvents = 200, maxOperations = 100;
  const modes = { Auto: "auto", Delayed: "delayed", Manual: "manual", Disabled: "disable" };
  const modeNames = { Auto: "自动", Delayed: "自动（延迟启动）", Manual: "手动", Disabled: "禁用" };
  const titles = { task: "计划任务", service: "服务", drive: "磁盘" };
  const actions = {
    start: "启动", stop: "停止", run: "运行任务", enable: "启用", disable: "禁用",
    auto: "设为自动启动", delayed: "设为延迟自动启动", manual: "设为手动启动",
    create: "注册", register: "注册"
  };
  const fold = value => String(value || "").toLowerCase();
  const sameId = (left, right) => left.kind === right.kind && fold(left.id) === fold(right.id);
  const setting = item => item.kind === "task" ? item.enabled : item.startup;

  function snapshot(item) {
    const row = {kind: item.kind, id: item.id, name: item.name || item.id};
    if (row.kind === "drive") return {...row, free: item.free, total: item.total};
    if (row.kind === "service") return {...row, path: item.path || "", modulePath: item.modulePath || "",
      account: item.account || "", startup: item.startup || ""};
    return {...row, enabled: typeof item.enabled === "boolean" ? item.enabled : null,
      paths: Array.isArray(item.paths) ? item.paths : [], triggerKey: item.triggerKey || "",
      triggers: String(item.triggers || "").slice(0, 240), account: item.account || ""};
  }

  function sameDefinition(a, b) {
    if (!a || !b || !sameId(a, b) || fold(a.account) !== fold(b.account)) return false;
    if (a.kind === "service") return !!a.path && fold(a.path) === fold(b.path) &&
      fold(a.modulePath) === fold(b.modulePath);
    return a.kind === "task" && !!a.triggerKey && a.triggerKey === b.triggerKey &&
      a.paths?.length > 0 && a.paths.length === b.paths?.length &&
      a.paths.every((path, i) => path && fold(path) === fold(b.paths[i]));
  }

  function previousAction(before, after, action) {
    if (!sameDefinition(before, after) || setting(before) === setting(after)) return null;
    if (before.kind === "task") {
      if (typeof before.enabled !== "boolean" || typeof after.enabled !== "boolean") return null;
      if (action !== (after.enabled ? "enable" : "disable")) return null;
      return before.enabled ? "enable" : "disable";
    }
    if (!Object.hasOwn(modes, before.startup) || modes[after.startup] !== action) return null;
    return modes[before.startup];
  }

  function restoreAction(operation, currentRow) {
    if (!operation || operation.status !== "verified" || operation.restoredAt || operation.invalidatedAt ||
        !operation.before || !operation.after || !currentRow) return null;
    const current = snapshot(currentRow);
    if (!sameDefinition(operation.after, current) || setting(operation.after) !== setting(current)) return null;
    return previousAction(operation.before, operation.after, operation.action);
  }

  function publicView(store) {
    return {baselineAt: store.baselineAt, events: store.events, operations: store.operations};
  }

  function limitRecords(store, events, settled) {
    store.events = store.events.slice(0, events);
    let count = 0;
    store.operations = store.operations.filter(op => op.status === "pending" || ++count <= settled);
  }

  async function update(machine, change) {
    if (!machine || typeof machine !== "string") throw new Error("缺少设备名称，无法保存设备记录。");
    const key = "windesk.history.1/" + fold(machine);
    return navigator.locks.request(key, async () => {
      const saved = (await local.get(key))[key];
      if (saved?.version && saved.version !== 1) throw new Error("设备记录来自更高版本的 WinDesk。");
      const store = {version: 1, baselineAt: null, groups: {}, observed: {}, events: [], operations: [], ...saved};
      const now = Date.now();
      let expired = false;
      for (const op of store.operations) {
        if (op.status === "pending" && now - op.time > 15 * 60 * 1000) {
          op.status = "uncertain";
          expired = true;
        }
      }
      const changed = change ? change(store, now) : false;
      if (changed || expired) {
        limitRecords(store, maxEvents, maxOperations);
        try { await local.set({[key]: store}); }
        catch (error) {
          if (!/quota/i.test(error.message)) throw error;
          // Retry once with shorter history. The complete inventories and pending writes are retained.
          limitRecords(store, 40, 30);
          try { await local.set({[key]: store}); }
          catch { throw new Error("浏览器存储空间不足，设备记录未保存。"); }
        }
      }
      return publicView(store);
    });
  }

  function record(store, now, row, text) {
    store.events.unshift({id: crypto.randomUUID(), time: now, kind: row.kind, itemId: row.id, name: row.name, text});
  }

  function compare(store, time, prior, row) {
    if (row.kind === "drive") {
      const delta = row.free - prior.free;
      if (Number.isFinite(delta) && Math.abs(delta) >= 1) {
        record(store, time, row, row.name + " 可用空间" + (delta > 0 ? "增加 " : "减少 ") + Math.abs(delta).toFixed(1) + " GiB");
      } else if (Number.isFinite(prior.free)) row.free = prior.free;
      return;
    }
    if (row.kind === "task") {
      if (typeof prior.enabled === "boolean" && typeof row.enabled === "boolean" && prior.enabled !== row.enabled)
        record(store, time, row, row.name + (row.enabled ? " 已启用" : " 已禁用"));
      if (prior.triggerKey && row.triggerKey && prior.triggerKey !== row.triggerKey) {
        const details = prior.triggers && row.triggers && prior.triggers !== row.triggers ?
          "（" + prior.triggers + " → " + row.triggers + "）" : "";
        record(store, time, row, row.name + " 的触发设置已更改" + details);
      }
      // Preserve last known values when only optional evidence was inaccessible.
      if (!row.triggerKey) { row.triggerKey = prior.triggerKey || ""; row.triggers = prior.triggers || ""; }
    } else if (prior.startup && row.startup && prior.startup !== row.startup) {
      record(store, time, row, row.name + " 的启动类型由" + (modeNames[prior.startup] || prior.startup) +
        "改为" + (modeNames[row.startup] || row.startup));
    }
  }

  function observe(machine, inventories, sampledAt = Date.now(), partial = []) {
    return update(machine, (store, now) => {
      let changed = false;
      for (const category of ["task", "service", "device"]) {
        if (!Array.isArray(inventories[category]) || sampledAt < (store.observed[category] || 0)) continue;
        const incomplete = partial.includes(category);
        const kind = category === "device" ? "drive" : category;
        const items = category === "device" ? inventories.device.filter(item => item?.kind === "drive") : inventories[category];
        if (items.some(item => !item || !item.id || item.kind !== kind)) continue;
        const rows = items.map(snapshot);
        const indexed = new Map(rows.map(row => [fold(row.id), row]));
        if (indexed.size !== rows.length) continue;
        const priorRows = store.groups[category];
        if (Array.isArray(priorRows)) {
          const prior = new Map(priorRows.map(row => [fold(row.id), row]));
          for (const [key, row] of indexed) {
            if (prior.has(key)) compare(store, sampledAt, prior.get(key), row);
            else record(store, sampledAt, row, "新发现" + titles[kind] + " · " + row.name);
          }
          for (const [key, row] of prior) {
            if (indexed.has(key)) continue;
            if (incomplete) rows.push(row);
            else record(store, sampledAt, row, "本次清单已无此" + titles[kind] + " · " + row.name);
          }
        }
        for (const op of store.operations) {
          if (op.kind !== kind || op.status !== "verified" || op.invalidatedAt || op.restoredAt ||
              sampledAt < (op.finishedAt || op.time) || !previousAction(op.before, op.after, op.action)) continue;
          const current = indexed.get(fold(op.itemId));
          if (current ? !restoreAction(op, current) : !incomplete) op.invalidatedAt = sampledAt;
        }
        store.groups[category] = rows;
        store.observed[category] = sampledAt;
        store.baselineAt ??= sampledAt || now;
        changed = true;
      }
      return changed;
    });
  }

  async function begin(machine, item, action) {
    if (!item || !["service", "task"].includes(item.kind) || !item.id || !Object.hasOwn(actions, action))
      throw new Error("操作缺少有效的目标或动作。");
    const id = crypto.randomUUID();
    await update(machine, (store, now) => {
      if (store.operations.some(op => op.status === "pending" && op.kind === item.kind && fold(op.itemId) === fold(item.id)))
        throw new Error("此项目已有操作正在核对，请稍后刷新。");
      store.operations.unshift({id, time: now, kind: item.kind, itemId: item.id, name: item.name || item.id,
        action, text: actions[action] + " · " + (item.name || item.id), status: "pending",
        before: snapshot(item), after: null, restoredAt: null});
      return true;
    });
    return id;
  }

  async function finish(machine, token, status, after) {
    if (!["verified", "uncertain", "failed"].includes(status)) throw new Error("未知的操作结果。");
    return update(machine, (store, now) => {
      const op = store.operations.find(entry => entry.id === token);
      if (!op) throw new Error("找不到这次操作的记录，请刷新核对状态。");
      if (op.status === "verified" || op.status === "failed") return false;
      const observed = after ? snapshot(after) : null;
      const matches = observed && sameId(op.before, observed);
      op.after = matches ? observed : null;
      const expected = (op.kind === "task" ? ["enable", "disable"] : Object.values(modes)).includes(op.action);
      const reached = matches && (!expected || (op.kind === "task" ?
        observed.enabled === (op.action === "enable") : modes[observed.startup] === op.action));
      op.status = status === "verified" && !reached ? "uncertain" : status;
      op.finishedAt = now;
      return true;
    });
  }

  function markRestored(machine, token) {
    return update(machine, (store, now) => {
      const op = store.operations.find(entry => entry.id === token);
      if (!op || op.status !== "verified" || op.restoredAt || !previousAction(op.before, op.after, op.action)) return false;
      op.restoredAt = now;
      return true;
    });
  }

  window.deviceHistory = {observe, begin, finish, read: machine => update(machine), markRestored, restoreAction};
})();
