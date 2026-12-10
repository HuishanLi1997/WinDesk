"use strict";

const serviceInstances = new WeakMap();
const driveScans = new Map();
const cleanupScans = new Map();
const cleanupCategories = {
  temp: {
    title: "临时文件",
    guidance: "已至少 7 天未修改的临时文件。先保存工作并关闭相关应用，再到 Windows「临时文件」核对可清理项。"
  },
  recycle: {
    title: "回收站",
    guidance: "打开桌面回收站，按「原位置」核对此盘的项目。先还原需要保留的文件，再删除确认丢弃的项目。删除后无法从回收站还原。"
  },
  downloads: {
    title: "下载中的大文件",
    guidance: "列出「下载」中单个至少 100 MiB 的文件。按文件名确认用途，想保留的可移到其他磁盘，用完的安装包可移入回收站。"
  },
  previousWindows: {
    title: "以前的 Windows 安装",
    guidance: "先检查 Windows.old 中是否有要保留的个人文件。移除后会失去回退到上一版本 Windows 的能力。确定保留当前版本后，可在 Windows「临时文件」中查看「以前的 Windows 安装」。"
  }
};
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

function cpuWindow(system) {
  if (system?.cpuWindowMs > 0) return (system.cpuWindowMs/1000).toLocaleString("zh-CN",{maximumFractionDigits:1})+" 秒平均";
  return system?.cpuSource === "formattedCounter" ? "Windows 性能计数器" : "整机忙碌时间";
}

