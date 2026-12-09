"use strict";

const serviceInstances = new WeakMap();
const driveScans = new Map();
const measures = {
  cpu: {name:"CPU 利用率", unit:"%", value:s=>s.cpu, scale:()=>100},
  memory: {name:"已用内存", unit:"GiB", value:s=>s.memUsed, scale:s=>s.memTotal},
  disk: {name:"磁盘总吞吐量", unit:"MiB/s", value:s=>s.diskRate, scale:()=>0}
};

function bindServicePids(services, processes) {
  const pids = new Map(processes.map(p=>[p.pid,p]));
  for (const service of services) {
    const p = pids.get(service.pid);
    if (p && p.started && (!service.path || !p.path || norm(service.path) === norm(p.path)))
      serviceInstances.set(service, p.started);
  }
}

function groupApps(processes) {
  const groups = new Map();
  for (const p of processes) {
    const key = p.path ? "exe/"+norm(p.path) : "pid/"+p.pid+"/"+(p.started||"?");
    let app = groups.get(key);
    if (!app) {
      app = {key, name:p.name||p.path||("PID "+p.pid), path:p.path||"", publisher:p.publisher||"",
        processes:[], cpu:0, memory:0, cpuKnown:0, memoryKnown:0};
      groups.set(key, app);
    }
    app.processes.push(p);
    if (Number.isFinite(p.cpu)) {app.cpu += p.cpu; app.cpuKnown++;}
    if (Number.isFinite(p.memory)) {app.memory += p.memory; app.memoryKnown++;}
  }
  for (const app of groups.values()) {
    app.cpu = app.cpuKnown ? Math.min(100,Math.round(app.cpu*10)/10) : null;
    app.memory = app.memoryKnown ? Math.round(app.memory*10)/10 : null;
  }
  return Array.from(groups.values());
}

function quantity(n, unit) {
  return Number.isFinite(n) ? n.toLocaleString("zh-CN",{maximumFractionDigits:2})+" "+unit : "—";
}

function appDetails(app, sampleTime) {
  const body = dialog(app.name);
  fields(body, [
    ["采样时间",stamp(sampleTime)], ["程序路径",app.path||"当前权限下无法读取"],
    ["公司（文件版本）",app.publisher||"待确认"], ["应用 CPU",quantity(app.cpu,"%")],
    ["工作集总和",quantity(app.memory,"MiB")]
  ]);
  const procBody = table(body, ["采样时的进程","启动时间","CPU"]);
  for (const p of app.processes) row(procBody,[p.pid,p.started?stamp(p.started):"未知",quantity(p.cpu,"%")]);
  body.append(el("h3","关联的服务与计划任务"));
  const target = norm(app.path);
  const commonHost = /(?:^|\\)(?:svchost|dllhost|rundll32|taskhostw|cmd|powershell|pwsh|wscript|cscript|msiexec|conhost|javaw?|dotnet|pythonw?|node)\.exe$/.test(target);
  const related = [];
  for (const service of live.service) {
    const match = app.processes.find(p=>p.pid===service.pid && p.started && p.started===serviceInstances.get(service));
    const sameExe = target && norm(service.path)===target;
    if (match) related.push([service,"服务清单中的宿主 PID "+match.pid+" 与该进程实例相符"]);
    else if (sameExe && !commonHost) related.push([service,"服务配置指向相同程序"]);
  }
  if (target && !commonHost) {
    for (const task of live.task) {
      if (task.paths?.some(path=>norm(path)===target)) related.push([task,"任务动作指向相同程序 · "+(task.triggers||"触发条件待确认")]);
    }
  }
  if (commonHost) body.append(el("p","通用宿主可同时承载多个组件。下列关联以服务 PID 和进程启动时间核对。","muted"));
  for (const [item,reason] of related) {
    const entry=el("div",undefined,"logentry");
    entry.append(button(item.name,()=>itemDetails(item),"link"),el("span",reason,"sub"));
    body.append(entry);
  }
  if (!related.length) body.append(el("p","当前可读清单中暂无可核实的关联。","muted"));
  if (related.length) body.append(el("p","以上为最近完整刷新时的配置或宿主关系。此次进程启动的发起者待确认。","muted"));
  const activity = records.operations.filter(op=>related.some(([r])=>r.kind===op.kind && norm(r.id)===norm(op.itemId))).slice(0,3);
  if (activity.length) {
    body.append(el("h3","相关项目的 WinDesk 操作记录"));
    for (const op of activity) body.append(el("p",stamp(op.time)+"　"+op.text+" · "+({verified:"已核对",failed:"失败",pending:"待核对",uncertain:"结果待确认"}[op.status]||"未知")));
  }
}

