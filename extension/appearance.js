"use strict";
const iconPaths={brand:"M4 7l4 11 4-9 4 9 4-13",dashboard:"M3.5 4h7v7h-7z M14 4h6.5v4.5H14z M14 12h6.5v8H14z M3.5 15h7v5h-7z",pulse:"M2 13h5l3-8 4 14 3-8h5",sliders:"M3 6h10m4 0h4 M3 12h3m4 0h11 M3 18h12m4 0h2 M13 4v4 M7 10v4 M16 16v4",drive:"M3 14l3-8h12l3 8v5H3z M3 14h18 M16 16.5h2",services:"M3 4h18v6H3z M3 14h18v6H3z M6 7h2 M6 17h2",calendar:"M4 6h16v14H4z M7 3v5 M17 3v5 M4 10h16",history:"M3 10a9 9 0 1 1 1 7 M3 5v5h5 M12 7v6l4 2",monitor:"M3 4h18v13H3z M12 17v4 M8 21h8",layout:"M3 4h18v16H3z M9 4v16",plus:"M5 12h14 M12 5v14",chip:"M6 6h12v12H6z M9 2v4 M15 2v4 M9 18v4 M15 18v4 M2 9h4 M2 15h4 M18 9h4 M18 15h4",memory:"M2 6h20v11H2z M5 17v3 M10 17v3 M15 17v3 M20 17v3 M5 9h4v5H5z M13 9h5v5h-5z",moon:"M20 15a8 8 0 0 1-11-11 9 9 0 1 0 11 11z",sun:"M12 7a5 5 0 1 0 .1 0 M12 1v3 M12 20v3 M1 12h3 M20 12h3 M4 4l2 2 M18 18l2 2 M4 20l2-2 M18 6l2-2",refresh:"M3 11a9 9 0 1 1 2.5 7 M3 5v6h6",all:"M3 6h18 M3 12h18 M3 18h18",stars:"M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-3-5.5 3 1-6.2L3 9.6l6.2-.9z"};

function icon(name){
  const ns="http://www.w3.org/2000/svg";
  const svg=document.createElementNS(ns,"svg"), shape=document.createElementNS(ns,"path");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("class","icon");svg.setAttribute("aria-hidden","true");
  shape.setAttribute("d",iconPaths[name]);svg.append(shape);return svg;
}

function drawBanner(){
  const canvas=$("wave"), rect=canvas.getBoundingClientRect();
  if (!rect.width||!rect.height)return;
  const scale=Math.min(window.devicePixelRatio||1,2), w=rect.width, h=rect.height;
  canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
  const ctx=canvas.getContext("2d");ctx.scale(scale,scale);ctx.lineWidth=.85;
  for(let i=0;i<12;i++){
    ctx.strokeStyle="rgba(216,193,255,"+(.13-i*.006)+")";
    ctx.beginPath();ctx.moveTo(-5,h*.68+i*5);
    ctx.bezierCurveTo(w*.14,h*.2+i*4,w*.14,h*1.12+i*5,w*.34,h*1.05+i*5);
    ctx.moveTo(w*1.02,h*.3+i*5);
    ctx.bezierCurveTo(w*.9,h*.25+i*5,w*.85,h*.96+i*4,w*.68,h*1.22+i*5);
    ctx.stroke();
  }
}

function initAppearance(){
  for(const placeholder of document.querySelectorAll("[data-icon]"))
    placeholder.replaceChildren(icon(placeholder.dataset.icon));
  const key="windesk.theme", system=matchMedia("(prefers-color-scheme: dark)");
  let preference=null, interacted=false;
  function apply(value){
    preference=["dark","light"].includes(value)?value:null;
    const mode=preference||(system.matches?"dark":"light");
    const label=mode==="dark"?"浅色模式":"深色模式";
    $("shell").dataset.theme=mode;
    $("theme").replaceChildren(icon(mode==="dark"?"sun":"moon"),document.createTextNode(label));
    $("theme").setAttribute("aria-label","切换"+label);
    document.dispatchEvent(new Event("windesktheme"));
  }
  apply(null);
  chrome.storage.local.get(key).then(data=>{if(!interacted)apply(data[key]);}).catch(()=>{});
  $("theme").onclick=async()=>{
    interacted=true;
    const value=$("shell").dataset.theme==="dark"?"light":"dark";
    apply(value);
    try{await chrome.storage.local.set({[key]:value});}catch{toast("主题已切换，本次选择未能保存。");}
  };
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area==="local"&&changes[key])apply(changes[key].newValue);
  });
  system.addEventListener("change",()=>{if(!preference)apply(null);});
  new ResizeObserver(drawBanner).observe($("wave"));
}
