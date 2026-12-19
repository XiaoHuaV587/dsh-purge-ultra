import { adapterFor, detectSurface } from "./surface.js";
import * as desktop from "./desktop.js";
import * as web from "./web.js";

/** @typedef {{request?:unknown,restartArgv?:string[],cleanup?:string[],ctx?:unknown}} CleanupRestartOptions */
/** @typedef {{scheduleRestart:(request:unknown,ctx:unknown,options?:{openBrowser?:boolean})=>unknown,scheduleCleanupRestart:(opts?:CleanupRestartOptions)=>unknown,restartNote:()=>string}} HostAdapter */

const ADAPTERS = /** @type {{web:HostAdapter,desktop:HostAdapter}} */ ({
  web,
  desktop,
});

/** @typedef {{env?:NodeJS.ProcessEnv,execPath?:string,resourcesPath?:string,argv?:string[],parentPort?:unknown,runtimeFile?:string}} SurfaceInput */

/** @param {SurfaceInput} [input] */
export function currentSurface(input) {
  return detectSurface(input);
}

export function hostAdapter(kind = detectSurface()) {
  return /** @type {HostAdapter} */ (ADAPTERS[adapterFor(kind)] || web);
}

/** @param {unknown} request @param {unknown} ctx @param {{openBrowser?:boolean}} [options] */
export function scheduleRestart(request, ctx, options = {}) {
  return hostAdapter().scheduleRestart(request, ctx, options);
}

/** @param {CleanupRestartOptions} [opts] */
export function scheduleCleanupRestart(opts) {
  return hostAdapter().scheduleCleanupRestart(opts);
}

export function restartNote() {
  return hostAdapter().restartNote();
}