function processPage(area) {
  const box=card("按可执行文件归组"), tools=el("div",undefined,"toolbar");
  const apps=groupApps(live.process), sampledAt=samples.at(-1)?.time||Date.now();
  const search=el("input");
  search.type="search";search.value=filters.query||"";search.placeholder="搜索程序、路径或 PID";search.setAttribute("aria-label",search.placeholder);
  const sort=select("应用排序",[["cpu","按 CPU 占用"],["memory","按内存占用"],["name","按程序名"]],filters.sort||"cpu",value=>{filters.sort=value;paint();});
  tools.append(search,sort,button("读取最新进程",async()=>{await refresh();}));box.append(tools,el("p","采样于 "+clock(sampledAt)+" · "+live.process.length+" 个进程","muted"));
  const body=table(box,["应用","进程数","CPU","工作集"]);
  function paint() {
    const needle=search.value.toLowerCase().trim();
    const visible=apps.filter(app=>[app.name,app.path,app.publisher,...app.processes.map(p=>String(p.pid))].some(s=>s.toLowerCase().includes(needle)));
    const key=sort.value;
    visible.sort((a,b)=>key==="name"?a.name.localeCompare(b.name,"zh-CN"):(b[key]??-1)-(a[key]??-1)||a.name.localeCompare(b.name,"zh-CN"));
    body.replaceChildren();
    for (const app of visible) {
      const title=el("div");title.append(button(app.name,()=>appDetails(app,sampledAt),"link"),el("small",app.path||"路径待确认","sub"));
      row(body,[title,app.processes.length,quantity(app.cpu,"%"),quantity(app.memory,"MiB")]);
    }
    if (!visible.length) row(body,[ready.has("process")?"没有匹配的应用":"进程清单读取失败，请刷新。"]);
  }
  search.oninput=()=>{filters.query=search.value;paint();};
  area.append(box);paint();
}

function samplePlot(box, history, active, metric, unit, scale) {
  const chart=el("div",undefined,"timeline");chart.setAttribute("aria-label","采样曲线，选择时间点查看应用排名");
  for (const point of history) {
    const value=metric(point.system);
    const title=clock(point.time)+" · "+quantity(value,unit);
    const b=button("",()=>{chosenSample=point;render();},"point");
    b.setAttribute("aria-label",title);b.title=title;b.setAttribute("aria-pressed",String(point===active));
    b.style.height="100%";b.style.display="flex";b.style.alignItems="flex-end";
    const dots=el("span");
    dots.style.width="100%";dots.style.height=Math.max(3,Math.min(100,(value??0)/scale*100))+"%";
    b.append(dots);chart.append(b);
  }
  box.append(chart);
}

