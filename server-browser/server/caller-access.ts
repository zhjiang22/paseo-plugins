import type { PluginHandlerContext } from '@getpaseo/plugin/server';
import { t } from '../shared/text';
import { listBrowserWorkspaces, type PaseoWorkspace } from './service';

type Paseo=PluginHandlerContext['paseo'];
/** A viewer polls several times a second, so its workspace list is kept this long. A limit set meanwhile applies by then. */
export const CALLER_TTL_MS=5_000;

/** What the caller of an RPC may hear about. */
export interface Caller {
  /** The workspaces their own client lists; empty when there was no need to ask it. */
  readonly listed:ReadonlySet<string>;
  /** Whether the caller's own client lists this workspace. */
  sees(workspaceId:string):boolean;
  /** Whether nothing is hidden from the caller: then what belongs to no open workspace is theirs to know, too. */
  seesAll():Promise<boolean>;
}
/** A host before Paseo 0.23, where no caller is limited, or a call on the plugin's own client. */
export const UNLIMITED:Caller={listed:new Set(),sees:()=>true,seesAll:async()=>true};
interface View { at:number; ids:ReadonlySet<string>; all?:boolean }

/**
 * From Paseo 0.23 a session can be limited to some projects, workspaces or folders and still call the plugin. Nothing in the
 * handler's context says so; only what its own client lists differs. So everything the plugin found with its own client
 * (server/own-client.ts) is cut to that list before it answers. Lists are kept per host session and account, never shared.
 */
export class CallerAccess {
  private readonly views=new Map<string,View>();
  private generation=0;
  constructor(private readonly own:Paseo|undefined,private readonly open:(own:Paseo)=>Promise<PaseoWorkspace[]>,private readonly dataRoot:string,private readonly now:()=>number=Date.now){}
  /** A workspace was created: every list is read again, so that it shows at once. An archived one is WorkspaceDirectory's to refuse. */
  invalidate():void{this.generation++;this.views.clear();}
  async of(context:PluginHandlerContext,fresh=false):Promise<Caller>{
    const {paseo}=context,own=this.own;
    if(!own||paseo===own)return UNLIMITED;
    const view=(fresh?undefined:this.kept(context))??await this.read(context);
    return {
      listed:view.ids,sees:id=>view.ids.has(id),
      // Two questions, as either alone lets some limited callers through: one whose limit happens to cover every open workspace
      // (with none open, any limit does) is refused the folder that holds the browser data; one limited to a folder around that
      // data misses workspaces elsewhere. Listing terminals there only asks: it is the host's check of a folder, and starts nothing.
      seesAll:async()=>view.all??=(await this.open(own)).every(item=>view.ids.has(item.id))&&await paseo.terminals.list({cwd:this.dataRoot}).then(()=>true,()=>false),
    };
  }
  /** Rejects unless the caller's own client lists the workspace; one their kept list lacks is confirmed with a fresh one. */
  async require(context:PluginHandlerContext,workspaceId:string):Promise<void>{
    const kept=this.kept(context);
    if((await this.of(context)).sees(workspaceId)||kept&&(await this.of(context,true)).sees(workspaceId))return;
    throw new Error(t('serverError.workspaceUnavailable'));
  }
  private key(context:object):string|undefined{
    const {account,origin}=context as {account?:{id?:string};origin?:{sessionId?:string}};
    return origin?.sessionId?JSON.stringify([account?.id,origin.sessionId]):undefined;
  }
  private kept(context:object):View|undefined{
    const key=this.key(context),view=key?this.views.get(key):undefined;
    return view&&this.now()-view.at<CALLER_TTL_MS?view:undefined;
  }
  /** Each call that needs a list reads its own: a list under way is not shared, as it fails once the call that started it returns. */
  private async read(context:PluginHandlerContext):Promise<View>{
    const at=this.now(),key=this.key(context),generation=this.generation;
    const view:View={at,ids:new Set((await listBrowserWorkspaces(context.paseo)).map(item=>item.id))};
    for(const [id,item] of this.views)if(at-item.at>=CALLER_TTL_MS)this.views.delete(id);
    if(key&&generation===this.generation)this.views.set(key,view);
    return view;
  }
}