function appDetails(app, sampleTime) {
  const body = dialog(app.name);
  fields(body, [
    ["采样时间",stamp(sampleTime)], ["程序路径",app.path||"当前权限下无法读取"],
    ["公司（文件版本）",app.publisher||"待确认"], ["应用 CPU",quantity(app.cpu,"%")],
    ["工作集总和",quantity(app.memory,"MiB")]
  ]);
  if (app.cpuKnown < app.processes.length) {
    body.append(el("p","本次有 "+app.cpuKnown+" / "+app.processes.length+" 个进程取得可比较的 CPU 读数，应用占用按这些进程合计。","muted"));
  }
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

let refreshProcessTable = null;
function processPage(area) {
  const box=card("按可执行文件归组"), tools=el("div",undefined,"toolbar");
  const status=el("p",undefined,"muted");
  const search=el("input");
  search.type="search";search.value=filters.query||"";search.placeholder="搜索程序、路径或 PID";search.setAttribute("aria-label",search.placeholder);
  const sort=select("应用排序",[["cpu","按 CPU 占用"],["memory","按内存占用"],["name","按程序名"]],filters.sort||"cpu",value=>{filters.sort=value;paint();});
  tools.append(search,sort,button("读取最新进程",async()=>{await refresh();}));box.append(tools,status);
  const body=table(box,["应用","进程数","CPU","工作集"]);
  function paint() {
    const apps=groupApps(live.process), sampledAt=live.process[0]?.cpuAt||samples.at(-1)?.time||Date.now();
    status.textContent="采样于 "+clock(sampledAt)+" · "+live.process.length+" 个进程 · 按整机逻辑处理器容量计算";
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
  refreshProcessTable=()=>{if (box.isConnected && !body.contains(document.activeElement)) paint();};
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
    if (key==="cpu") {
      box.append(el("p",cpuWindow(active.system)+" · 全部逻辑处理器的忙碌时间占比。前台约每 5 秒更新。","muted"));
      if (Number.isFinite(active.system.cpuUtility)) {
        box.append(el("p","CPU Utility "+quantity(active.system.cpuUtility,"%")+" · Windows 性能计数器最近一次读数，计入运行频率，可用于对照旧版任务管理器。","muted"));
      }
    }
    samplePlot(box,history,active,m.value,m.unit,Math.max(m.scale(active.system)||0,highest,1));
    const controls=el("div",undefined,"toolbar");
    if (peak) controls.append(button("查看峰值 · "+quantity(highest,m.unit),()=>{chosenSample=peak;render();}));
    if (chosenSample) controls.append(button("返回最新采样",()=>{chosenSample=null;render();}));
    box.append(controls);
  } else box.append(el("p","等待读取处理器和内存采样。","muted"));
  area.append(box);
  const ranks=card("采样时的 CPU 占用排名");
  if (active) ranks.append(el("span",clock(active.processTime||active.time),"muted"));
  if (!active?.apps.length) ranks.append(el("p","该时间点没有可读的进程 CPU 数据。","muted"));
  for (const app of active?.apps.slice(0,12)||[]) {
    const line=el("div",undefined,"wd-row");line.append(button(app.name,()=>appDetails(app,active.processTime||active.time),"link"),el("small",quantity(app.cpu,"%")));
    ranks.append(line);
  }
  area.append(ranks);
}

function cleanupSize(bytes) {
  if (!Number.isFinite(bytes)) return "大小未知";
  if (bytes >= 1073741824) return quantity(bytes/1073741824,"GiB");
  if (bytes >= 1048576) return quantity(bytes/1048576,"MiB");
  if (bytes >= 1024) return quantity(bytes/1024,"KiB");
  return quantity(bytes,"B");
}

function cleanupItem(item) {
  const info=cleanupCategories[item.category];
  const entry=el("article",undefined,"cleanup-item");
  entry.dataset.category=item.category;
  const heading=el("div",undefined,"cleanup-heading");
  let size=cleanupSize(item.bytes);
  if (item.category==="previousWindows" && !item.partial && !Number.isFinite(item.bytes)) size="大小请在 Windows 设置中查看";
  if (item.partial && Number.isFinite(item.bytes)) size="已测得 "+size;
  heading.append(el("h3",info.title),el("strong",size));
  entry.append(heading,el("p",info.guidance));
  if (item.path) {
    const location=item.category==="recycle"?"回收站所在卷":"位置";
    entry.append(el("span",location+" · "+item.path,"sub"));
  }
  const notes=[];
  if (Number.isFinite(item.count)) notes.push(item.count.toLocaleString("zh-CN")+" 项");
  if (item.partial) notes.push("部分项目未能核对，建议在 Windows 中复查。");
  if (notes.length) entry.append(el("small",notes.join(" · "),"muted"));
  if (item.examples?.length) {
    const examples=el("details"), list=el("ul");
    examples.append(el("summary","查看文件示例（"+item.examples.length+"）"));
    for (const file of item.examples) {
      const line=el("li");
      line.append(el("span",file.name),el("span",cleanupSize(file.bytes)));
      list.append(line);
    }
    examples.append(list);entry.append(examples);
  }
  return entry;
}

function cleanupCard(drive) {
  const box=card("清理建议");
  box.id="cleanup-analysis";
  const key=machine+"/"+(drive?.id||"");
  box.dataset.volumeKey=key;
  const state=cleanupScans.get(key);
  let unavailable="";
  if (!drive) unavailable="请连接本机组件，刷新清单后选择一个本地固定卷。";
  else if (!cleanupSupported) unavailable="请运行新版 install.cmd 更新本机组件，重新加载扩展后再分析。";
  else if (drive.driveType!=="Fixed") unavailable="清理建议适用于本地固定卷，请切换磁盘。";

  const analyze=button("分析清理建议",async()=>{
    if (unavailable || cleanupScans.get(key)?.loading) return;
    cleanupScans.set(key,{loading:true});render();
    try {
      const result=await nativeRequest({op:"cleanupAdvice",kind:"device",id:drive.id});
      const rows=result.rows.filter(r=>r.kind==="cleanup" && Object.hasOwn(cleanupCategories,r.category));
      cleanupScans.set(key,{rows,time:Date.now()});
    } catch(error) {
      cleanupScans.set(key,{error:error.message});
    }
    if ($("cleanup-analysis")?.dataset.volumeKey===key) render();
  },"action primary");
  analyze.id="analyze-cleanup";
  analyze.disabled=Boolean(unavailable || state?.loading);
  const header=el("div",undefined,"cleanup-heading");
  header.append(box.firstElementChild,analyze);
  const status=el("p",undefined,"muted cleanup-status");
  status.setAttribute("role","status");
  box.append(header,status);

  if (unavailable) status.textContent=unavailable;
  else if (state?.loading) {
    analyze.textContent="正在分析…";
    status.textContent="正在检查 "+drive.name+" 上的清理项目…";
  } else if (state?.error) {
    analyze.textContent="重试分析";
    status.textContent="分析失败 · "+state.error;
  } else if (state?.rows) {
    analyze.textContent="重新分析";
    const empty=state.rows.filter(item=>!item.partial && item.count===0 && item.bytes===0);
    status.textContent=drive.name+" · "+stamp(state.time)+" · "+(empty.length===state.rows.length
      ?"此卷的已检查范围内没有找到清理候选。"
      :"按已读文件的逻辑大小估算，实际释放空间以 Windows 为准。");
    for (const item of state.rows) {
      if (!empty.includes(item)) box.append(cleanupItem(item));
    }
    if (empty.length) box.append(el("p","未找到匹配文件 · "+empty.map(item=>cleanupCategories[item.category].title).join("、"),"muted"));
  } else {
    status.textContent="检查 "+drive.name+" 上的临时文件、回收站、下载大文件和旧版 Windows 安装。分析仅读取文件信息。";
  }
  box.append(el("p","要处理系统盘的临时文件，按 Win + I 打开 Windows 设置 → 系统 → 存储 → 临时文件，核对并勾选想清理的类别。","cleanup-help"));
  return box;
}

function storagePage(area) {
  const box=card("本机卷容量"), drives=live.device.filter(d=>d.kind==="drive");
  if (!drives.length) {box.append(el("p","当前没有可读取的本地卷。","muted"));area.append(box,cleanupCard());return;}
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
  area.append(box,deepStorageCard(drive),cleanupCard(drive),list);
}
