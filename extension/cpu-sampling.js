"use strict";

// Native Messaging starts a fresh host for each request. Keep successive counter
// readings in the page so foreground CPU samples cover the time between polls.
const cpuSampling = (() => {
  const baselines = new Map();
  const maxGapMs = 15000;

  function canContinue(kind, machine) {
    const last = baselines.get(kind);
    return Boolean(last && last.machine === machine && performance.now() - last.received < maxGapMs);
  }

  function counterDelta(now, previous) {
    if (typeof now !== "string" || typeof previous !== "string") return null;
    // The summed Windows 100 ns counters can exceed Number.MAX_SAFE_INTEGER.
    const difference = BigInt(now) - BigInt(previous);
    return difference >= 0n ? Number(difference) : null;
  }

  function windowMs(now, previous) {
    const elapsed = now.cpuClockMs - previous.cpuClockMs;
    return elapsed >= 100 && elapsed <= maxGapMs && now.logicalProcessors === previous.logicalProcessors ? elapsed : null;
  }

  function apply(kind, result, continued) {
    if (kind !== "device" && kind !== "process") return;
    const previous = continued ? baselines.get(kind)?.data : null;
    let data;
    if (kind === "device") {
      const now = result.rows.find(row => row.kind === "system");
      if (typeof now?.cpuTotal === "string") {
        data = now;
        if (previous && now.cpuSource === previous.cpuSource) {
          const elapsed = windowMs(now, previous);
          const idle = counterDelta(now.cpuIdle, previous.cpuIdle);
          const total = counterDelta(now.cpuTotal, previous.cpuTotal);
          if (elapsed && total > 0 && idle !== null && idle <= total) {
            now.cpu = 100 * (total - idle) / total;
            now.cpuWindowMs = elapsed;
          }
        }
      }
    } else if (Number.isFinite(result.rows[0]?.cpuClockMs)) {
      data = new Map();
      for (const process of result.rows) {
        data.set(process.pid, process);
        const old = previous?.get(process.pid);
        if (!old || !process.started || old.started !== process.started || !(process.logicalProcessors > 0)) continue;
        const elapsed = windowMs(process, old);
        const ticks = counterDelta(process.cpuTicks, old.cpuTicks);
        if (elapsed && ticks !== null) {
          process.cpu = Math.min(100, 100 * ticks / (elapsed * 10000 * process.logicalProcessors));
          process.cpuWindowMs = elapsed;
        }
      }
    }
    if (data) baselines.set(kind, {machine:result.machine, received:performance.now(), data});
    else baselines.delete(kind);
  }

  return {canContinue, apply};
})();
