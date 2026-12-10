const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname,"../extension/cpu-sampling.js"),"utf8");
let now = 1000;
const sampler = vm.runInNewContext(source + "\ncpuSampling", {performance:{now:()=>now}});
const counter = 9007199254740993000n;
function system(total, idle, clock) {
  return {kind:"system",cpu:null,cpuSource:"systemTimes",logicalProcessors:4,cpuClockMs:clock,
    cpuIdle:String(counter+BigInt(idle)),cpuTotal:String(counter+BigInt(total))};
}
function processRow(pid, start, ticks, clock) {
  return {pid,started:start,logicalProcessors:4,cpu:null,cpuClockMs:clock,cpuTicks:String(counter+BigInt(ticks))};
}
function feed(kind, rows) {
  sampler.apply(kind, {machine:"PC",rows}, sampler.canContinue(kind,"PC"));
}

const start = system(0,0,1000);
start.cpu = 19;
feed("device",[start]);
assert.equal(start.cpu,19);
feed("process",[processRow(3,"first",0,1000),processRow(7,"old",0,1000)]);
now += 5000;
const end = system(200000000,150000000,6000);
feed("device",[end]);
assert.equal(end.cpu,25);
assert.equal(end.cpuWindowMs,5000);
const busy = processRow(3,"first",50000000,6000);
const reused = processRow(7,"new",50000000,6000);
feed("process",[busy,reused]);
assert.equal(busy.cpu,25);
assert.equal(reused.cpu,null);
assert.equal(sampler.canContinue("device","other PC"),false);

const reset = system(0,0,11000);
feed("device",[reset]);
assert.equal(reset.cpu,null);
now += 20000;
assert.equal(sampler.canContinue("device","PC"),false);
const legacy = {kind:"system",cpu:38};
feed("device",[legacy]);
assert.equal(legacy.cpu,38);
assert.equal(sampler.canContinue("device","PC"),false);
console.log("CPU interval, large counters, PID reuse, stale and legacy samples passed.");
