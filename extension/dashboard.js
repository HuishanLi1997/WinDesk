"use strict";

let activeDashboard = null;

function renderDashboard(area) {
  if (!activeDashboard || !area.contains(activeDashboard.root)) {
    activeDashboard?.disconnect();
    activeDashboard = buildDashboard(area);
  }
  activeDashboard.update();
}

function buildDashboard(area) {
  const root = el("div", undefined, "columns");
  // Only static markup is assigned here. Machine data is inserted via textContent.
  root.innerHTML = `
    <div class="content">
      <section class="stats" aria-label="资源概况"></section>
      <section class="card" id="chart">
        <div class="cardhead"><h3>CPU 活动趋势</h3><div class="switcher" aria-label="采样时段">
          <button type="button" data-period="60" aria-pressed="true">1 分钟</button>
          <button type="button" data-period="300" aria-pressed="false">5 分钟</button>
        </div></div>
        <div class="trend"><canvas id="plot" tabindex="0" role="slider" aria-label="CPU 历史采样，使用左右方向键选择" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"></canvas></div>
        <div class="cardfoot"><span class="key"><i></i><span id="sampleLabel"></span></span>
          <div class="flex"><button id="latestSample" type="button" class="textbtn" hidden>返回最新</button>
          <button id="peak" type="button" class="textbtn">查看峰值 →</button></div></div>
      </section>
      <section class="card" id="process"><div class="cardhead"><h3>后台应用</h3><span class="meta" id="ranksAt"></span></div><div id="rank"></div></section>
    </div>
    <aside class="aside">
      <section class="card" id="calendar"><div class="cardhead"><h3>任务日历</h3><span id="calendarIcon"></span></div>
        <div class="calendar-head"><strong id="month"></strong><div class="arrows">
          <button type="button" class="arrow" id="prevMonth" aria-label="上个月">‹</button>
          <button type="button" class="arrow" id="nextMonth" aria-label="下个月">›</button>
        </div></div>
        <div class="week" aria-hidden="true"></div><div class="days" id="days"></div>
        <div class="schedule schedule-list" id="schedule" aria-live="polite"></div>
      </section>
      <section class="card" id="changes"><div class="cardhead"><h3>设备变更</h3><span class="badge" id="changeCount"></span></div><div id="recentEvents"></div></section>
    </aside>`;
  area.replaceChildren(root);
  const find = selector => root.querySelector(selector);
  const stats = find(".stats");
  const tiles = {};
  for (const [key, label, symbol, sectionName] of [
    ["cpu", "处理器", "chip", "performance"], ["memory", "内存", "memory", "performance"],
    ["disk", "本地磁盘", "drive", "storage"]
  ]) {
    const tile = button("", () => go(sectionName, key === "disk" ? {volume: tile.dataset.drive} : {metric:key}), "metric");
    tile.dataset.metric = key;
    const caption = el("span", undefined, "caption"), title = el("span", label);
    caption.append(icon(symbol), title);
    const value = el("span", undefined, "value"), number = el("span"), unit = el("em");
    value.append(number, unit);
    const track = el("span", undefined, "mini" + (key === "memory" ? " slate" : ""));
    track.style.display = "block";
    const fill = el("i"), detail = el("small");
    track.append(fill);
    tile.append(caption, value, track, detail); stats.append(tile);
    tiles[key] = {tile, title, number, unit, fill, detail};
  }

  function metric(key, percent, description) {
    const tile = tiles[key], valid = Number.isFinite(percent);
    tile.number.textContent = valid ? Math.round(percent) : "—";
    tile.unit.textContent = valid ? "%" : "";
    tile.detail.textContent = description;
    tile.fill.style.width = (valid ? Math.max(0, Math.min(100, percent)) : 0) + "%";
  }

  function updateMetrics() {
    const system = live.device.find(r => r.kind === "system");
    metric("cpu", system?.cpu, cpuWindow(system));
    const memoryAvailable = Number.isFinite(system?.memUsed) && system.memTotal > 0;
    metric("memory", memoryAvailable ? 100 * system.memUsed / system.memTotal : null,
      memoryAvailable ? quantity(system.memUsed, "").trim() + " / " + quantity(system.memTotal, "GiB") : "暂无内存数据");
    const drives = live.device.filter(r => r.kind === "drive");
    const drive = drives.find(r => /^C:/i.test(r.id)) || drives[0];
    const hasCapacity = drive?.total > 0 && Number.isFinite(drive.free);
    tiles.disk.title.textContent = drive ? "磁盘 " + drive.name : "本地磁盘";
    tiles.disk.tile.dataset.drive = drive?.id || "";
    const used = hasCapacity ? drive.total - drive.free : null;
    metric("disk", hasCapacity ? 100 * used / drive.total : null,
      hasCapacity ? quantity(used, "").trim() + " / " + quantity(drive.total, "GiB") : "暂无容量数据");
  }

  const curve = createDashboardCurve(root);
  const calendar = createTaskCalendar(root);
  const events = find("#recentEvents");
  let previousEvents, previousSince, previousHistoryOK;
  function updateEvents() {
    if (previousEvents === records.events && previousSince === since && previousHistoryOK === historyOK) return;
    previousEvents = records.events; previousSince = since; previousHistoryOK = historyOK;
    const changes = records.events.filter(e => e.time >= since);
    find("#changeCount").textContent = historyOK ? changes.length + " 条" : "未读取";
    events.replaceChildren();
    for (const ev of changes.slice(0, 3)) {
      const item = button("", () => go("changes"), "event");
      item.append(el("time", stamp(ev.time)), document.createTextNode(ev.text)); events.append(item);
    }
    if (!historyOK || !changes.length) {
      events.append(el("p", historyOK ? "自上次查看以来，暂无已记录的变化。" : "等待设备变更记录。", "meta"));
    }
    events.append(button("查看全部记录 →", () => go("changes"), "textbtn"));
  }
  return {
    root, update() { updateMetrics(); curve.update(); calendar.update(); updateEvents(); },
    disconnect: curve.disconnect
  };
}

