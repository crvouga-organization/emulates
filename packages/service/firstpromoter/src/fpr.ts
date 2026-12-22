import { jsonRes, type OperationContext, opaqueToken } from "@crvouga/emulates-service"
import type { FirstPromoterAPI } from "./index.js"
import type { PromoterRecord } from "./state.js"

/**
 * FirstPromoter browser tracking script (`GET /fpr.js`) and tracking endpoints (`POST /tr`,
 * `POST /rc`, `POST /get_details`).
 *
 * Cookie names (`_fprom_tid`, `_fprom_ref`, `_fprom_details`), query parameters (`fp_ref`, `fpr`,
 * `via`, `ref`, `a`, `_from`, `_by`, `deal`, `_go`, `_get`, `fpc`, `test_mode`), queue draining
 * (`window.fpr.q`), and endpoint paths (`/tr`, `/rc`, `/get_details`) match the live script served
 * at `https://cdn.firstpromoter.com/fpr.js`.
 */

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "cache-control": "no-store",
} as const

const corsJson = (status: number, body: unknown): Response => {
  const response = jsonRes(status, body)
  for (const [key, value] of Object.entries(CORS_HEADERS)) response.headers.set(key, value)
  return response
}

/** Form, JSON, or query parameters flattened into a string map. */
const readParams = (context: OperationContext): Map<string, string> => {
  const out = new Map<string, string>()
  for (const [key, value] of context.url.searchParams) out.set(key, value)
  const body = context.body
  if (
    (body.kind === "json" || body.kind === "form") &&
    body.value &&
    typeof body.value === "object"
  ) {
    for (const [key, value] of Object.entries(body.value as Record<string, unknown>)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        out.set(key, String(value))
      }
    }
  }
  return out
}

const validHttpUrl = (value: string | undefined): string | undefined => {
  if (!value || !URL.canParse(value)) return undefined
  const parsed = new URL(value)
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : undefined
}

const referrerSource = (referrer: string | undefined): string | undefined => {
  const trimmed = referrer?.trim()
  if (!trimmed) return undefined
  if (URL.canParse(trimmed)) {
    const parsed = new URL(trimmed)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.hostname
  }
  return trimmed
}

