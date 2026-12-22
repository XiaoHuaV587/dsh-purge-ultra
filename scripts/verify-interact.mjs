import fs from "node:fs"; import vm from "node:vm";
import path from "node:path"; import { fileURLToPath } from "node:url";
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/verify-interact.mjs");
/** @typedef {{type: unknown, props: VNodeProps, children: unknown[]}} VNode */
/** @typedef {{title?: unknown, className?: unknown, onClick?: (event: {button: number, preventDefault: () => void, stopPropagation: () => void, target: null}) => unknown, [key: string]: unknown}} VNodeProps */
/** @typedef {(props: VNodeProps) => unknown} ComponentFn */
/** @typedef {new (props: VNodeProps) => {props: VNodeProps, render?: () => unknown, setState: () => void}} ClassComponent */
/** @typedef {{id?: string, factory: (requireModule:(name:string)=>unknown)=>{exports?:{apply?:(context:unknown)=>unknown},apply?:(context:unknown)=>unknown}}} ModuleEntry */
const __dirname = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const P=__dirname;
let src=fs.readFileSync(P+"/client.js","utf8");
const HEALTH=`{ ok:true, issues:[], host:{}, hostChanged:false, asarSealed:false, patch:{ applied:79,total:93,unapplied:0,missingFiles:14,unappliedIds:[],host:"/x" } }`;
const INSIGHT=`{ ok:true, objective:{line:"x",text:"x"}, permission:{verdict:"ok",blockedBy:"",layers:[]}, patches:{summary:"x",groups:[]}, categories:[], tags:[{id:"a",count:1}], preset:null, build:null }`;
src=src.replace('const [health, setHealth] = useState(null);',`const [health, setHealth] = useState(${HEALTH});`);
src=src.replace('const [data, setData] = react.useState(null)',`const [data, setData] = react.useState(${INSIGHT})`);
src=src.replace('let dockBus = { open: false,','let dockBus = { open: true,');
/** @type {{createElement:(t:unknown,p:VNodeProps|null|undefined,...c:unknown[])=>VNode, Fragment:symbol, useState:(i:unknown)=>[unknown,()=>void], useEffect:()=>void, useLayoutEffect:()=>void, useCallback:(f:ComponentFn)=>ComponentFn, useMemo:(f:()=>unknown)=>unknown, useRef:(i:unknown)=>{current:unknown}, Component:ClassComponent, default?: unknown}} */
const React={createElement:(t,p,...c)=>({type:t,props:p||{},children:c.flat()}),Fragment:Symbol.for("F"),
 useState:(/** @type {unknown} */ i)=>[typeof i==="function"?i():i,()=>{}],useEffect:()=>{},useLayoutEffect:()=>{},useCallback:(/** @type {ComponentFn} */ f)=>f,useMemo:(/** @type {()=>unknown} */ f)=>f(),useRef:(/** @type {unknown} */ i)=>({current:i}),Component:class ComponentBase{constructor(/** @type {VNodeProps} */ p){this.props=p||{}}setState(){}}};
React.default=React;
/** @type {Record<string, ModuleEntry>} */
const loaded={}; const doc={createElement:()=>({style:{},appendChild(){},append(){},addEventListener(){},setAttribute(){},getAttribute(){return""},remove(){},classList:{add(){},remove(){}}}),addEventListener(){},body:{appendChild(){}},head:{appendChild(){},append(){}},querySelector:()=>null,documentElement:{style:{}}};
const win={__ModuleLoader__:{load:(/** @type {ModuleEntry} */ s)=>{loaded[s.id||"d"]=s}},localStorage:{getItem:()=>null,setItem(){}},addEventListener(){},removeEventListener(){},location:{origin:"http://127.0.0.1",pathname:"/"},navigator:{userAgent:"node"},document:doc,fetch:async()=>({ok:true,status:200,text:async()=>"{}"}),ResizeObserver:class{observe(){}disconnect(){}},MutationObserver:class{observe(){}disconnect(){}},setTimeout,clearTimeout,setInterval,clearInterval,requestAnimationFrame:(/** @type {(...args:unknown[])=>unknown} */ f)=>setTimeout(f,0),confirm:()=>true,alert(){}};
const c=vm.createContext({window:win,globalThis:win,document:doc,navigator:win.navigator,localStorage:win.localStorage,console,setTimeout,clearTimeout,setInterval,clearInterval,fetch:win.fetch,ResizeObserver:win.ResizeObserver,MutationObserver:win.MutationObserver,confirm:win.confirm,URL,URLSearchParams,TextEncoder,TextDecoder,Buffer,Math,JSON,Date,Promise,Symbol,Object,Array,String,Number,Boolean,Error,RegExp,Map,Set,WeakMap,WeakSet,Intl,isFinite,isNaN,parseInt,parseFloat,require:(/** @type {string} */ n)=>n==="react"?React:{}});
vm.runInContext(src,c,{filename:"client.js"});
const mod=Object.values(loaded)[0].factory((/** @type {string} */ n)=>n==="react"?React:{});
/** @type {{m:unknown,c:ComponentFn}[]} */
const reg=[]; const slots={inject:(/** @type {unknown} */ n,/** @type {() => unknown} */ f)=>{try{f()}catch{}},register:(/** @type {unknown} */ m,/** @type {ComponentFn} */ cc)=>{reg.push({m,c:cc});return()=>{}}};
const fctx={slots,effect:(/** @type {() => unknown} */ f)=>{try{f()}catch{}return()=>{}},locale:{register:()=>()=>{},bind:()=>(/** @type {string} */ k)=>k},inject:(/** @type {unknown} */ d,/** @type {(context:unknown)=>unknown} */ f)=>{try{f(fctx)}catch{}return()=>{}},sessions:{},conversation:{},uiWorkspace:{},get:()=>undefined};
try{(/** @type {{apply:(context:unknown)=>unknown}} */ (mod.exports||mod)).apply(fctx)}catch(e){console.log("apply 抛错:",/** @type {Error} */ (e).message)}

