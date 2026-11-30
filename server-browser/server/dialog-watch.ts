import { withTimeout } from './budgets';

/**
 * Dialogs in pages the plugin's Playwright connection has not reported yet.
 *
 * Every CDP client that auto-attaches with waitForDebuggerOnStart (Playwright does, so Playwright MCP in agent mode does too)
 * holds a new page until it sends Runtime.runIfWaitingForDebugger, and the first client to send it lets the page run for all
 * of them. A popup that opens a dialog at once can therefore do so before the plugin's Playwright has turned Page on for it:
 * Playwright handles every incoming CDP message one task later (setImmediate), so a busy connection easily comes last.
 * Chromium reports a dialog only to sessions whose Page domain was on when it opened, and only those can answer it. Playwright,
 * still waiting for the popup's frame tree, drops the dialog even when it is reported, and reports the page only once the
 * dialog is gone, so neither the tab nor its dialog reaches the plugin.
 *
 * This is a connection of its own. It attaches to every page of the default browser context as the page is created, never
 * holds one, and turns Page on straight from the socket callback, so its Page is on in time and it can show and answer such a
 * dialog. It needs the WebSocket client that Node has built in since version 22; without one there is no watch.
 */
export type WatchedDialog={targetId:string;type:'alert'|'confirm'|'prompt'|'beforeunload';message:string;defaultValue:string;respond(accept:boolean,promptText?:string):Promise<void>};
export type DialogWatch={close():void};
type Listeners={opened(dialog:WatchedDialog):void;closed(targetId:string):void};

/** Null when the connection cannot be made within timeoutMs. closed: the target's dialog was answered, or the target went away. */
export async function watchDialogs(endpoint:string,on:Listeners,timeoutMs=3000):Promise<DialogWatch|null>{
 if(typeof WebSocket!=='function')return null;
 let socket:WebSocket;try{socket=new WebSocket(endpoint);}catch{return null;}
 let lastId=0,context:string|undefined;const replies=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>(),targets=new Map<string,string>();
 const send=(method:string,params:Record<string,unknown>={},sessionId?:string)=>new Promise<any>((resolve,reject)=>{
  if(socket.readyState!==WebSocket.OPEN){reject(new Error('dialog watch closed'));return;}
  const id=++lastId;replies.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
 });
 const timedOut=()=>{throw new Error('dialog watch timeout');};
 socket.onmessage=event=>{
  let message:{id?:number;method?:string;params?:any;sessionId?:string;result?:unknown;error?:{message?:string}};try{message=JSON.parse(String(event.data));}catch{return;}
  if(typeof message.id==='number'){const reply=replies.get(message.id);replies.delete(message.id);if(message.error)reply?.reject(new Error(message.error.message??'CDP error'));else reply?.resolve(message.result);return;}
  const params=message.params??{};
  if(message.method==='Target.attachedToTarget'){
   const info=params.targetInfo;if(info?.type!=='page'||(context&&info.browserContextId!==context))return;
   // Not awaited: the answer waits for a dialog the page may open first. Never runIfWaitingForDebugger: holding pages is Playwright's.
   targets.set(params.sessionId,info.targetId);void send('Page.enable',{},params.sessionId).catch(()=>{});return;
  }
  if(message.method==='Target.detachedFromTarget'){const targetId=targets.get(params.sessionId);targets.delete(params.sessionId);if(targetId)on.closed(targetId);return;}
  const sessionId=message.sessionId,targetId=sessionId?targets.get(sessionId):undefined;if(!targetId)return;
  if(message.method==='Page.javascriptDialogOpening')on.opened({targetId,type:params.type,message:String(params.message??''),defaultValue:String(params.defaultPrompt??''),
   respond:async(accept,promptText)=>{await send('Page.handleJavaScriptDialog',{accept,...(promptText!==undefined?{promptText}:{})},sessionId);}});
  else if(message.method==='Page.javascriptDialogClosed')on.closed(targetId);
 };
 const open=await withTimeout(new Promise<boolean>(resolve=>{socket.onopen=()=>resolve(true);socket.onerror=()=>resolve(false);}),timeoutMs,()=>false);
 socket.onclose=()=>{for(const reply of replies.values())reply.reject(new Error('dialog watch closed'));replies.clear();targets.clear();};
 const close=()=>{try{socket.close();}catch{}};
 if(!open){close();return null;}
 try{
  // Pages of other browser contexts (another client's own) are not the plugin's tabs.
  context=(await withTimeout(send('Target.getBrowserContexts'),timeoutMs,timedOut))?.defaultBrowserContextId;
  await withTimeout(send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,flatten:true,filter:[{type:'page'}]}),timeoutMs,timedOut);
 }catch{close();return null;}
 return {close};
}