/** Build the browser `fpr.js` script pointing its tracking calls at `fallbackBaseUrl`. */
export const renderFprScript = (fallbackBaseUrl: string): string =>
  `(function(){"use strict";` +
  `var baseUrl=(function(){try{var s=typeof document!=="undefined"&&document.currentScript&&document.currentScript.src;if(s){var u=new URL(s);return u.origin+u.pathname.replace(/\\/fpr\\.js$/,"");}}catch(e){}return ${JSON.stringify(fallbackBaseUrl)};})();` +
  `var TR_URL=baseUrl+"/tr",RC_URL=baseUrl+"/rc",DETAILS_URL=baseUrl+"/get_details";` +
  `var DETAILS_COOKIE="_fprom_details",TID_COOKIE="_fprom_tid",REF_COOKIE="_fprom_ref";` +
  `var DEFAULT_LIFE_MIN=86400,DETAILS_LIFE_MIN=1440,MAX_LEN=2048,MAX_BEACON=8000;` +
  `var REF_PARAMS=["fp_ref","fpr","via","ref","a","_from","_by","deal","_go","_get"];` +
  `var a={},cookieLifeMin=null,queueChain=Promise.resolve();` +
  `function isLoaded(){return Boolean(window.fprom_loaded);}` +
  `function isFn(fn){return typeof fn==="function";}` +
  `function merge(patch){if(!patch||typeof patch!=="object")return;for(var k in patch){if(Object.prototype.hasOwnProperty.call(patch,k)&&patch[k]!==undefined)a[k]=patch[k];}}` +
  `function parseJson(text,strict){var out;try{out=JSON.parse(text);}catch(e){}if(!strict||out)return out||{};}` +
  `function rootDomainPart(host,min){return(new RegExp("^(?:.*?\\\\.)?([a-zA-Z0-9\\\\-_]{"+min+",}\\\\.(?:\\\\w{2,8}|\\\\w{2,5}\\\\.\\\\w{2,4}))$").exec(host)||[])[1]||"";}` +
  `function computeDomain(host){if(!host||host==="localhost"||/^\\d+(?:\\.\\d+){3}$/.test(host))return"";var d3=rootDomainPart(host,3),d4=rootDomainPart(host,4);return d3.length>d4.length?d3:d4;}` +
  `function queryParam(name){try{return new URLSearchParams(window.location.search).get(name);}catch(e){return null;}}` +
  `function cleanUrlParams(names){try{var list=names||REF_PARAMS;var changed=false;var sp=new URLSearchParams(window.location.search);for(var i=0;i<list.length;i++){if(sp.has(list[i])){sp.delete(list[i]);changed=true;}}if(changed&&window.history&&isFn(window.history.replaceState)){var qs=sp.toString();window.history.replaceState(null,"",window.location.pathname+(qs?"?"+qs:""));}}catch(e){}}` +
  `function readCookie(name){var raw=(typeof document!=="undefined"&&document.cookie)||"";var prefix=name+"=";var parts=raw.split(";");for(var i=0;i<parts.length;i++){var item=parts[i];while(item.charAt(0)===" ")item=item.substring(1);if(item.indexOf(prefix)===0)return decodeURIComponent(item.substring(prefix.length));}return null;}` +
  `function writeCookie(name,value,minutes){if(typeof document==="undefined")return;var exp="",dom="";if(minutes){var d=new Date();d.setTime(d.getTime()+minutes*60*1000);exp="; expires="+d.toUTCString();}if(a.domain)dom="; domain=."+a.domain;document.cookie=name+"="+encodeURIComponent(value)+exp+dom+"; path=/";}` +
  `function setTid(val){if(!val)return;writeCookie(TID_COOKIE,val,cookieLifeMin||DEFAULT_LIFE_MIN);a.cookie_tid=val;a.tid=val;}` +
  `function setRef(val){if(!val)return;writeCookie(REF_COOKIE,val,cookieLifeMin||DEFAULT_LIFE_MIN);a.cookie_ref_id=val;a.ref_id=val;}` +
  `function setDetails(val){if(!val)return;a.details=val;delete a.include_details;writeCookie(DETAILS_COOKIE,JSON.stringify(val),DETAILS_LIFE_MIN);}` +
  `function uuid(){if(typeof crypto!=="undefined"&&isFn(crypto.randomUUID))return crypto.randomUUID();return"xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g,function(c){var r=Math.random()*16|0;return(c==="x"?r:r&3|8).toString(16);});}` +
  `function encodeForm(obj){var out=[];for(var k in obj){if(Object.prototype.hasOwnProperty.call(obj,k)&&obj[k]!==undefined&&obj[k]!==null){out.push(encodeURIComponent(k)+"="+encodeURIComponent(String(obj[k])));}}return out.join("&");}` +
  `function snapshot(extra){var out={};for(var k in a){if(Object.prototype.hasOwnProperty.call(a,k)&&k.indexOf("on")!==0&&k!=="details"&&a[k]!==undefined&&a[k]!==null)out[k]=a[k];}if(extra&&typeof extra==="object"){for(var j in extra){if(Object.prototype.hasOwnProperty.call(extra,j)&&j.indexOf("on")!==0&&j!=="details"&&extra[j]!==undefined&&extra[j]!==null)out[j]=extra[j];}}return out;}` +
  `function postForm(url,payload){var body=encodeForm(payload);if(typeof fetch==="function"){return fetch(url,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:body}).then(function(res){return res.text().then(function(text){return{status:res.status,data:parseJson(text)};});}).catch(function(){return{status:0,data:{}};});}return new Promise(function(resolve){try{var xhr=new XMLHttpRequest();xhr.open("POST",url);xhr.setRequestHeader("Content-Type","application/x-www-form-urlencoded");xhr.onload=function(){resolve({status:xhr.status,data:parseJson(xhr.responseText)});};xhr.onerror=function(){resolve({status:0,data:{}});};xhr.send(body);}catch(e){resolve({status:0,data:{}});}});}` +
  `function shouldTrackClick(){return Boolean((a.ref_id&&a.ref_id!==a.cookie_ref_id)||(!a.tid&&a.url_tracking));}` +
  `function hasFreshDetails(){return Boolean(a.details&&a.details.ref_id===a.ref_id&&!shouldTrackClick());}` +
  `function fetchDetails(){if(!isFn(a.onDetailsFunc))return;if(hasFreshDetails()){a.onDetailsFunc(a.details);return;}a.include_details=true;if(!shouldTrackClick()&&a.tid){queueChain=queueChain.then(function(){return postForm(DETAILS_URL,snapshot()).then(function(res){if(res.status===200&&res.data&&res.data.details){setDetails(res.data.details);a.onDetailsFunc(res.data.details);}});});}}` +
  `function sendRepeatClickBeacon(){try{if(typeof navigator==="undefined"||!isFn(navigator.sendBeacon))return;var sp=new URLSearchParams();sp.append("cid",a.cid||"");sp.append("tid",a.tid||"");sp.append("ref_id",a.url_ref_id||"");sp.append("url",(a.url||"").slice(0,MAX_LEN));var ref=a.referrer||"";if(ref.length<=MAX_LEN)sp.append("referrer",ref);if(sp.toString().length>MAX_BEACON)sp.delete("referrer");if(sp.toString().length<=MAX_BEACON)navigator.sendBeacon(RC_URL,sp);}catch(e){}}` +
  `function readEnvironment(){a.domain=computeDomain((window.location&&window.location.hostname)||"");a.test_mode=queryParam("test_mode")==="1";if(!a.test_mode){a.cookie_tid=readCookie(TID_COOKIE);a.cookie_ref_id=readCookie(REF_COOKIE);a.details=parseJson(readCookie(DETAILS_COOKIE),true);}a.referrer=(typeof document!=="undefined"&&document.referrer)||"";var params=a.custom_param?[a.custom_param].concat(REF_PARAMS):REF_PARAMS;var found=null;for(var i=0;i<params.length;i++){var v=queryParam(params[i]);if(v){found=v;break;}}a.url_ref_id=found;a.ref_id=a.url_ref_id||a.cookie_ref_id;a.url=(window.location&&window.location.href)||"";a.tid=a.cookie_tid;var fpc=queryParam("fpc");if(fpc){var parts=fpc.split("--");if(parts[0]&&parts[1]){try{setTid(parts[0]);setRef(atob(parts[1]));cleanUrlParams(["fpc"]);}catch(e){}}}}` +
  `function trackEvent(event,payload,callback){if(event==="click"){merge(payload);if(!shouldTrackClick()){if(a.tid&&a.url_ref_id&&a.url_ref_id===a.cookie_ref_id&&!a.test_mode)sendRepeatClickBeacon();delete a.url_ref_id;if(isFn(callback))callback({});return;}a.tid=uuid();var clickPayload=snapshot({event:"click"});delete a.url_ref_id;queueChain=queueChain.then(function(){return postForm(TR_URL,clickPayload).then(function(res){var data=res.data||{};if(res.status===200){if(data.cookie_life)cookieLifeMin=1440*data.cookie_life;if(data.ref_id&&data.tid){setRef(data.ref_id);setTid(data.tid);if(data.clean_url)cleanUrlParams();}else{a.tid=a.cookie_tid||null;a.ref_id=a.cookie_ref_id||null;}if(a.include_details&&data.details){setDetails(data.details);fetchDetails();}}else{a.tid=a.cookie_tid||null;a.ref_id=a.cookie_ref_id||null;}if(isFn(callback))callback(data);});});return;}var callPayload=payload&&typeof payload==="object"?Object.assign({},payload):{};queueChain=queueChain.then(function(){merge(callPayload);var data=snapshot(callPayload);data.event=event;if(!data.tid&&!data.ref_id){if(isFn(callback))callback({});return;}return postForm(TR_URL,data).then(function(res){if(isFn(callback))callback(res.data||{});});});}` +
  `var methods={` +
  `set:function(opts){merge(opts);},` +
  `init:function(opts,cb){if(isLoaded())return;if(opts&&opts.custom_param)a.custom_param=opts.custom_param;readEnvironment();merge(opts);if(hasFreshDetails())delete a.include_details;window.fprom_loaded=true;if(isFn(cb))cb(a);if(isFn(a.onReadyFunc))a.onReadyFunc(a);},` +
  `click:function(payload,cb){trackEvent("click",payload,cb);},` +
  `referral:function(payload,cb){trackEvent("referral",payload,cb);},` +
  `sale:function(payload,cb){trackEvent("sale",payload,cb);},` +
  `urlTracking:function(){trackEvent("click",{url_tracking:true});},` +
  `onReady:function(cb){if(isLoaded())cb(a);else a.onReadyFunc=cb;},` +
  `details:function(cb){if(!isFn(cb))throw"Callback function is required!";a.onDetailsFunc=function(d){cb(d);};fetchDetails();},` +
  `crossDomain:function(domains){if(!a.tid||!a.ref_id||typeof document==="undefined"||!document.links)return;var list=Array.isArray(domains)?domains:[domains];for(var i=0;i<list.length;i++){for(var j=0;j<document.links.length;j++){var link=document.links[j];if(link.href&&link.href.indexOf(list[i])>-1){try{var u=new URL(link.href);u.searchParams.set("fpc",a.tid+"--"+btoa(a.ref_id));link.href=u.toString();}catch(e){}}}}}` +
  `};` +
  `methods.getDetails=methods.details;` +
  `var prior=window.fpr,q=prior&&Array.isArray(prior.q)?prior.q:[];` +
  `function dispatch(){var args=Array.prototype.slice.call(arguments);var cmd=args.shift();if(cmd&&isFn(methods[cmd]))return methods[cmd].apply(methods,args);}` +
  `window.FPROM={methods:methods,_fpr:dispatch,data:a};` +
  `window.fpr=dispatch;` +
  `while(q.length>0){dispatch.apply(null,q.shift());}` +
  `})();`