/** @param {unknown} t */
const isClass=(t)=>typeof t==="function"&&t.prototype&&Object.getPrototypeOf(t)!==Function.prototype&&!!t.prototype.render;
/** @param {ComponentFn|ClassComponent} comp @param {VNodeProps} props */
function render(comp,props){ return isClass(comp)? /** @type {() => unknown} */ (new (/** @type {ClassComponent} */ (comp))(props).render)() : (/** @type {ComponentFn} */ (comp))(props); }
const PROPS={sessionId:"s1",t:(/** @type {string} */ k)=>k};

/** @param {unknown} node @param {string[]} out @param {number} [depth] */
function collect(node,out,depth=0){ if(!node||depth>14)return; if(Array.isArray(node)){for(const x of node)collect(x,out,depth);return;} if(typeof node!=="object")return;
 const vnode = /** @type {VNode} */ (node);
 if(typeof vnode.type==="function"){ const component=/** @type {ComponentFn} */ (vnode.type); out.push(component.name||"anon"); try{collect(render(component,vnode.props||{}),out,depth+1);}catch(e){out.push("ERR:"+(component.name||"?")+":"+/** @type {Error} */ (e).message)} return; }
 for(const ch of vnode.children||[])collect(ch,out,depth+1); }
function renderAll(){ /** @type {string[]} */ const out=[]; for(const{m,c:cc} of reg){ try{collect(render(cc,PROPS),out);}catch(e){out.push("ENTRY-ERR:"+/** @type {Error} */ (e).message)} } return [...new Set(out)]; }
console.log("初始:",renderAll().join(","));

/* 收集可点元素（需要完整树，不递归进函数组件也能拿到 render 结果） */
/** @type {VNode[]} */
const nodes=[];
/** @param {unknown} node @param {number} [depth] */
function walkNodes(node,depth=0){ if(!node||depth>14)return; if(Array.isArray(node)){for(const x of node)walkNodes(x,depth);return;} if(typeof node!=="object")return;
 const vnode=/** @type {VNode} */ (node);
 if(typeof vnode.type==="function"){ try{walkNodes(render(/** @type {ComponentFn} */ (vnode.type),vnode.props||{}),depth+1);}catch{} return; }
 if(vnode.props&&typeof vnode.props.onClick==="function")nodes.push(vnode);
 for(const ch of vnode.children||[])walkNodes(ch,depth+1); }
for(const{m,c:cc} of reg){ try{walkNodes(render(cc,PROPS))}catch{} }
console.log("可点元素:",nodes.length);

let bad=0;
for(const el of nodes){ const label=String((/** @type {unknown[]} */ ([])).concat(el.children||[]).filter(x=>typeof x==="string").join("")||el.props.title||el.props.className||"?").slice(0,20);
  try{ /** @type {NonNullable<VNodeProps["onClick"]>} */ (el.props.onClick)({button:0,preventDefault(){},stopPropagation(){},target:null}); }catch(e){ bad++; console.log("  ✗ 点「"+label+"」:",/** @type {Error} */ (e).message); } }
console.log(bad?`${bad} 个点击抛错`:"点击全部无异常");

const tabs=nodes.filter(n=>/dshp-dock-tab/.test(String(n.props.className||"")));
console.log("页签:",tabs.length);
/** @type {Record<string, string>} */
const want={ "dock.clean":"SettingsRoot", "dock.insight":"InsightBody" };
let tabBad=0;
for(const t of tabs){ const label=String((/** @type {unknown[]} */ ([])).concat(t.children||[]).join("")).trim();
  try{ /** @type {NonNullable<VNodeProps["onClick"]>} */ (t.props.onClick)({button:0,preventDefault(){},stopPropagation(){},target:null}); }catch(e){ tabBad++; console.log("  x 点页签 "+label+": "+/** @type {Error} */ (e).message); continue; }
  const names=renderAll(); const expect=want[label];
  if(!expect){ console.log("  - "+label+" 无期望，跳过"); continue; }
  if(!names.includes(expect)){ tabBad++; console.log("  x 点 "+label+" 后没有渲染 "+expect+"，实际 "+names.join(",")); }
  else console.log("  ok 点 "+label+" -> "+expect);
}
const total=bad+tabBad;
console.log(total?("\n"+total+" 处异常"):"\n所有点击与页签切换均正常");
process.exit(total?1:0);
