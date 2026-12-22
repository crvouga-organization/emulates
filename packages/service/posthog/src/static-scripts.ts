/**
 * Static scripts that `posthog-js` lazy-loads from `/static/*`, `/static/{version}/*`,
 * and `/array/{token}/array.js`.
 *
 * Callers can supply `readStaticAsset` (or `posthogDistAssets()` from `./server` in Node)
 * to serve the real files from an installed `posthog-js/dist`. Otherwise, built-in stubs
 * answer 200 with a JavaScript content type and no console errors; `array.js` drains any
 * queued snippet `posthog.init(...)` and method calls.
 */

export const STATIC_SCRIPTS = [
  "array.js",
  "recorder.js",
  "lazy-recorder.js",
  "posthog-recorder.js",
  "surveys.js",
  "exception-autocapture.js",
  "dead-clicks-autocapture.js",
  "web-vitals.js",
  "toolbar.js",
] as const

export type StaticScriptName = (typeof STATIC_SCRIPTS)[number]

const STATIC_SCRIPT_SET = new Set<string>(STATIC_SCRIPTS)

export const isStaticScript = (name: string): name is StaticScriptName =>
  STATIC_SCRIPT_SET.has(name)

/**
 * Built-in snippet-compatible `array.js` stub.
 *
 * Drains `window.posthog._i` (queued `posthog.init(token, config, name)` calls from the
 * standard PostHog snippet) and any queued array method calls, without throwing in browsers
 * or sandboxed JS evaluators.
 */
const arrayStub = (defaultHost: string): string =>
  `(function(){
var root=typeof window!=="undefined"?window:globalThis;
var prior=root.posthog;
var queuedInits=prior&&Array.isArray(prior._i)?prior._i.slice():[];
var queuedCalls=Array.isArray(prior)?prior.slice():[];
var makeInstance=function(){
  var apiHost=${JSON.stringify(defaultHost)};
  var token="";
  var distinctId="anon_"+Math.random().toString(36).slice(2,10);
  var flags={};
  var payloads={};
  var callbacks=[];
  var superProps={};
  var optedOut=false;
  var recording=false;
  var post=function(path,body){
    if(typeof fetch!=="function"||!apiHost||!token)return Promise.resolve(null);
    return fetch(apiHost.replace(/\\/+$/,"")+path,{
      method:"POST",
      headers:{"content-type":"application/json"},
      body:JSON.stringify(body)
    }).catch(function(){return null;});
  };
  var instance={
    __loaded:true,
    config:{},
    init:function(apiKey,config,name){
      token=String(apiKey||"");
      instance.config=config&&typeof config==="object"?Object.assign({},config):{};
      if(typeof instance.config.api_host==="string"&&instance.config.api_host){
        apiHost=instance.config.api_host;
      }
      if(name&&typeof name==="string"&&name!=="posthog"){
        instance[name]=instance;
      }
      if(typeof instance.config.loaded==="function"){
        instance.config.loaded(instance);
      }
      if(instance.config.advanced_disable_feature_flags!==true&&instance.config.advanced_disable_decide!==true){
        instance.reloadFeatureFlags();
      }
      return instance;
    },
    capture:function(event,properties){
      if(optedOut)return;
      return post("/e/",{
        api_key:token,
        event:event,
        distinct_id:distinctId,
        properties:Object.assign({token:token,distinct_id:distinctId},superProps,properties||{})
      });
    },
    identify:function(id,properties,propertiesOnce){
      if(id!==undefined&&id!==null)distinctId=String(id);
      return instance.capture("$identify",Object.assign(
        properties?{$set:properties}:{},
        propertiesOnce?{$set_once:propertiesOnce}:{}
      ));
    },
    reset:function(){
      distinctId="anon_"+Math.random().toString(36).slice(2,10);
      superProps={};
    },
    get_distinct_id:function(){return distinctId;},
    register:function(props){if(props&&typeof props==="object")Object.assign(superProps,props);},
    unregister:function(key){delete superProps[key];},
    isFeatureEnabled:function(key){return Boolean(flags[key]);},
    getFeatureFlag:function(key){return flags[key];},
    getFeatureFlagPayload:function(key){return payloads[key];},
    onFeatureFlags:function(cb){
      if(typeof cb==="function"){
        callbacks.push(cb);
        cb(Object.keys(flags),flags);
      }
    },
    reloadFeatureFlags:function(){
      return post("/flags/?v=2",{token:token,distinct_id:distinctId}).then(function(res){
        if(!res||!res.ok)return;
        return res.json().then(function(data){
          if(data&&data.flags&&typeof data.flags==="object"){
            flags={};
            payloads={};
            Object.keys(data.flags).forEach(function(k){
              var entry=data.flags[k];
              if(!entry)return;
              flags[k]=entry.variant!=null?entry.variant:Boolean(entry.enabled);
              if(entry.metadata&&entry.metadata.payload!==undefined){
                try{payloads[k]=JSON.parse(entry.metadata.payload);}catch(_){payloads[k]=entry.metadata.payload;}
              }
            });
            callbacks.forEach(function(cb){cb(Object.keys(flags),flags);});
          }
        }).catch(function(){});
      });
    },
    opt_in_capturing:function(){optedOut=false;},
    opt_out_capturing:function(){optedOut=true;},
    has_opted_out_capturing:function(){return optedOut;},
    startSessionRecording:function(){recording=true;},
    stopSessionRecording:function(){recording=false;},
    sessionRecordingStarted:function(){return recording;},
    setPersonProperties:function(props,propsOnce){
      return instance.capture("$set",Object.assign(
        props?{$set:props}:{},
        propsOnce?{$set_once:propsOnce}:{}
      ));
    },
    debug:function(){},
    _i:[]
  };
  return instance;
};
var ph=makeInstance();
root.posthog=ph;
for(var i=0;i<queuedInits.length;i++){
  var entry=queuedInits[i];
  if(Array.isArray(entry))ph.init(entry[0],entry[1],entry[2]);
}
for(var j=0;j<queuedCalls.length;j++){
  var call=queuedCalls[j];
  if(Array.isArray(call)&&typeof call[0]==="string"&&typeof ph[call[0]]==="function"){
    ph[call[0]].apply(ph,call.slice(1));
  }
}
})();
`

export const renderStaticScript = (
  name: StaticScriptName,
  options: {
    readStaticAsset?: ((filename: string) => string | undefined) | undefined
    origin?: string | undefined
  } = {},
): string => {
  const provided = options.readStaticAsset?.(name)
  if (typeof provided === "string") return provided
  if (name === "array.js") return arrayStub(options.origin ?? "")
  return `/* emulates: ${name} stub */\n`
}
