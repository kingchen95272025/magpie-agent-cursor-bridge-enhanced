import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import zlib from 'node:zlib';
import platform from './platform.js';

// The engine binary is no longer committed to the plugin repository. setup
// resolves it in this order: an explicit local asset directory (offline /
// mirror), a developer checkout's bin/ (source builds), the per-version cache,
// and finally a GitHub Release asset pinned by integrity.json. Release assets
// may be gzip-compressed (`.gz` suffix) to shrink the download; the cache and
// local candidates keep the plain executable name.
//
// Downloads resume from a stable `<target>.part` file: curl uses `-C -`, the
// fetch fallback sends a Range request, and a failed or interrupted transfer
// keeps the partial bytes so the next attempt continues instead of starting
// over. Progress is mirrored to engine-download.json (read by the console);
// every attempt is verified against the pinned SHA-256 before it can replace
// the cache entry.
const ASSET_DIR_ENV='CURSOR_BRIDGE_ENGINE_ASSET_DIR';
const BASE_URL_ENV='CURSOR_BRIDGE_ENGINE_BASE_URL';
const DOWNLOAD_ATTEMPTS=3;
const RETRY_DELAYS=[1000,2000];
const CURL_MAX_SECONDS=600;
const FETCH_IDLE_MS=60000;
const FETCH_TOTAL_MS=600000;
const DOWNLOAD_STATE_FILE='engine-download.json';
const PART_SUFFIX='.part';
const UNPACK_SUFFIX='.unpacked';

export function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// A release rebuilt only when its sources change keeps its own engineVersion;
// a platform that was not rebuilt for a plugin release keeps the older pin.
export function engineVersionFor(integrity,key=platform.integrityKeyFor()) {
  return integrity?.platformEngineVersions?.[key]||integrity?.engineVersion||integrity?.version||'';
}

export function engineAssetName(integrity,key=platform.integrityKeyFor()) {
  const entry=integrity?.engineAssets?.files?.[key];
  if(entry?.name) return entry.name;
  const version=engineVersionFor(integrity,key);
  const suffix=key.startsWith('win32-')?'.exe':'';
  return `cursor-magpie-bridge-${version}-${key}${suffix}`;
}

// The asset name is the single source of truth: a `.gz` suffix means the
// release hosts a gzip-compressed binary. Older integrity.json files without
// the suffix keep downloading raw executables.
export function engineAssetCompression(integrity,key=platform.integrityKeyFor()) {
  return engineAssetName(integrity,key).endsWith('.gz')?'gzip':'';
}

// Name of the plain executable: the downloaded archive is unpacked to this
// name in the cache and offline asset directories.
export function engineBinaryName(integrity,key=platform.integrityKeyFor()) {
  const name=engineAssetName(integrity,key);
  return engineAssetCompression(integrity,key)==='gzip'?name.slice(0,-3):name;
}

export function engineAssetRelease(integrity,key=platform.integrityKeyFor()) {
  const entry=integrity?.engineAssets?.files?.[key];
  return entry?.release||integrity?.engineAssets?.release||(integrity?.version?`v${integrity.version}`:'');
}

export function engineAssetUrl(integrity,key=platform.integrityKeyFor(),environment=process.env) {
  const base=String(environment[BASE_URL_ENV]||integrity?.engineAssets?.baseUrl||'').replace(/\/+$/,'');
  const release=engineAssetRelease(integrity,key);
  if(!base||!release) return null;
  return `${base}/${release}/${engineAssetName(integrity,key)}`;
}

export function engineCachePath(p,integrity,key=platform.integrityKeyFor()) {
  return path.join(p.target,'engine-cache',key,engineBinaryName(integrity,key));
}

function expectedDigest(integrity,key) {
  return integrity?.platforms?.[key]||(key==='darwin-arm64'?integrity?.engine:null)||null;
}

function localCandidates(source,p,integrity,key,environment) {
  const name=engineAssetName(integrity,key);
  const binary=engineBinaryName(integrity,key);
  const candidates=[];
  const directory=environment[ASSET_DIR_ENV];
  if(directory) {
    candidates.push(path.join(directory,name));
    // An offline directory normally holds the plain executable; accept that
    // name beside the release asset name (and the old portable name).
    if(binary!==name) candidates.push(path.join(directory,binary));
    const plain=path.basename(platform.engineRelativePathFor());
    candidates.push(path.join(directory,plain));
  }
  // A source checkout keeps its locally built engine here. It is the normal
  // path for development and for a package that still bundles binaries.
  candidates.push(platform.enginePathFor(source));
  candidates.push(engineCachePath(p,integrity,key));
  return [...new Set(candidates)];
}