export class FprTracking {
  constructor(private readonly api: FirstPromoterAPI) {}

  private get state() {
    return this.api.state
  }

  private iso(): string {
    return new Date(this.api.clockNow()).toISOString()
  }

  private livePromoter(promoter: PromoterRecord | undefined): PromoterRecord | undefined {
    return promoter && promoter.state !== "archived" ? promoter : undefined
  }

  private detailsPayload(promoter: PromoterRecord, enrolment: PromoterRecord["campaigns"][number]) {
    const campaign = this.state.campaign(enrolment.campaign_id)
    const reward = campaign?.referralRewards[0]
    return {
      ref_id: enrolment.ref_token,
      promoter_id: promoter.id,
      campaign_id: enrolment.campaign_id,
      coupon: reward?.coupon ?? null,
    }
  }

  script(context: OperationContext): Response {
    const pathname = context.url.pathname.replace(/\/fpr\.js$/, "")
    const baseUrl = `${context.url.origin}${pathname}`
    return new Response(renderFprScript(baseUrl), {
      status: 200,
      headers: {
        "content-type": "application/javascript; charset=utf-8",
        ...CORS_HEADERS,
      },
    })
  }

  track(context: OperationContext): Response {
    const values = readParams(context)
    const event = values.get("event")?.trim() || ""
    if (event === "click") return this.trackClick(values)
    if (event === "referral") return this.trackReferral(values)
    if (event === "sale") {
      return corsJson(501, {
        message: "emulates: browser sale tracking is not modelled",
        code: "emulates_unsupported",
      })
    }
    return corsJson(400, { message: "Unsupported tracking event" })
  }