function monitorPage(area) {
  const box=card("性能采样");
  const active=chosenSample||samples.at(-1);
  const key=filters.metric||"cpu";
  const m=measures[key];
  const seconds=Number(filters.seconds)||300;
  const end=samples.at(-1)?.time||Date.now(), start=end-seconds*1000;
  const history=samples.filter(s=>s.time>=start);
  if (active && !history.includes(active)) history.unshift(active);
  const tools=el("div",undefined,"toolbar");
  tools.append(select("性能指标",Object.entries(measures).map(([k,v])=>[k,v.name]),key,k=>{filters.metric=k;render();}),
    select("采样时段",[["60","最近 60 秒"],["300","最近 5 分钟"]],String(seconds),value=>{filters.seconds=value;chosenSample=null;render();}));
  box.append(tools);
  if (active) {
    const valid=history.filter(s=>Number.isFinite(m.value(s.system)));
    const peak=valid.reduce((a,b)=>!a||m.value(b.system)>m.value(a.system)?b:a,null);
    const highest=peak?m.value(peak.system):0;
    const readout=el("div",undefined,"wd-readout");
    readout.append(el("b",quantity(m.value(active.system),"").trim()),el("small",m.unit));
    box.append(readout,el("span",clock(active.time)+(chosenSample?" · 已选采样":" · 最近采样"),"muted"));
    samplePlot(box,history,active,m.value,m.unit,Math.max(m.scale(active.system)||0,highest,1));
    const controls=el("div",undefined,"toolbar");
    if (peak) controls.append(button("查看峰值 · "+quantity(highest,m.unit),()=>{chosenSample=peak;render();}));
    if (chosenSample) controls.append(button("返回最新采样",()=>{chosenSample=null;render();}));
    box.append(controls);
  } else box.append(el("p","等待读取处理器和内存采样。","muted"));
  area.append(box);
  const ranks=card("采样时的 CPU 占用排名");
  if (active) ranks.append(el("span",clock(active.time),"muted"));
  if (!active?.apps.length) ranks.append(el("p","该时间点没有可读的进程 CPU 数据。","muted"));
  for (const app of active?.apps.slice(0,12)||[]) {
    const line=el("div",undefined,"wd-row");line.append(button(app.name,()=>appDetails(app,active.time),"link"),el("small",quantity(app.cpu,"%")));
    ranks.append(line);
  }
  area.append(ranks);
}

function storagePage(area) {
  const box=card("本机卷容量"), drives=live.device.filter(d=>d.kind==="drive");
  if (!drives.length) {box.append(el("p","当前没有可读取的本地卷。","muted"));area.append(box);return;}
  const drive=drives.find(d=>d.id===filters.volume)||drives[0];
  const selectDrive=select("选择磁盘",drives.map(d=>[d.id,d.name]),drive.id,id=>{filters.volume=id;render();});
  box.append(selectDrive,el("p","总容量 "+quantity(drive.total,"GiB")+"　·　可用 "+quantity(drive.free,"GiB")));
  const used=drive.total-drive.free, meter=el("div",undefined,"meter"), fill=el("i");
  fill.style.width=Math.min(100,Math.max(0,100*used/drive.total||0))+"%";meter.append(fill);box.append(meter,el("small","已用 "+quantity(used,"GiB"),"muted"));
  const list=card("占用空间的文件夹"), key=machine+"/"+drive.id;
  const state=driveScans.get(key);
  const scan=button(state?.loading?"正在计算…":state?.data?"重新扫描":"扫描此卷",async()=>{
    if (driveScans.get(key)?.loading) return;
    driveScans.set(key,{loading:true});render();
    try {
      const result=await nativeRequest({op:"diskScan",kind:"device",id:drive.id});
      driveScans.set(key,{data:result.rows,time:Date.now()});
    } catch(e) {driveScans.set(key,{error:e.message});}
    if (section==="storage") render();
  });
  scan.disabled=!!state?.loading || (!!drive.driveType&&drive.driveType!=="Fixed");list.append(scan);
  if (scan.disabled && !state?.loading) list.append(el("span","扫描适用于本地固定卷。","muted"));
  if (state?.error) list.append(el("p",state.error,"muted"));
  if (state?.data) {
    const meta=state.data.find(r=>r.kind==="scanInfo"), files=state.data.filter(r=>r.kind==="folder");
    list.append(el("p",clock(state.time)+" · "+(meta?.limited?"部分扫描":"扫描结束")+" · 已检查 "+(meta?.seen??"—")+" 项，跳过 "+(meta?.skipped??"—")+" 项。按已读文件的逻辑大小列出前 15 项。","muted"));
    const body=table(list,["根目录分组","已读大小"]);
    for (const file of files) row(body,[file.name,quantity(file.bytes/1048576,"MiB")]);
    if (!files.length) row(body,["未读到文件或目录"]);
  }
  area.append(box,list);
}
