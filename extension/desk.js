"use strict";
const $ = id => document.getElementById(id);
const sections={overview:"设备总览",service:"系统服务",task:"计划任务",all:"全部项目",stars:"已收藏",process:"进程与应用",performance:"性能",storage:"存储空间",changes:"设备变更"};
const typeName={service:"系统服务",task:"计划任务",device:"设备",process:"进程"};
const states={running:"运行中",ready:"就绪",queued:"排队中",disabled:"已禁用",stopped:"已停止",paused:"已暂停","start pending":"正在启动","stop pending":"正在停止","continue pending":"正在恢复","pause pending":"正在暂停",unknown:"未知"};
const modes={Auto:["auto","自动"],Delayed:["delayed","延迟自动"],Manual:["manual","手动"],Disabled:["disable","禁用"]};
const live={service:[],task:[],process:[],device:[]}, ready=new Set(), samples=[], fav=new Set();
let section="overview", filters={}, machine="", apiLevel=0, records={events:[],operations:[],baselineAt:null}, since=0, historyOK=false;
let fullRead=null, resourceRead=null, chosenSample=null, guarded=false, toastTimer;
let cleanupSupported=false;
let deepSupported=false;
function el(tag,text,cls){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;}
function button(text,fn,cls="action"){const b=el("button",text,cls);b.type="button";b.onclick=fn;return b;}
function card(title){const b=el("section",undefined,"wd-card");b.append(el("h2",title));return b;}
function toast(text){clearTimeout(toastTimer);$("toast").textContent=text;$("toast").hidden=false;toastTimer=setTimeout(()=>$("toast").hidden=true,5000);}
function say(text){$("notice").textContent=text;$("notice").hidden=!text;}
function dialog(title){
  const d=$("detail");$("dialogTitle").textContent=title;$("dialogBody").replaceChildren();
  if(!d.open)d.showModal();return $("dialogBody");
}
function fields(parent,pairs){const dl=el("dl");for(const [key,val] of pairs)dl.append(el("dt",key),el("dd",val??"待确认"));parent.append(dl);}
function table(parent,columns){const sc=el("div",undefined,"tablebox"),t=el("table"),h=t.createTHead().insertRow();for(const k of columns)h.append(el("th",k));sc.append(t);parent.append(sc);return t.createTBody();}
function row(body,cells){const tr=body.insertRow();for(const value of cells){const td=tr.insertCell();if(value instanceof Node)td.append(value);else td.textContent=value??"—";}return tr;}
function select(label,options,value,change){
  const s=el("select");s.setAttribute("aria-label",label);
  for(const [id,title] of options)s.add(new Option(title,id));s.value=value||"";s.onchange=()=>change(s.value);return s;
}
const norm=path=>String(path||"").replaceAll("/","\\").toLowerCase();
const stateName=value=>states[value]||value||"未知";
const modeName=value=>modes[value]?.[1]||value||"未知";
const clock=time=>new Date(time).toLocaleTimeString("zh-CN");
const stamp=time=>new Date(time).toLocaleString("zh-CN");
function timeOfVisit(name){return "visit/"+encodeURIComponent(name);}
function starKey(item){return "fav/"+item.kind+"/"+item.id.toLowerCase();}
function go(next,initial={}){section=next;filters={...initial};chosenSample=null;render();}
function render(){
  const overview=section==="overview";
  $("heading").textContent=sections[section];
  $("crumb").textContent=overview?"我的设备":sections[section];
  $("date").textContent=new Intl.DateTimeFormat("zh-CN",{dateStyle:"full"}).format(new Date());
  $("banner").hidden=!overview;
  $("mobileSection").value=section;
  $("serviceBtn").hidden=!overview;
  $("newTask").hidden=!overview;
  for(const b of document.querySelectorAll("[data-nav]")){
    if(b.dataset.nav===section)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current");
  }
  const area=$("workspace");
  if(overview){renderDashboard(area);return;}
  area.replaceChildren();
  if(!ready.size){
    area.append(el("p","本机清单暂不可用。连接组件后请刷新。","muted"));
    return;
  }
  if(section==="performance")monitorPage(area);
  else if(section==="storage")storagePage(area);
  else if(section==="process")processPage(area);
  else if(section==="changes")historyPage(area);
  else inventoryPage(area);
}
async function getList(kind){
  const continued=cpuSampling.canContinue(kind,machine);
  const r=await nativeRequest(continued?{op:"list",kind,sample:"counter"}:{op:"list",kind});
  if(r.apiLevel!==2)throw Error("请使用本版 install.cmd 更新本机组件，并重新加载扩展。");
  if(machine&&machine!==r.machine)throw Error("设备名称已变化，请重新打开管理台。");
  cpuSampling.apply(kind,r,continued);
  return r;
}
function addSample(){
  const system=live.device.find(x=>x.kind==="system");
  if(!system||!ready.has("device"))return;
  const apps=ready.has("process")?groupApps(live.process):[];
  samples.push({time:system.cpuAt||Date.now(),processTime:live.process[0]?.cpuAt,system,apps:apps.filter(a=>a.cpu!==null).sort((a,b)=>b.cpu-a.cpu).slice(0,12)});
  if(samples.length>60)samples.shift();

}
async function refresh(){
  if(fullRead)return fullRead;
  fullRead=(async()=>{
    $("refresh").disabled=true;if(resourceRead)await resourceRead;
    const sampledAt=Date.now(), kinds=Object.keys(live),outcomes=await Promise.allSettled(kinds.map(getList));
    const warnings=[],complete={},partial=[];ready.clear();cleanupSupported=false;deepSupported=false;
    outcomes.forEach((out,i)=>{
      const k=kinds[i];if(out.status==="rejected"){live[k]=[];warnings.push(typeName[k]+"读取失败 · "+out.reason.message);return;}
      const r=out.value;machine=r.machine;apiLevel=r.apiLevel;ready.add(k);live[k]=r.rows;
      if(k==="device")cleanupSupported=r.supportsCleanup===true;
      if(k==="device")deepSupported=r.supportsDeepScan===true;
      if(r.skipped){warnings.push(typeName[k]+"有 "+r.skipped+" 个项目或目录不可读；只比较可见项目。");partial.push(k);}
      if(k!=="process")complete[k]=r.rows;
    });
    bindServicePids(live.service,live.process);
    historyOK=false;
    if(machine&&ready.size){
      try{
        if(!since){const key=timeOfVisit(machine), prev=(await chrome.storage.local.get(key))[key];since=Number(prev)||Date.now();await chrome.storage.local.set({[key]:Date.now()});}
        records=await deviceHistory.observe(machine,complete,sampledAt,partial);historyOK=true;
      }catch(e){warnings.push("本地变更记录暂不可用 · "+e.message);}
    }
    addSample();say(warnings.join("\n"));$("machine").textContent=machine||"未连接";$("setup").open=!ready.size;
    $("status").textContent=ready.size?(warnings.length?"部分可用":"已连接"):"本机组件不可用";
    $("computer").textContent=ready.size?machine:"";
    $("lastRead").textContent=ready.size?"清单更新 "+clock(Date.now()):"";
    $("processCount").textContent=ready.has("process")?live.process.length+" 个进程":"";
    $("newTask").disabled=!ready.has("task");
    $("wizard").disabled=!ready.size;render();
  })().finally(()=>{fullRead=null;$("refresh").disabled=false;});
  return fullRead;
}
async function sample(){
  if(document.hidden||guarded||$("detail").open||fullRead||resourceRead||!ready.has("device")||!["overview","process","performance"].includes(section))return;
  resourceRead=(async()=>{
    const [device,process]=await Promise.allSettled([getList("device"),getList("process")]);
    if(device.status!=="fulfilled"){say("采样中断 · "+device.reason.message);return;}
    live.device=device.value.rows;
    cleanupSupported=device.value.supportsCleanup===true;
    deepSupported=device.value.supportsDeepScan===true;
    if(process.status==="fulfilled"){live.process=process.value.rows;ready.add("process");}
    else{live.process=[];ready.delete("process");say("本次进程采样不可用 · "+process.reason.message);}
    addSample();
    $("processCount").textContent=ready.has("process")?live.process.length+" 个进程":"";
    if(!guarded&&!$("detail").open){
      if(section==="overview")renderDashboard($("workspace"));
      else if(section==="process")refreshProcessTable?.();
      else if(section==="performance"&&!chosenSample&&!$("workspace").contains(document.activeElement))render();
    }
  })().finally(()=>{resourceRead=null;});
  return resourceRead;
}
function inventoryPage(area){
  const b=card(sections[section]),tools=el("div",undefined,"toolbar");
  if(["service","task"].includes(section))b.append(button(section==="task"?"新建计划任务":"注册服务",()=>startWizard(section,"custom")));
  const search=el("input");search.type="search";search.placeholder="搜索名称、路径或内部名称";search.setAttribute("aria-label",search.placeholder);search.value=filters.query||"";
  const controls={};
  function filterMenu(key,label,options){controls[key]=select(label,[["",label],...options],filters[key],v=>{filters[key]=v;page=0;paint();});tools.append(controls[key]);}
  if(section==="service"){
    const quick=el("div",undefined,"toolbar");
    for(const [title,f] of [["运行中的服务",{state:"running"}],["Windows 组件",{source:"Windows 组件"}],["自行注册",{source:"自行注册"}]]){
      quick.append(button(title,()=>go("service",f)));
    }
    b.append(quick);
  }
  tools.append(search);let page=0;
  filterMenu("state","全部状态",Object.entries(states));
  if(section==="service"){
    filterMenu("source","全部来源",["Windows 组件","自行注册","第三方软件","待确认"].map(x=>[x,x]));
    filterMenu("startup","全部启动类型",Object.entries(modes).map(([k,v])=>[k,v[1]]));
    filterMenu("account","全部运行账户",[...new Set(live.service.map(x=>x.account).filter(Boolean))].sort().map(x=>[x,x]));
  }
  b.append(tools);const body=table(b,["名称","状态","类型 / 启动","收藏"]),footer=el("div",undefined,"toolbar");b.append(footer);area.append(b);
  function paint(){
    const q=search.value.toLowerCase().trim();const rows=[...live.service,...live.task].filter(x=>(section==="all"||section==="stars"||x.kind===section)&&(section!=="stars"||fav.has(starKey(x)))&&(!filters.state||filters.state===x.state)&&(!filters.source||filters.source===(x.source||"待确认"))&&(!filters.startup||filters.startup===x.startup)&&(!filters.account||filters.account===x.account)&&[x.id,x.name,x.path,...(x.paths||[])].some(v=>String(v||"").toLowerCase().includes(q))).sort((a,b)=>a.name.localeCompare(b.name,"zh-CN"));
    page=Math.min(page,Math.max(0,Math.ceil(rows.length/40)-1));body.replaceChildren();
    for(const item of rows.slice(page*40,page*40+40)){
      const name=el("div");name.append(button(item.name,()=>itemDetails(item),"link"),el("span",item.id,"sub"));
      const key=starKey(item), star=button(fav.has(key)?"★":"☆",async()=>{try{if(fav.has(key)){await chrome.storage.local.remove(key);fav.delete(key);}else{await chrome.storage.local.set({[key]:true});fav.add(key);}paint();}catch(e){toast(e.message);}});
      star.setAttribute("aria-label","收藏 "+item.name);star.setAttribute("aria-pressed",String(fav.has(key)));
      row(body,[name,stateName(item.state),item.kind==="task"?"计划任务 · "+(item.next||"无下次时间"):modeName(item.startup),star]);
    }
    const prev=button("上一页",()=>{page--;paint();}),next=button("下一页",()=>{page++;paint();});prev.disabled=page<1;next.disabled=(page+1)*40>=rows.length;
    footer.replaceChildren(el("span",rows.length+" 项 · 第 "+(page+1)+" 页","muted"),prev,next);
  }
  search.oninput=()=>{filters.query=search.value;page=0;paint();};paint();
}
function historyPage(area){
  const changes=card("观测到的变化");
  changes.append(el("p",records.baselineAt?"首次基线 "+stamp(records.baselineAt)+" · 完整刷新时比较设备清单":"等待首次完整读取。"));
  for(const e of records.events.slice(0,100))changes.append(el("div",stamp(e.time)+"　"+e.text,"logentry"));
  if(!records.events.length)changes.append(el("p","目前没有可比较的变化。"));
  const actions=card("WinDesk 操作记录");
  for(const op of records.operations){
    const line=el("div",undefined,"logentry");line.append(el("span",stamp(op.time)+"　"+op.text+" · "+(op.restoredAt?"已恢复":({pending:"待核对",verified:"已核实",failed:"未完成",uncertain:"结果待核实"}[op.status]||op.status))));
    if(["auto","manual","delayed","disable","enable"].includes(op.action)&&op.before){
      const fmt=value=>!value?"待核实":op.kind==="service"?modeName(value.startup):value.enabled===true?"已启用":value.enabled===false?"已禁用":"待确认";
      line.append(el("span","操作前 "+fmt(op.before)+" → 读回 "+fmt(op.after),"sub"));
    }
    const current=live[op.kind]?.find(r=>norm(r.id)===norm(op.itemId));
    const undo=current&&deviceHistory.restoreAction(op,current);
    if(undo)line.append(button("恢复原设置",()=>prepareAction(current,undo,op)));actions.append(line);
  }
  if(!records.operations.length)actions.append(el("p","在管理台执行的操作会记录在这里。"));
  area.append(changes,actions);
}
function init(){
  const navigation=[
    ["overview","我的仪表盘","dashboard","menu"],["performance","性能监控","pulse","menu"],
    ["process","后台应用","sliders","menu"],["storage","存储空间","drive","menu"],
    ["service","系统服务","services","manage"],["task","计划任务","calendar","manage"],
    ["changes","变更记录","history","manage"],["all","全部项目","all","manage"],["stars","已收藏","stars","manage"]
  ];
  for(const [id,name,glyph,group] of navigation){
    const nav=button("",()=>go(id),"");nav.dataset.nav=id;
    nav.append(icon(glyph),document.createTextNode(name));$(group).append(nav);
    $("mobileSection").add(new Option(name,id));
  }
  $("mobileSection").onchange=()=>go($("mobileSection").value);
  $("serviceBtn").onclick=()=>go("service");
  $("newTask").onclick=()=>startWizard("task","custom");
  initAppearance();
  render();
  $("close").onclick=()=>$("detail").close();$("detail").oncancel=e=>{if(guarded)e.preventDefault();};$("refresh").onclick=refresh;$("wizard").onclick=wizardMenu;
  chrome.storage.local.get(null).then(v=>{for(const k of Object.keys(v))if(k.startsWith("fav/")&&v[k])fav.add(k);}).catch(e=>toast(e.message));
  refresh();setInterval(sample,5000);
  document.addEventListener("visibilitychange",()=>{if(!document.hidden&&!guarded&&!$("detail").open)refresh();});
}
document.addEventListener("DOMContentLoaded",init);
