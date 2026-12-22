/**
 * RedTeam 控制台 —— 浏览器半侧（手写 bundle）
 *
 * 格式与外壳的模块加载器一致：window.__ModuleLoader__.load({ id, factory })。
 * 源文件由 scripts/build-client.mjs 抽成工厂片段，嵌进根目录 client.js（id: purge-ultra）。
 * 本文件不再作为独立浏览器模块加载；id 仅作源码占位，便于 build 脚本定位 factory。
 * 基座外无依赖：只用平台 seed 里的 react 与 ctx.slots。
 */
/** @typedef {{open?: boolean, tab?: string, [key: string]: unknown}} RtUiState */
/** @typedef {{op?: string, [key: string]: unknown}} RtApiRequest */
/** @typedef {{port: number, state?: string, proto?: string, service?: string, product?: string, version?: string, url?: string, title?: string, evidence?: string, provenance?: string}} RtPort */
/** @typedef {{vendor?: string, product?: string, version?: string, category?: string, evidence?: string, provenance?: string}} RtFingerprint */
/** @typedef {{attr?: string, value?: string, tool?: string, collected_at?: string, provenance?: string}} RtObservation */
/** @typedef {{id: string, ip?: string, scope?: string, state?: string, ports?: RtPort[], fingerprints?: RtFingerprint[], observations?: RtObservation[], priority?: string, potential?: string, test_status?: string, blocked_count?: number, discovered_at?: string, last_seen?: string, first_seen?: string, test_notes?: string, test_updated_at?: string, test_updated_by?: string, assess_reason?: string, test_surface?: string, names?: Array<{name: string}>, segment_cidr?: string, passive?: number, active?: number, assessed_at?: string, url?: string, title?: string, port_id?: string, service?: string, product?: string, version?: string, port?: number, host?: string, domain?: string, count?: number, assets?: RtAsset[], org?: string, registrable_domain?: string, primary_name?: string, open_ports?: number}} RtAsset */
/** @typedef {{id: string, ip: string, segment: string, state: string, names: string[]}} RtDomainAsset */
/** @typedef {{domain: string, count: number, assets: RtDomainAsset[]}} RtDomainGroup */
/** @typedef {{role: string, title?: string, content?: string, updated_at?: string}} RtRole */
/** @typedef {{name:string, description?:string, whenToUse?:string, library?:string, fromPlugin?:boolean, availability?:string, problems?:string[], source?:string, provider?:string, dir?:string, modelInvocable?:boolean, issues?:Array<RtSkillIssue>, needs_user?:string[], path?:string, content?:string}} RtSkillRow */
/** @typedef {{kind?:string, detail?:string, tools?:string[], other_root?:string}} RtSkillIssue */
/** @typedef {{id:string|number, label?:string, method?:string, status?:string|number|null, captured_at?:string, created_at?:string, request?:string, response?:string, note?:string}} RtHttpEvidence */
/** @typedef {{engagement?:string|number|null, refreshKey?:number}} RtFindingsProps */
/** @typedef {RtFindingsProps & {onDone?:()=>void}} RtImportProps */
/** @typedef {{always?:boolean,open?:boolean,tone?:string,onToggle?:(event:RtEvent)=>void,title?:unknown,count?:unknown,sub?:unknown,right?:unknown,children?:unknown}} RtSectionProps */
/** @typedef {{text?:unknown,label?:string}} RtClipProps */
/** @typedef {{embedded?:boolean}} RtPanelProps */
/** @typedef {{concurrency?:{max?:number,limit?:number,used?:number,source?:string},onSaved?:()=>void}} RtConcurrencyProps */
/** @typedef {{wide?:boolean}} RtWideProps */
/** @typedef {{x:number,y:number,w:number,h:number}} RtDockGeom */
/** @typedef {{id:string,name?:string}} RtEngagement */
/** @typedef {PointerEvent & {target:(EventTarget & {closest?:(selectors:string)=>Element|null})|null}} RtPanelPointerEvent */
/** @typedef {{id:string|number,name:string,kind:string,description?:string}} RtAttackFile */
/** @typedef {{folder:string,files:RtAttackFile[],count:number}} RtAttackFolder */
/** @typedef {{id:string|number,title?:string,kind?:string,cve?:string,component?:string,verified?:number,source?:string,hit_count?:number,category?:string,versions?:string,language?:string,tags?:string,created_at?:string,engagement_name?:string,engagement_id?:string|number,asset_target?:string,found_by_agent?:string,source_url?:string}} RtPocEntry */
/** @typedef {{code:string,n?:number,hint?:string,verified?:number}} RtPocCategory */
/** @typedef {{path?:string,name?:string,severity?:string,category?:string}} RtPocTemplateEntry */
/** @typedef {{dir?:string|null,total:number,matched?:number,offset?:number,items?:RtPocTemplateEntry[],byCategory?:RtPocCategory[]}} RtPocTemplates */
/** @typedef {{total?:number,verified?:number,reused?:number,uncategorized?:number,byCategory?:RtPocCategory[],byEngagement?:Array<{engagement:string,n:number}>}} RtPocStats */
/** @typedef {{platform?:string,toolkitDir?:string,nucleiTemplatesDir?:string,binDirs?:string[],tools?:Record<string,string>,env?:Record<string,string>,notes?:string}} RtPlatformConfig */
/** @typedef {{platform:string,toolkitDir:string,nucleiTemplatesDir:string,binDirsText:string,tools:Record<string,string>,env:Record<string,string>,notes:string}} RtEnvDraft */
/** @typedef {{id:string,label?:string,path?:string,source?:string,names?:string[]}} RtEnvTool */
/** @typedef {{id:string|number,target?:string,asset_ip?:string,self_created?:boolean,capped?:boolean,capped_reason?:string,service?:string,shot_count?:number,recorded_at?:string,evidence?:string}} RtScoreHitUi */
/** @typedef {{id:string|number,name:string,category?:string,points:number,description?:string,enabled:boolean,builtin?:boolean,src?:string,cap:number,rule?:unknown,tier?:string,hits:RtScoreHitUi[],counted:number,capped:number,scope_label?:string,cap_used:number|null,earned:number,self_created?:number,service_summary?:string,shots?:RtShot[],shot_total?:number}} RtScorePoint */
/** @typedef {{key:string,name?:string,capSum:number,points:number,counted:number,tiers:RtScorePoint[]}} RtScoreGroup */
/** @typedef {RtAsset & {vulns?:number,webshells?:number,tunnels?:number}} RtTestAsset */
/** @typedef {{id:string|number,shell_type?:string,status?:string,url?:string,privilege?:string,pass_key?:string,asset_ip?:string,secret_ref?:string,last_check?:string,latency_ms?:number|null,check_note?:string,note?:string}} RtSessionShell */
/** @typedef {{id:string|number,kind?:string,status?:string,legit?:boolean,listen?:string,entry?:string,entry_kind?:string,entry_kind_label?:string,reach?:string,command?:string,asset_ip?:string,check_note?:string,last_check?:string,latency_ms?:number|null,note?:string}} RtSessionTunnel */
/** @typedef {{id:string|number,title:string,status:string,role:string,open_children?:number,event_count?:number,updated_at?:string,assigned_session_id?:string|number,blocker?:string,result_summary?:string}} RtCoordTask */
/** @typedef {{id:string|number,event_type:string,created_at?:string,from_status?:string,to_status?:string,actor?:string,session_id?:string|number,details?:string}} RtCoordEvent */
/** @typedef {{id:string|number,title?:string,kind:string,source_table?:string,sha256?:string,external_ref?:string,captured_at?:string,created_at?:string,bytes?:number,asset_id?:string|number,vuln_id?:string|number,scan_run_id?:string|number,content?:unknown}} RtEvidence */
/** @typedef {{loading:boolean, error:string|null, total:number, items:RtVulnerability[], stats?:unknown}} RtFindingsState */
/** @typedef {{vuln_id?:string|number|null,kind?:string,name?:string,description?:string,path?:string}} RtFindingFile */
/** @typedef {{target?:string,files?:RtFindingFile[]}} RtFindingFileGroup */
/** @typedef {{id:string|number,host:string,username?:string,secret_type?:string,privilege?:string,secret_plain?:boolean,secret_value?:string,secret_error?:string,source?:string,tool?:string,secret_ref?:string,found_by_agent?:string,found_at?:string,note?:string}} RtCredential */
/** @typedef {{id:string|number,host?:string,username?:string,method?:string,privilege?:string,session_ref?:string}} RtAccessSession */
/** @typedef {{id:string|number,target?:string,asset_ip?:string,vuln_title?:string,vuln_cve?:string,nth_of_point:number,points?:number,recorded_at?:string,recorded_by?:string,evidence?:string,counted?:boolean,capped_reason?:string,point_name?:string,capped?:boolean,action?:{title?:string},action_inferred?:boolean}} RtScoreHit */
/** @typedef {{id:string|number,ip:string,scope?:string,segment_cidr?:string,open_ports?:number,vulns?:number,priority?:string,points?:number,hits?:number}} RtScoreAsset */
/** @typedef {{id:string|number,kind?:string,listen?:string,status?:string,reach?:string}} RtTunnel */
/** @typedef {{code:string,name:string,color:string,points:number,cumulative:number,goal:string,assets:RtScoreAsset[],items:RtScoreHit[],tunnels:RtTunnel[],tunnels_self_only?:unknown[],assetCount:number,hits:number,subtitle?:string,transition?:string,ordinal?:number}} RtScoreStage */
/** @typedef {{id:string|number,counted?:boolean,points:number,stage_code?:string}} RtScoreReportItem */
/** @typedef {{code:string,name:string,color:string,ordinal:number,points:number,cumulative:number,items:RtScoreReportItem[]}} RtScoreStageGroup */
/** @typedef {{id:string|number,method?:string,status?:string|number|null,url?:string,request?:string,response?:string,source?:string}} RtReportRequest */
/** @typedef {{id:string|number,title?:string,agent?:string,stage_code?:string,inferred?:boolean,recorded_at?:string,detail?:string,tool?:string,result?:string,evidence_ref?:string}} RtReportStep */
/** @typedef {{id:string|number,host?:string,username?:string,secret_type?:string,privilege?:string,source?:string,tool?:string}} RtReportCredential */
/** @typedef {{id:string|number,kind?:string,listen?:string,entry?:string,reach?:string,entry_kind?:string,legit?:boolean,status?:string,command?:string}} RtReportTunnel */
/** @typedef {{id:string|number,shell_type?:string,url?:string,pass_key?:string,privilege?:string,status?:string}} RtReportWebshell */
/** @typedef {{id:string|number,seq?:number,point_name?:string,points?:number,nth_of_point:number,target?:string,asset_ip?:string,gained?:string,how?:string,vuln?:{cve?:string,title?:string},evidence?:string,recorded_at?:string,recorded_by?:string,shots?:RtShot[],shot_total?:number,incomplete?:boolean,steps?:RtReportStep[],credentials?:RtReportCredential[],tunnels?:RtReportTunnel[],webshells?:RtReportWebshell[],gaps?:string[],requests?:RtReportRequest[],note?:string}} RtReportItem */
/** @typedef {{code:string,name:string,color:string,ordinal:number,points:number,cumulative:number,items:RtReportItem[]}} RtReportStage */
/** @typedef {{ok?: boolean, error?: string, message?: string, base64?: string, mime?: string, total?: number, asset?: RtAsset, items?: RtAsset[], stages?: RtReportStage[], errors?: string[], tasks?: Array<{id: string|number}>, events?: unknown[], engagements?: RtEngagement[], current?: string, engagement?: {id?: string}, config?: RtPlatformConfig & {path?:string}, webshells?: Array<{status?: string}>, tunnels?: Array<{status?: string}>, stats?: {probes?: number, open?: number, ms?: number}, persisted?: {ports?: number}, roles?: RtRole[], builtin?: boolean, reset?: string[], recent?: RtAsset[], days?: Array<{day: string, assets: number, internal: number, external: number}>, dayTotal?: number, span?: {total?: number, first?: string, last?: string}, [key: string]: unknown}} RtApiResponse */
/** @typedef {{id: string, kind: string, label?: string, note?: string, target?: string, captured_at?: string}} RtShot */
/** @typedef {{count?:number, at?:string|null}} RtUnreadEntry */
/** @typedef {[string, Array<[string, string]>]} RtTabGroup */
/** @typedef {{cidr: string, scope?: string, assets: number, live?: number, org?: string}} RtAssetSegment */
/** @typedef {{segments?: RtAssetSegment[], tests?: Record<string, number>, stats?: Record<string, number>}} RtAssetSnapshot */
/** @typedef {{loading: boolean, error: string | null, total: number, items: RtAsset[]}} RtAssetState */
/** @typedef {{id: string | number, severity: string, status: string, target?: string, asset_ip?: string, segment_cidr?: string, gained?: string, confidence?: number | null, source?: string, found_by_agent?: string, found_at?: string, evidence?: string, [key: string]: unknown}} RtVulnerability */
/** @template T @typedef {[T, (next: T | ((current: T) => T)) => void]} RtStateTuple */
/** @typedef {{key?: string, preventDefault: () => void, stopPropagation: () => void, target: {value: string, checked: boolean}, currentTarget?: {value: string, checked: boolean}}} RtEvent */
/** @typedef {{children?:unknown}} RtBoundaryProps */
/** @typedef {(id:string)=>any} RtModuleRequire */
/** @typedef {{load:(options:{id:string,factory:(require:RtModuleRequire)=>unknown})=>unknown}} RtModuleLoader */
/** @typedef {{effect:(effect:()=>void|(()=>void))=>unknown,slots:{inject:(name:string, factory:()=>unknown)=>unknown,register:(spec:{name:string,id:string,order:number,label?:string},render:(props:RtWideProps)=>unknown)=>unknown}}} RtHostContext */
/** @type {Window & {__ModuleLoader__:RtModuleLoader}} */ (/** @type {unknown} */ (window)).__ModuleLoader__.load({
  id: 'dsh-purge-ultra',
  factory: (require) => {
    var module = { exports: {} }
    /** @type {{apply?: (ctx:RtHostContext)=>void, inject?:string[]}} */
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require(/** @type {string} */ ('react'))
    const h = React.createElement

    /*
     * 演练台自己是一块浮动窗：position:fixed，用 left/top/width/height 放。
     * 不给官方 frame 加 padding，不改官方输入框的宽度。嵌在清洗面板里时走 .rt-embedded。
     */