  private trackClick(values: Map<string, string>): Response {
    const refId = values.get("ref_id")?.trim()
    if (!refId) return corsJson(200, {})
    const promoter = this.livePromoter(this.state.find(refId, "ref_token"))
    const enrolment = promoter?.campaigns.find((c) => c.ref_token === refId)
    if (!promoter || !enrolment) return corsJson(200, {})
    const requestedTid = values.get("tid")?.trim()
    const tid =
      requestedTid && !this.state.clicks.has(requestedTid)
        ? requestedTid
        : `${opaqueToken(`tid:${refId}:${this.state.next("click")}`, 8)}-${this.state.next("click")}`
    const url = validHttpUrl(values.get("url"))
    const source = referrerSource(values.get("referrer"))
    const cid = values.get("cid")?.trim() || undefined
    this.state.clicks.insert(tid, {
      tid,
      promoter_id: promoter.id,
      ref_token: refId,
      at: this.iso(),
      ...(source ? { source } : {}),
      ...(url ? { url } : {}),
      ...(cid ? { cid } : {}),
    })
    this.state.promoters.update(String(promoter.id), {
      ...promoter,
      clicks: promoter.clicks + 1,
    })
    const includeDetails = values.get("include_details") === "true"
    return corsJson(200, {
      tid,
      ref_id: refId,
      cookie_life: 60,
      ...(includeDetails ? { details: this.detailsPayload(promoter, enrolment) } : {}),
    })
  }