function runCommand(command,args,options={}) {
  return spawnSync(command,args,{encoding:'utf8',windowsHide:true,...options});
}

function curlExecutable() {
  return platform.findExecutable(['curl']);
}

const defaultSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

// curl's --progress-bar writes one line per refresh separated by `\r`
// (`#####  13.8%`). Keep the last percentage seen in the captured stderr.
function lastPercent(text) {
  const pattern=/(\d{1,3}(?:\.\d+)?)\s*%/g;
  let match=null;
  let last=null;
  while((match=pattern.exec(String(text||'')))) last=Number(match[1]);
  return Number.isFinite(last)?Math.min(100,Math.max(0,last)):null;
}

function errorText(error) {
  const cause=error?.cause;
  const detail=cause?(cause.code?`${cause.code}${cause.message?`：${cause.message}`:''}`:String(cause.message||cause)):'';
  const base=error?.name==='AbortError'?'下载超时':String(error?.message||error||'网络错误');
  return detail&&!base.includes(detail)?`${base}（${detail}）`:base;
}

// Spawn curl asynchronously so the progress bar can be parsed while bytes
// arrive. Resume (`-C -`) reuses an existing partial file; a mirror that
// rejects byte ranges exits 33 and the caller retries from zero once.
function spawnCurlDownload(curl,url,target,{onProgress=null,resume=true}={}) {
  return new Promise((resolve,reject)=>{
    const args=['-fL',...(resume?['-C','-']:[]),'--retry','3','--retry-delay','1','--connect-timeout','20','--max-time',String(CURL_MAX_SECONDS),'--progress-bar','-o',target,url];
    const child=spawn(curl,args,{windowsHide:true,stdio:['ignore','ignore','pipe']});
    let stderr='';
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data',(chunk)=>{
      stderr=(stderr+chunk).slice(-8192);
      if(!onProgress) return;
      onProgress({bytes:fileSize(target),percent:lastPercent(stderr)});
    });
    child.once('error',(error)=>reject(new Error(`curl 启动失败：${error.message}`)));
    child.once('close',(code)=>{
      if(code===0&&fileSize(target)>0) return resolve();
      const lines=stderr.replace(/\r/g,'\n').split('\n').map(line=>line.trim())
        .filter(line=>line&&/curl:|error|failed|timed out|resolve|connect|range/i.test(line));
      const detail=lines.slice(-1)[0]?.slice(0,240)||'';
      const error=new Error(`curl 退出码 ${code??'未知'}${detail?`：${detail}`:''}`);
      error.curlCode=code;
      reject(error);
    });
  });
}

