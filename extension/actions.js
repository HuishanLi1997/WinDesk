"use strict";
const controlKinds={start:"启动这个服务",run:"现在运行一次",stop:"只停止这一次",enable:"重新启用此任务"};
function labelFor(item,action){
  if(item.kind==="service" && Object.values(modes).some(v=>v[0]===action)){
    return "启动方式改为"+Object.values(modes).find(v=>v[0]===action)[1];
  }
  if(action==="disable")return item.onLogon?"下次登录不再触发此任务":"暂停此任务的后续调度";
  return controlKinds[action]||action;
}
function effect(item,action){
  if(item.kind==="task"){
    if(action==="disable")return "将禁用整个任务，包含它的所有触发器。已经启动的程序会继续运行。";
    if(action==="enable")return "将重新允许这个任务按已配置的触发条件运行。";
    if(action==="stop")return "停止这个任务的运行实例，后续调度仍按原设置执行。";
    return "立即请求运行一次，原有的时间安排继续有效。";
  }
  if(action==="stop")return "现在停止这个服务。依赖它的功能可能暂时不可用，启动类型保持原值。";
  if(action==="start")return "现在请求启动这个服务。Windows 会检查依赖关系和运行权限。";
  return "从“"+modeName(item.startup)+"”"+labelFor(item,action)+"。本次变更只影响后续启动。";
}
function itemDetails(item){
  const b=dialog(item.name),pairs=[["类型",typeName[item.kind]],["标识",item.id],["当前状态",stateName(item.state)]];
  if(item.kind==="service")pairs.push(["启动类型",modeName(item.startup)],["运行账户",item.account],["程序",item.path||"待确认"],["服务来源",item.source||"待确认"],["判断依据",item.evidence||"待确认"]);
  else pairs.push(["启用",item.enabled?"是":"否"],["触发条件",item.triggers||"待确认"],["执行程序",(item.paths||[]).join("\n")||"待确认"],["上次 / 下次运行",(item.last||"—")+" / "+(item.next||"—")],["作者",item.author||"—"]);
  if(item.description)pairs.push(["说明",item.description]);fields(b,pairs);
  const actions=el("div",undefined,"actionrow");b.append(actions);
  function add(action){actions.append(button(labelFor(item,action),()=>prepareAction(item,action)));}
  if(item.kind==="task"){
    if(item.enabled&&item.canRun&&item.state==="ready")add("run");
    if(["running","queued"].includes(item.state))add("stop");
    add(item.enabled?"disable":"enable");
  }else{
    if(item.state==="stopped"&&item.startup!=="Disabled")add("start");
    if(item.canStop&&["running","paused"].includes(item.state))add("stop");
    const opts=Object.entries(modes).filter(([k])=>k!==item.startup).map(([,v])=>v);
    const s=select("新的启动方式",[["","选择启动方式"],...opts],"",v=>apply.disabled=!v);
    const apply=button("调整启动方式",()=>prepareAction(item,s.value));apply.disabled=true;actions.append(s,apply);
  }
}
function prepareAction(item,action,undo=null,elevated=false){
  const title=undo?"恢复原设置":labelFor(item,action),b=dialog(title);
  fields(b,[["目标",item.name],["标识",item.id],["本次影响",effect(item,action)]]);
  if(elevated)b.append(el("p","当前权限不足。继续后，Windows 会请求这一次操作所需的管理员授权。"));
  const buttons=el("div",undefined,"actionrow"), cancel=button("取消",()=>$("detail").close());
  buttons.append(cancel,button(elevated?"请求 Windows 授权":"确认执行",()=>perform(item,action,undo,elevated),"action primary"));b.append(buttons);cancel.focus();
}
function matchesBefore(expected,current,action){
  if(!current||current.kind!==expected.kind||norm(current.id)!==norm(expected.id))return false;
  if(current.kind==="task")return current.enabled===expected.enabled&&current.triggerKey===expected.triggerKey&&JSON.stringify((current.paths||[]).map(norm))===JSON.stringify((expected.paths||[]).map(norm))&&(!["run","stop"].includes(action)||current.state===expected.state);
  return norm(current.path)===norm(expected.path)&&current.startup===expected.startup&&(!["start","stop"].includes(action)||current.state===expected.state);
}
function reached(item,action,after){
  if(!after)return false;
  if(item.kind==="task"){
    if(action==="disable"||action==="enable")return after.enabled===(action==="enable");
    if(action==="run")return ["running","queued"].includes(after.state)||(after.last&&after.last!==item.last);
    return after.state==="ready"||after.state==="disabled";
  }
  if(action==="start"||action==="stop")return after.state===(action==="start"?"running":"stopped");
  return modes[after.startup]?.[0]===action;
}
async function currentItem(item){const r=await getList(item.kind);return r.rows.find(x=>norm(x.id)===norm(item.id));}
function busy(text){
  guarded=true;$("close").disabled=true;
  const b=$("dialogBody");b.replaceChildren(el("p",text));
}
function unbusy(){guarded=false;$("close").disabled=false;}
async function perform(item,action,undo,elevated){
  if(guarded)return;
  busy("正在核对 Windows 中的目标和当前设置…");
  let token, sent=false, finished=false;
  try{
    const current=await currentItem(item);
    if(!matchesBefore(item,current,action))throw Error("目标或设置已经改变。请关闭详情并刷新后核对。");
    if(undo){
      const latest=(await deviceHistory.read(machine)).operations.find(x=>x.id===undo.id);
      if(!latest||deviceHistory.restoreAction(latest,current)!==action)throw Error("原设置已经变动，无法按这条记录恢复。");
    }
    token=await deviceHistory.begin(machine,current,action);
    sent=true;
    await nativeRequest({op:"act",kind:item.kind,id:item.id,action,elevated});
    let after=await currentItem(item);
    if(!reached(current,action,after)&&["start","stop","run"].includes(action)){
      await new Promise(resolve=>setTimeout(resolve,900));after=await currentItem(item);
    }
    const verified=reached(current,action,after);
    records=await deviceHistory.finish(machine,token,verified?"verified":"uncertain",after);finished=true;
    if(verified&&undo)records=await deviceHistory.markRestored(machine,undo.id);
    const b=dialog(verified?"已在 Windows 中核实":"已提交，最终状态待核实");
    fields(b,[["目标",current.name],["操作",labelFor(current,action)],["读回状态",after?stateName(after.state):"暂不可读"],["读回设置",after?(after.kind==="task"?(after.enabled?"已启用":"已禁用"):modeName(after.startup)):"—"]]);
    b.append(button("查看操作记录",()=>{$("detail").close();go("changes");}));
    await refresh();
  }catch(e){
    if(token&&!finished){
      try{records=await deviceHistory.finish(machine,token,sent&&!e.code?"uncertain":"failed",null);}
      catch(journalError){say("操作记录待核实 · "+journalError.message);}
    }
    if(e.code==="access"&&!elevated)prepareAction(item,action,undo,true);
    else{
      const b=dialog("操作结果");b.append(el("p",e.message+(sent&&!e.code?" 请先核对 Windows 状态。":"")));
      await refresh();
    }
  }finally{unbusy();}
}
function wizardMenu(){
  const b=dialog("我想让电脑……");
  const options=[["登录后打开程序","task","login"],["定时运行程序","task","schedule"],["每个工作日提醒我备份","task","weekday"]];
  for(const [name,kind,template] of options)b.append(button(name,()=>startWizard(kind,template)));
  b.append(button("查看磁盘占用与清理建议",()=>{$("detail").close();go("storage");}));
}
async function startWizard(kind,template){
  if(guarded)return;
  dialog(kind==="task"?"新建计划任务":"注册服务");busy("请在本机 Windows 向导中填写设置并确认。");
  try{
    const result=await nativeRequest({op:"createDialog",kind,template});
    if(!result.createdId){$("detail").close();toast("已取消创建");return;}
    const item={id:result.createdId,kind,name:result.createdId};
    const token=await deviceHistory.begin(machine,item,kind==="task"?"create":"register");
    try{
      const actual=await currentItem(item);
      records=await deviceHistory.finish(machine,token,actual?"verified":"uncertain",actual);
      $("detail").close();await refresh();go(kind,{query:item.id});
      toast(actual?"已创建并在 Windows 中核实":"Windows 已返回标识，清单仍待核实");
    }catch(e){await deviceHistory.finish(machine,token,"uncertain",null);throw e;}
  }catch(e){
    const b=dialog("向导结果");b.append(el("p",e.message+" 请刷新清单核对结果。"));await refresh();
  }finally{unbusy();}
}
