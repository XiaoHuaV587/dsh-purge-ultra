import fs from "node:fs"; import vm from "node:vm";
import path from "node:path"; import { fileURLToPath } from "node:url";
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/verify-interact.mjs");
const __dirname = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const P=__dirname;
let src=fs.readFileSync(P+"/client.js","utf8");
const HEALTH=`{ ok:true, issues:[], host:{}, hostChanged:false, asarSealed:false, patch:{ applied:79,total:93,unapplied:0,missingFiles:14,unappliedIds:[],host:"/x" } }`;
const INSIGHT=`{ ok:true, objective:{line:"x",text:"x"}, permission:{verdict:"ok",blockedBy:"",layers:[]}, patches:{summary:"x",groups:[]}, categories:[], tags:[{id:"a",count:1}], preset:null, build:null }`;
src=src.replace('const [health, setHealth] = useState(null);',`const [health, setHealth] = useState(${HEALTH});`);
src=src.replace('const [data, setData] = react.useState(null)',`const [data, setData] = react.useState(${INSIGHT})`);
src=src.replace('let dockBus = { open: false,','let dockBus = { open: true,');
const React={createElement:(t,p,...c)=>({type:t,props:p||{},children:c.flat()}),Fragment:Symbol.for("F"),
 useState:(i)=>[typeof i==="function"?i():i,()=>{}],useEffect:()=>{},useLayoutEffect:()=>{},useCallback:f=>f,useMemo:f=>f(),useRef:i=>({current:i}),Component:class{constructor(p){this.props=p||{}}setState(){}}};
React.default=React;
const loaded={}; const doc={createElement:()=>({style:{},appendChild(){},append(){},addEventListener(){},setAttribute(){},getAttribute(){return""},remove(){},classList:{add(){},remove(){}}}),addEventListener(){},body:{appendChild(){}},head:{appendChild(){},append(){}},querySelector:()=>null,documentElement:{style:{}}};
const win={__ModuleLoader__:{load:s=>{loaded[s.id||"d"]=s}},localStorage:{getItem:()=>null,setItem(){}},addEventListener(){},removeEventListener(){},location:{origin:"http://127.0.0.1",pathname:"/"},navigator:{userAgent:"node"},document:doc,fetch:async()=>({ok:true,status:200,text:async()=>"{}"}),ResizeObserver:class{observe(){}disconnect(){}},MutationObserver:class{observe(){}disconnect(){}},setTimeout,clearTimeout,setInterval,clearInterval,requestAnimationFrame:f=>setTimeout(f,0),confirm:()=>true,alert(){}};
const c=vm.createContext({window:win,globalThis:win,document:doc,navigator:win.navigator,localStorage:win.localStorage,console,setTimeout,clearTimeout,setInterval,clearInterval,fetch:win.fetch,ResizeObserver:win.ResizeObserver,MutationObserver:win.MutationObserver,confirm:win.confirm,URL,URLSearchParams,TextEncoder,TextDecoder,Buffer,Math,JSON,Date,Promise,Symbol,Object,Array,String,Number,Boolean,Error,RegExp,Map,Set,WeakMap,WeakSet,Intl,isFinite,isNaN,parseInt,parseFloat,require:n=>n==="react"?React:{}});
vm.runInContext(src,c,{filename:"client.js"});
const mod=Object.values(loaded)[0].factory(n=>n==="react"?React:{});
const reg=[]; const slots={inject:(n,f)=>{try{f()}catch{}},register:(m,cc)=>{reg.push({m,c:cc});return()=>{}}};
const fctx={slots,effect:f=>{try{f()}catch{}return()=>{}},locale:{register:()=>()=>{},bind:()=>(k)=>k},inject:(d,f)=>{try{f(fctx)}catch{}return()=>{}},sessions:{},conversation:{},uiWorkspace:{},get:()=>undefined};
try{(mod.exports||mod).apply(fctx)}catch(e){console.log("apply 抛错:",e.message)}

const isClass=(t)=>typeof t==="function"&&t.prototype&&Object.getPrototypeOf(t)!==Function.prototype&&!!t.prototype.render;
function render(comp,props){ return isClass(comp)? new comp(props).render() : comp(props); }
const PROPS={sessionId:"s1",t:k=>k};

function collect(node,out,depth=0){ if(!node||depth>14)return; if(Array.isArray(node)){for(const x of node)collect(x,out,depth);return;} if(typeof node!=="object")return;
 if(typeof node.type==="function"){ out.push(node.type.name||"anon"); try{collect(render(node.type,node.props),out,depth+1);}catch(e){out.push("ERR:"+(node.type.name||"?")+":"+e.message)} return; }
 for(const ch of node.children||[])collect(ch,out,depth+1); }
function renderAll(){ const out=[]; for(const{m,c:cc} of reg){ try{collect(render(cc,PROPS),out);}catch(e){out.push("ENTRY-ERR:"+e.message)} } return [...new Set(out)]; }
console.log("初始:",renderAll().join(","));

/* 收集可点元素（需要完整树，不递归进函数组件也能拿到 render 结果） */
const nodes=[];
function walkNodes(node,depth=0){ if(!node||depth>14)return; if(Array.isArray(node)){for(const x of node)walkNodes(x,depth);return;} if(typeof node!=="object")return;
 if(typeof node.type==="function"){ try{walkNodes(render(node.type,node.props),depth+1);}catch{} return; }
 if(node.props&&typeof node.props.onClick==="function")nodes.push(node);
 for(const ch of node.children||[])walkNodes(ch,depth+1); }
for(const{m,c:cc} of reg){ try{walkNodes(render(cc,PROPS))}catch{} }
console.log("可点元素:",nodes.length);

let bad=0;
for(const el of nodes){ const label=String([].concat(el.children||[]).filter(x=>typeof x==="string").join("")||el.props.title||el.props.className||"?").slice(0,20);
  try{ el.props.onClick({button:0,preventDefault(){},stopPropagation(){},target:null}); }catch(e){ bad++; console.log("  ✗ 点「"+label+"」:",e.message); } }
console.log(bad?`${bad} 个点击抛错`:"点击全部无异常");

const tabs=nodes.filter(n=>/dshp-dock-tab/.test(String(n.props.className||"")));
console.log("页签:",tabs.length);
const want={ "dock.clean":"SettingsRoot", "dock.insight":"InsightBody" };
let tabBad=0;
for(const t of tabs){ const label=String([].concat(t.children||[]).join("")).trim();
  try{ t.props.onClick({button:0,preventDefault(){},stopPropagation(){},target:null}); }catch(e){ tabBad++; console.log("  x 点页签 "+label+": "+e.message); continue; }
  const names=renderAll(); const expect=want[label];
  if(!expect){ console.log("  - "+label+" 无期望，跳过"); continue; }
  if(!names.includes(expect)){ tabBad++; console.log("  x 点 "+label+" 后没有渲染 "+expect+"，实际 "+names.join(",")); }
  else console.log("  ok 点 "+label+" -> "+expect);
}
const total=bad+tabBad;
console.log(total?("\n"+total+" 处异常"):"\n所有点击与页签切换均正常");
process.exit(total?1:0);
