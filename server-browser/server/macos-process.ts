import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * macOS has no /proc, so whether a recorded browser process is the plugin's own Chromium is asked of ps. The MCP bridge
 * (bridge-source.ts) carries the same command, the same line pattern and the same rule in its own source; tests keep the
 * two equal.
 */

/** ps prints the process's user id and its arguments: no header, long lines not cut, no shell involved. */
export const PS='/bin/ps';
export const psArguments=(pid:number)=>['-ww','-o','uid=,args=','-p',String(pid)];

/** Runs ps for one process and returns what it printed. Tests give BrowserManager a stand-in. */
export type ProcessStatus=(pid:number)=>Promise<string>;
export const processStatus:ProcessStatus=async pid=>(await promisify(execFile)(PS,psArguments(pid),{timeout:5000})).stdout;

/** One line: the user id, a space, then the arguments. No line, or more than one, is not read. */
export const PROCESS_STATUS_LINE=/^\s*(\d+) (.*)$/;
export const readProcessStatus=(output:string)=>{
 const line=PROCESS_STATUS_LINE.exec(output.replace(/\n$/,''));
 return line?{uid:Number(line[1]),command:line[2]}:null;
};

/**
 * ps joins the arguments with spaces, so an argument with a space in it reads as several. The rule is the space-joined
 * reading the Linux check already accepts (Chromium may rewrite its arguments to one space-separated title): each of the two
 * arguments stands whole between spaces. ps writes some characters escaped (a backslash, a control character, and without a
 * UTF-8 locale a non-ASCII one), so a Profile path containing one is not found and the browser counts as not running.
 */
export const isBrowserProcessTitle=(command:string,profile:string)=>{
 const spaced=` ${command} `;
 return [`--user-data-dir=${profile}`,'--remote-debugging-address=127.0.0.1'].every(argument=>spaced.includes(` ${argument} `));
};

/** What ps printed names a process of user `uid` (by default this process's user) started with this Profile and with remote debugging on 127.0.0.1. */
export const isBrowserProcess=(output:string,profile:string,uid:number|undefined=process.getuid?.())=>{
 const listed=readProcessStatus(output);
 return listed!==null&&(uid===undefined||listed.uid===uid)&&isBrowserProcessTitle(listed.command,profile);
};