  private trackReferral(values: Map<string, string>): Response {
    const email = values.get("email")?.trim()
    const uid = values.get("uid")?.trim() || null
    if (!email) return corsJson(400, { message: "Email is required" })
    const tid = values.get("tid")?.trim() || undefined
    const refId = values.get("ref_id")?.trim() || undefined
    const click = tid ? this.state.clicks.get(tid) : undefined
    const token = tid ? click?.ref_token : refId
    if (!token) return corsJson(404, { message: "Visitor not found" })
    const promoter = this.livePromoter(
      tid
        ? click
          ? this.state.byId(click.promoter_id)
          : undefined
        : this.state.find(token, "ref_token"),
    )
    const enrolment = promoter?.campaigns.find((c) => c.ref_token === token)
    if (!promoter || !enrolment) return corsJson(404, { message: "Visitor not found" })
    const exists = this.state.referrals.list({
      where: (r) =>
        r.email.toLowerCase() === email.toLowerCase() || (uid !== null && r.uid === uid),
    }).length
    if (exists > 0) return corsJson(422, { message: "Email has already been taken" })
    const referral = this.api.createReferral(promoter, enrolment, email, uid, click?.tid ?? null)
    const shown =
      (this.state.current().autoConvert ? this.api.convert(referral.id) : undefined) ?? referral
    return corsJson(200, {
      id: shown.id,
      email: shown.email,
      uid: shown.uid,
      state: shown.state,
      tid: shown.tid,
      ref_id: enrolment.ref_token,
    })
  }

  repeatClick(): Response {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }

  getDetails(context: OperationContext): Response {
    const values = readParams(context)
    const tid = values.get("tid")?.trim() || undefined
    const refId = values.get("ref_id")?.trim() || undefined
    const click = tid ? this.state.clicks.get(tid) : undefined
    const token = click?.ref_token ?? refId
    if (!token) return corsJson(200, { details: null })
    const promoter = this.livePromoter(
      click ? this.state.byId(click.promoter_id) : this.state.find(token, "ref_token"),
    )
    const enrolment = promoter?.campaigns.find((c) => c.ref_token === token)
    if (!promoter || !enrolment) return corsJson(200, { details: null })
    return corsJson(200, { details: this.detailsPayload(promoter, enrolment) })
  }
}