async function fetchDownload(url,target,{onProgress=null,idleMs=FETCH_IDLE_MS,totalMs=FETCH_TOTAL_MS,fetchImpl=fetch}={}) {
  for(let attempt=0;attempt<2;attempt++) {
    const offset=fileSize(target);
    const controller=new AbortController();
    let idleTimer=null;
    let totalTimer=null;
    let timedOut=null;
    const stopTimers=()=>{
      if(idleTimer) clearTimeout(idleTimer);
      if(totalTimer) clearTimeout(totalTimer);
      idleTimer=null;
      totalTimer=null;
    };
    const abortWith=(message)=>{
      timedOut=message;
      controller.abort(new Error(message));
    };
    const armIdle=()=>{
      if(!(idleMs>0)) return;
      if(idleTimer) clearTimeout(idleTimer);
      idleTimer=setTimeout(()=>abortWith(`下载空闲超过 ${Math.max(1,Math.round(idleMs/1000))} 秒`),idleMs);
    };
    if(totalMs>0) totalTimer=setTimeout(()=>abortWith(`下载超过 ${Math.max(1,Math.round(totalMs/60000))} 分钟`),totalMs);
    try {
      armIdle();
      const headers={};
      if(offset>0) headers.Range=`bytes=${offset}-`;
      const response=await fetchImpl(url,{redirect:'follow',signal:controller.signal,headers});
      if(response.status===416&&offset>0) {
        // The partial file cannot be resumed; start over once from zero.
        try {fs.rmSync(target,{force:true});} catch {}
        stopTimers();
        continue;
      }
      if(!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText||''}`.trim());
      const resuming=response.status===206&&offset>0;
      const contentLength=Number(response.headers.get('content-length'))||0;
      const total=resuming?offset+contentLength:(contentLength||null);
      const handle=fs.openSync(target,resuming?'a':'w',0o600);
      let written=resuming?offset:0;
      try {
        for await (const chunk of response.body) {
          armIdle();
          fs.writeSync(handle,chunk);
          written+=chunk.length;
          if(onProgress) onProgress({bytes:written,total,percent:total?Math.round(written/total*1000)/10:null});
        }
      } finally {
        try {fs.closeSync(handle);} catch { /* already closed */ }
      }
      stopTimers();
      if(fileSize(target)>0) return;
      throw new Error('下载的文件为空');
    } catch(error) {
      stopTimers();
      const reason=controller.signal.reason;
      const failure=timedOut?new Error(timedOut):(error?.name==='AbortError'&&reason instanceof Error?reason:error);
      throw new Error(`fetch 下载失败：${errorText(failure)}`);
    }
  }
  throw new Error('下载失败：服务端不支持断点续传');
}

// curl knows proxy environment variables, redirects, retries and byte ranges;
// fetch is the fallback for a host without curl (and also resumes). Both write
// to a caller-owned partial file so a failed or truncated download can never
// replace a verified cache entry.
export async function defaultDownload(url,target,{onProgress=null,curl=undefined,fetchImpl=fetch,idleMs=FETCH_IDLE_MS,totalMs=FETCH_TOTAL_MS}={}) {
  const curlPath=curl===undefined?curlExecutable():curl;
  let curlError=null;
  if(curlPath) {
    const hadPartial=fileSize(target)>0;
    try {
      await spawnCurlDownload(curlPath,url,target,{onProgress,resume:hadPartial});
      if(fileSize(target)>0) return;
    } catch(error) {
      curlError=error;
      // A mirror without Range support rejects `-C -` (exit 33). Drop the
      // partial file and retry once from zero instead of failing repeatedly.
      if(hadPartial&&(error.curlCode===33||/range/i.test(error.message)||(error.curlCode===22&&/\b416\b/.test(error.message)))) {
        try {fs.rmSync(target,{force:true});} catch {}
        try {
          await spawnCurlDownload(curlPath,url,target,{onProgress,resume:false});
          if(fileSize(target)>0) return;
        } catch(retryError) { curlError=retryError; }
      }
    }
  }
  try {
    await fetchDownload(url,target,{onProgress,fetchImpl,idleMs,totalMs});
  } catch(error) {
    const parts=[];
    if(curlError) parts.push(`curl 下载失败：${curlError.message}`);
    parts.push(errorText(error));
    throw new Error(parts.join('；'));
  }
}

// Synchronous on purpose: a streaming pipeline that fails leaves the output
// file handle open for a moment, and Windows refuses to delete that temp file
// (the cleanup in the catch block would silently leave it behind). Engine
// archives are tens of megabytes and unpacked once per install.
function gunzipFile(source,destination) {
  fs.writeFileSync(destination,zlib.gunzipSync(fs.readFileSync(source)),{mode:0o600});
}

// Older builds named every attempt `<target>.download-<pid>-<ts>`; a killed
// installer or an orphaned curl left those behind forever because cleanup ran
// only in the catch branch and pruning only after a successful activation.
function cleanupStaleTemp(dir,base) {
  let names=[];
  try {names=fs.readdirSync(dir);} catch {return 0;}
  const keepPart=`${base}${PART_SUFFIX}`;
  let removed=0;
  for(const name of names) {
    const stale=name.includes('.download-')
      || name.endsWith(UNPACK_SUFFIX)
      || (name.endsWith(PART_SUFFIX)&&name!==keepPart);
    if(!stale) continue;
    try {fs.rmSync(path.join(dir,name),{force:true});removed+=1;} catch { /* in use */ }
  }
  return removed;
}

// Returns {path,digest,origin}. Throws with the download URL and the offline
// hint when no candidate matches; the caller prints this message verbatim.
export async function ensureEngine({source,p,integrity,log=console.log,exec=runCommand,download=defaultDownload,environment=process.env,sleep=defaultSleep,retryDelays=RETRY_DELAYS,onProgress=null,localOnly=false}={}) {
  if(!integrity) throw new Error('缺少 integrity.json，无法校验原生引擎');
  const key=platform.integrityKeyFor();
  const expected=expectedDigest(integrity,key);
  if(!expected) throw new Error(`桥接程序校验失败（${key}）：integrity.json 缺少该平台的摘要`);
  const cache=engineCachePath(p,integrity,key);
  const rejected=[];
  for(const candidate of localCandidates(source,p,integrity,key,environment)) {
    if(!fs.existsSync(candidate)) continue;
    try {
      if(candidate.endsWith('.gz')) {
        // Release assets are gzip archives: accept the downloaded `.gz` file
        // directly, verify the unpacked binary and cache the plain executable.
        if(engineAssetCompression(integrity,key)!=='gzip') {
          rejected.push(`${candidate}（当前平台不需要 gzip 资产）`);
          continue;
        }
        const data=zlib.gunzipSync(fs.readFileSync(candidate));
        const digest=createHash('sha256').update(data).digest('hex');
        if(digest!==expected) {
          rejected.push(`${candidate}（SHA-256 不匹配）`);
          continue;
        }
        fs.mkdirSync(path.dirname(cache),{recursive:true,mode:0o700});
        fs.writeFileSync(cache,data,{mode:0o755});
        return {path:cache,digest,origin:'local'};
      }
      const digest=sha256File(candidate);
      if(digest!==expected) {
        rejected.push(`${candidate}（SHA-256 不匹配）`);
        continue;
      }
      return {path:candidate,digest,origin:path.resolve(candidate)===path.resolve(cache)?'cache':'local'};
    } catch(error) {
      rejected.push(`${candidate}（${error.message}）`);
    }
  }
  const url=engineAssetUrl(integrity,key,environment);
  if(localOnly) {
    const details=rejected.length?`：${rejected.join('；')}`:'：未找到本地引擎文件';
    throw new Error(`原生引擎校验失败（${key}）${details}。请确认文件为 ${engineBinaryName(integrity,key)} 或对应的 Release 资产 ${engineAssetName(integrity,key)}，且 SHA-256 与 integrity.json 一致`);
  }
  if(!url) {
    throw new Error(`未找到可用的原生引擎（${key}），且 integrity.json 没有配置下载地址。请把 ${engineBinaryName(integrity,key)} 放到 ${environment[ASSET_DIR_ENV]||ASSET_DIR_ENV} 指定的目录，或在源码目录执行对应平台的构建脚本。`);
  }
  const target=cache;
  fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
  const partial=`${target}${PART_SUFFIX}`;
  const unpacked=`${target}${UNPACK_SUFFIX}`;
  cleanupStaleTemp(path.dirname(target),path.basename(target));
  const statePath=p?.root?path.join(p.root,DOWNLOAD_STATE_FILE):null;
  let lastProgress=null;
  let lastWrite=0;
  const writeProgress=(payload,{force=false}={})=>{
    lastProgress=payload;
    if(typeof onProgress==='function') { try {onProgress(payload);} catch { /* observers must not break the download */ } }
    if(!statePath) return;
    const stamp=Date.now();
    if(!force&&stamp-lastWrite<300) return;
    lastWrite=stamp;
    try {
      fs.mkdirSync(path.dirname(statePath),{recursive:true,mode:0o700});
      fs.writeFileSync(statePath,JSON.stringify({
        asset:engineAssetName(integrity,key),
        url,
        ...payload,
        updated:new Date(stamp).toISOString()
      },null,2)+'\n');
    } catch { /* progress is best-effort */ }
  };
  const clearProgress=()=>{
    if(!statePath) return;
    try {fs.rmSync(statePath,{force:true});} catch { /* best effort */ }
  };
  const maxAttempts=DOWNLOAD_ATTEMPTS;
  log(`正在下载原生引擎（${key}，${engineAssetName(integrity,key)}）…`);
  let lastError=null;
  for(let attempt=1;attempt<=maxAttempts;attempt++) {
    let stage='download';
    try {
      try {fs.rmSync(unpacked,{force:true});} catch { /* stale unpack */ }
      const report=(info={})=>{
        let bytes=Number.isFinite(info.bytes)?info.bytes:fileSize(partial);
        let percent=Number.isFinite(info.percent)?info.percent:null;
        let total=Number.isFinite(info.total)&&info.total>0?info.total:null;
        if(percent!==null&&percent>0&&bytes>0&&total===null) total=Math.round(bytes/(percent/100));
        if(percent===null&&total!==null&&total>0) percent=Math.round(bytes/total*1000)/10;
        writeProgress({state:'downloading',attempt,attempts:maxAttempts,bytes,percent,total});
      };
      report({bytes:fileSize(partial),percent:attempt===1?null:(lastProgress?.percent??null),total:lastProgress?.total??null});
      if(attempt>1) log(`正在继续下载原生引擎（第 ${attempt}/${maxAttempts} 次，已下载 ${fileSize(partial)} 字节）…`);
      await download(url,partial,{
        onProgress:(info)=>report(info),
        idleMs:FETCH_IDLE_MS,
        totalMs:FETCH_TOTAL_MS
      });
      let binary=partial;
      if(engineAssetCompression(integrity,key)) {
        stage='unpack';
        gunzipFile(partial,unpacked);
        binary=unpacked;
      }
      stage='verify';
      const digest=sha256File(binary);
      if(digest!==expected) {
        const mismatch=new Error(`下载文件的 SHA-256 不匹配（${digest} != ${expected}）`);
        try {fs.rmSync(partial,{force:true});fs.rmSync(unpacked,{force:true});} catch { /* best effort */ }
        throw mismatch;
      }
      fs.chmodSync(binary,0o755);
      fs.renameSync(binary,target);
      // The compressed archive has done its job; never leave it in the cache.
      try {fs.rmSync(partial,{force:true});fs.rmSync(unpacked,{force:true});} catch { /* best effort */ }
      clearProgress();
      log(`原生引擎已下载并通过校验（${key}）`);
      return {path:target,digest,origin:'download'};
    } catch(error) {
      lastError=error;
      try {fs.rmSync(unpacked,{force:true});} catch { /* best effort */ }
      const message=String(error?.message||error);
      if(stage!=='download') {
        // A decompress/hash failure means the partial file is not a usable
        // resume base; drop it so the next attempt starts from zero.
        try {fs.rmSync(partial,{force:true});} catch { /* best effort */ }
      }
      if(attempt>=maxAttempts) break;
      const transient=stage==='download';
      log(transient
        ? `原生引擎下载未完成（第 ${attempt}/${maxAttempts} 次）：${message}；将续传重试…`
        : `原生引擎校验失败（第 ${attempt}/${maxAttempts} 次）：${message}`);
      const delay=transient?(retryDelays[Math.min(attempt-1,retryDelays.length-1)]??0):0;
      if(delay>0) await sleep(delay);
    }
  }
  const details=rejected.length?`\n已跳过的本地候选：${rejected.join('；')}`:'';
  const message=`原生引擎下载失败：${lastError?.message||'未知错误'}（已尝试 ${maxAttempts} 次）\n地址：${url}${details}\n请检查网络或代理；也可把 ${engineBinaryName(integrity,key)} 放到 ${environment[ASSET_DIR_ENV]||ASSET_DIR_ENV} 指定的目录后重试，或在控制台「版本与环境」中手动导入引擎文件。`;
  writeProgress({
    state:'failed',failed:true,error:message,attempt:maxAttempts,attempts:maxAttempts,
    bytes:lastProgress?.bytes??fileSize(partial),
    total:lastProgress?.total??null,
    percent:lastProgress?.percent??null
  },{force:true});
  throw new Error(message);
}

// Keep only the engine that was just staged. The cache is keyed by the asset
// name, so an unchanged engine is reused across plugin releases.
export function pruneEngineCache(p,keep) {
  const root=path.join(p.target,'engine-cache');
  let keys=[];
  try {keys=fs.readdirSync(root,{withFileTypes:true});} catch {return 0;}
  let removed=0;
  for(const entry of keys) {
    const directory=path.join(root,entry.name);
    if(!entry.isDirectory()) {
      try {fs.rmSync(directory,{force:true});removed+=1;} catch { /* in use */ }
      continue;
    }
    let files=[];
    try {files=fs.readdirSync(directory);} catch {continue;}
    for(const name of files) {
      const full=path.join(directory,name);
      if(path.resolve(full)===path.resolve(keep)) continue;
      try {fs.rmSync(full,{recursive:true,force:true});removed+=1;} catch { /* in use */ }
    }
    try {if(fs.readdirSync(directory).length===0) fs.rmdirSync(directory);} catch { /* not empty */ }
  }
  return removed;
}

export default {
  ensureEngine,
  pruneEngineCache,
  engineAssetName,
  engineAssetCompression,
  engineBinaryName,
  engineAssetRelease,
  engineAssetUrl,
  engineVersionFor,
  engineCachePath,
  defaultDownload,
  sha256File,
};