function createDashboardCurve(root) {
  const plot = root.querySelector("#plot"), rank = root.querySelector("#rank");
  const label = root.querySelector("#sampleLabel"), ranksAt = root.querySelector("#ranksAt");
  const peakButton = root.querySelector("#peak"), latest = root.querySelector("#latestSample");
  const periodButtons = root.querySelectorAll("[data-period]");
  const left = 43, rightMargin = 13, top = 13, bottomMargin = 24;
  let seconds = 60, windowEnd = 0, points = [], pinned = false, rankedSample;
  let selected = null;

  function bounds() {
    const {width,height} = plot.getBoundingClientRect();
    return {width,height, right:Math.max(left+1,width-rightMargin),bottom:Math.max(top+1,height-bottomMargin)};
  }
  function draw() {
    if (!plot.isConnected) return;
    const {width,height,right,bottom} = bounds();
    if (width < 60 || height < 45) return;
    const ctx = plot.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    plot.width = Math.round(width*dpr); plot.height = Math.round(height*dpr);
    ctx.scale(dpr,dpr);
    const css=getComputedStyle(plot);
    const color=(name,fallback)=>css.getPropertyValue(name).trim() || fallback;
    const stroke=color("--stroke","#7655d0"), muted=color("--sub","#5b5b70");
    const start=windowEnd-seconds*1000;
    const x=s=>left+(right-left)*(s.time-start)/(seconds*1000);
    const y=s=>bottom-(bottom-top)*Math.max(0,Math.min(100,s.system.cpu))/100;
    ctx.font='13px "Segoe UI","Microsoft YaHei",sans-serif';
    ctx.lineWidth=1;ctx.strokeStyle=color("--line","#dbdae5");ctx.fillStyle=muted;ctx.setLineDash([3,4]);
    for (const v of [0,50,100]) {
      const yy=bottom-(bottom-top)*v/100;
      ctx.fillText(v+"%",1,yy+4);ctx.beginPath();ctx.moveTo(left,yy);ctx.lineTo(right,yy);ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const [position,text,align] of [[left,"−"+seconds+" 秒","left"],[(right+left)/2,"−"+(seconds/2)+" 秒","center"],[right,"最近采样","right"]]) {
      ctx.textAlign=align;ctx.fillText(text,position,height-3);
    }
    if (!points.length) return;
    const segments=[];
    for (const point of points) {
      const last=segments.at(-1);
      // Avoid drawing a continuous line over time spent in a background tab.
      if (!last || point.time-last.at(-1).time>15000) segments.push([point]);
      else last.push(point);
    }
    for (const segment of segments) {
      ctx.beginPath();ctx.moveTo(x(segment[0]),y(segment[0]));
      for (let i=1;i<segment.length;i++) {
        const a=segment[i-1],b=segment[i],mid=(x(a)+x(b))/2;
        ctx.bezierCurveTo(mid,y(a),mid,y(b),x(b),y(b));
      }
      ctx.strokeStyle=stroke;ctx.lineWidth=2.5;ctx.stroke();
      ctx.lineTo(x(segment.at(-1)),bottom);ctx.lineTo(x(segment[0]),bottom);ctx.closePath();
      const fade=ctx.createLinearGradient(0,top,0,bottom);fade.addColorStop(0,stroke);fade.addColorStop(1,"transparent");
      ctx.fillStyle=fade;ctx.globalAlpha=.24;ctx.fill();ctx.globalAlpha=1;
      if(segment.length===1){ctx.fillStyle=stroke;ctx.beginPath();ctx.arc(x(segment[0]),y(segment[0]),2.6,0,2*Math.PI);ctx.fill();}
    }
    if(selected && Number.isFinite(selected.system.cpu)){
      ctx.fillStyle=color("--paper","#fff");ctx.strokeStyle=stroke;ctx.lineWidth=2;
      ctx.beginPath();ctx.arc(x(selected),y(selected),4,0,2*Math.PI);ctx.fill();ctx.stroke();
    }
  }
  function updateRank(sample) {
    if (rankedSample === sample && rank.childElementCount) return;
    rankedSample=sample;rank.replaceChildren();
    ranksAt.textContent=sample ? clock(sample.processTime||sample.time)+" · 按 CPU 排序" : "按 CPU 排序";
    const apps=sample?.apps || [];
    if (!apps.length) { rank.append(el("p","本次采样暂无可核实的进程排名。","meta")); return; }
    for (const app of apps.slice(0,4)) {
      const b=button("",()=>appDetails(app,sample.processTime||sample.time),"rankrow");
      const bar=el("span",undefined,"bar"),fill=el("i");
      fill.style.width=Math.min(100,100*app.cpu/(apps[0].cpu||1))+"%";bar.append(fill);
      b.append(el("b",app.name),bar,el("span",quantity(app.cpu,"%"),"pct"));rank.append(b);
    }
  }
  function showSelection() {
    const index=points.indexOf(selected);
    plot.setAttribute("aria-valuemax",String(Math.max(0,points.length-1)));
    plot.setAttribute("aria-valuenow",String(Math.max(index,0)));
    const readout=selected && Number.isFinite(selected.system.cpu)
      ? clock(selected.time)+" · "+quantity(selected.system.cpu,"%") : "暂无 CPU 利用率";
    plot.setAttribute("aria-valuetext",readout);
    label.textContent=readout;latest.hidden=!pinned;peakButton.disabled=!points.length;
    updateRank(selected);draw();
  }
  function pick(point) {
    if (!point) return;
    pinned=true;selected=point;chosenSample=point;showSelection();
  }
  function update() {
    if(pinned){showSelection();return;}
    const last=samples.at(-1);
    windowEnd=last?.time || Date.now();points=samples.filter(s=>s.time>=windowEnd-seconds*1000 && Number.isFinite(s.system.cpu));
    // Keep the app under the user's pointer/keyboard stable until they leave this list.
    if(rank.contains(document.activeElement) && rankedSample && rankedSample!==last){
      if (points.includes(rankedSample)) {pick(rankedSample);return;}
    }
    selected=last||null;
    showSelection();
  }
  for (const b of periodButtons) b.onclick=()=>{
    seconds=Number(b.dataset.period);
    for(const other of periodButtons)other.setAttribute("aria-pressed",String(other===b));
    pinned=false;chosenSample=null;update();
  };
  latest.onclick=()=>{pinned=false;chosenSample=null;update();plot.focus();};
  peakButton.onclick=()=>pick(points.reduce((best,s)=>!best || s.system.cpu>best.system.cpu?s:best,null));
  plot.onpointerdown=e=>{
    if(!points.length)return;
    const {right}=bounds(),px=e.clientX-plot.getBoundingClientRect().left;
    const target=windowEnd-seconds*1000+(px-left)/(right-left)*seconds*1000;
    pick(points.reduce((best,p)=>Math.abs(p.time-target)<Math.abs(best.time-target)?p:best));
  };
  plot.onkeydown=e=>{
    if(!points.length || !["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;
    e.preventDefault();
    let index=points.indexOf(selected);
    if(e.key==="Home")index=0;
    else if(e.key==="End")index=points.length-1;
    else index=Math.max(0,Math.min(points.length-1,index+(e.key==="ArrowLeft"?-1:1)));
    pick(points[index]);
  };
  const observer=new ResizeObserver(draw);observer.observe(plot);
  document.addEventListener("windesktheme",draw);
  return {update,disconnect(){observer.disconnect();document.removeEventListener("windesktheme",draw);}};
}

function createTaskCalendar(root) {
  const bySelector=s=>root.querySelector(s), days=bySelector("#days"), schedule=bySelector("#schedule");
  bySelector("#calendarIcon").append(icon("calendar"));
  bySelector(".week").append(...Array.from("一二三四五六日",c=>el("span",c)));
  const today=new Date();
  let year=today.getFullYear(), month=today.getMonth(), day=today.getDate();
  let byDay=new Map(), currentRows, hadTasks, expanded=false;
  const keyFor=n=>[year,String(month+1).padStart(2,"0"),String(n).padStart(2,"0")].join("-");
  function updateSchedule() {
    const tasks=byDay.get(keyFor(day))||[];
    schedule.replaceChildren();
    if(!tasks.length){
      schedule.append(el("span",hadTasks?day+" 日 · 暂无已知的下次运行":"等待任务清单。","meta"));return;
    }
    schedule.append(el("span",day+" 日 · 下次运行","meta"));
    for (const task of (expanded?tasks:tasks.slice(0,3))) {
      const b=button("",()=>itemDetails(task),"textbtn");
      b.append(el("time",task.next.slice(11,16)),document.createTextNode("　"+task.name));schedule.append(b);
    }
    if(tasks.length>3) schedule.append(button(expanded?"收起":"查看全部 "+tasks.length+" 项",()=>{expanded=!expanded;updateSchedule();schedule.lastChild.focus();},"textbtn"));
  }
  function monthGrid() {
    const first=(new Date(year,month,1).getDay()+6)%7, last=new Date(year,month+1,0).getDate();
    bySelector("#month").textContent=year+" 年 "+(month+1)+" 月";
    days.replaceChildren();
    for(let i=0;i<first;i++)days.append(el("span"));
    for(let n=1;n<=last;n++){
      const b=button(String(n),()=>{
        day=n;expanded=false;
        for(const cell of days.querySelectorAll("button"))cell.setAttribute("aria-pressed",String(cell===b));
        updateSchedule();
      },"");
      const tasks=byDay.get(keyFor(n))||[];
      b.dataset.has=String(tasks.length>0);b.setAttribute("aria-label",keyFor(n)+(tasks.length?"，"+tasks.length+" 项下次运行":""));
      b.setAttribute("aria-pressed",String(n===day));days.append(b);
    }
    updateSchedule();
  }
  function monthStep(step) {
    const target=new Date(year,month+step,1);
    year=target.getFullYear();month=target.getMonth();day=1;expanded=false;monthGrid();
  }
  bySelector("#prevMonth").onclick=()=>monthStep(-1);
  bySelector("#nextMonth").onclick=()=>monthStep(1);
  function update(){
    if(currentRows===live.task && hadTasks===ready.has("task"))return;
    currentRows=live.task;hadTasks=ready.has("task");byDay=new Map();
    for(const task of currentRows){
      if(!task.enabled || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d/.test(task.next))continue;
      const key=task.next.slice(0,10);
      if(!byDay.has(key))byDay.set(key,[]);
      byDay.get(key).push(task);
    }
    for(const list of byDay.values())list.sort((a,b)=>a.next.localeCompare(b.next)||a.name.localeCompare(b.name,"zh-CN"));
    const previousFocus=days.contains(document.activeElement)?document.activeElement.textContent:null;
    monthGrid();
    if(previousFocus)Array.from(days.querySelectorAll("button")).find(b=>b.textContent===previousFocus)?.focus({preventScroll:true});
  }
  return {update};
}
