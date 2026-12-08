import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * Windows has no /proc, so whether a recorded browser process is the plugin's own Chromium is asked of PowerShell. The MCP
 * bridge (bridge-source.ts) carries the same script and the same argument rule in its own source; tests keep the two equal.
 */

/** Prints the command line of process `pid`, and only when that process belongs to the current user (same SID). */
export const ownedCommandLineScript=(pid:number)=>`$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($p -and (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value){[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Write($p.CommandLine)}`;

/** Runs one PowerShell script and returns what it printed. Tests give BrowserManager a stand-in. */
export type PowerShell=(script:string)=>Promise<string>;
export const powershell:PowerShell=async script=>{
 const file=path.join(process.env.SystemRoot||process.env.SYSTEMROOT||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 return (await promisify(execFile)(file,['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:5000})).stdout;
};

/**
 * A Windows command line as its arguments, as far as this check needs: a space or a tab outside "…" ends an argument (so
 * does a line end, which no path can contain), and the quotes themselves are dropped. Other Unicode spaces are part of
 * an argument, as they are for Windows: a Profile path may contain one.
 */
export const windowsArguments=(commandLine:string)=>(commandLine.match(/(?:[^" \t\r\n]+|"[^"]*")+/g)??[]).map(argument=>argument.replace(/"/g,''));

/** The plugin's own Chromium was started with exactly this Profile and with remote debugging on 127.0.0.1, each a whole argument. */
export const isBrowserCommandLine=(commandLine:string,profile:string)=>{
 const args=windowsArguments(commandLine);
 return args.includes(`--user-data-dir=${profile}`)&&args.includes('--remote-debugging-address=127.0.0.1');
};
