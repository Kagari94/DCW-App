import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pythonDirectoryEnvironment } from './pythonPrivateDirectories.mjs';
const execute = promisify(execFile);

// Bounded local discovery only: never start Windows Store aliases or download
// Python just to verify a folder. Unavailable coverage is explicitly untested.
export async function findProbePython(env = process.env) {
    const candidates = (env.PATH || '').split(path.delimiter).filter(Boolean).flatMap(p => ['python.exe','python3.exe'].map(n => path.join(p.replace(/^"|"$/g,''),n)));
    for (const parent of [env.APPDATA && path.join(env.APPDATA,'uv/python'), env.LOCALAPPDATA && path.join(env.LOCALAPPDATA,'Programs/Python')].filter(Boolean)) {
        try { for (const entry of fs.readdirSync(parent,{withFileTypes:true}).slice(0,32)) if(entry.isDirectory())candidates.push(path.join(parent,entry.name,'python.exe')); } catch {}
    }
    for (const candidate of [...new Set(candidates)]) {
        if (/[/\\]WindowsApps[/\\]/i.test(candidate)) continue;
        try {
            if (!fs.statSync(candidate).isFile()) continue;
            const {stdout} = await execute(candidate,['-I','-S','-c','import sys,json;print(json.dumps({"executable":sys.executable,"version":sys.version.split()[0]}))'],{windowsHide:true,timeout:5000,maxBuffer:4096});
            const info=JSON.parse(stdout);if(path.isAbsolute(info.executable))return info;
        } catch {}
    }
    return null;
}

export async function probePythonDirectories(sandbox, folder, context, python) {
    const directory=fs.mkdtempSync(path.join(folder,'.dca-directory-probe-'));
    const environment={...pythonDirectoryEnvironment(context),TMP:context.temp,TEMP:context.temp}, previous={};
    try {
        // The SDK inherits the Win32 environment at CreateProcess time. Restore
        // this independent worker immediately after synchronous process creation.
        let child;
        try {
            for(const [name,value] of Object.entries(environment)){previous[name]=process.env[name];process.env[name]=value;}
            child=sandbox.spawn({command:python.executable,args:[fileURLToPath(new URL('./python/folder_probe.py',import.meta.url)),directory],cwd:folder});
        } finally {for(const [name,value] of Object.entries(previous)){if(value===undefined)delete process.env[name];else process.env[name]=value;}}
        const result=await child.wait();
        if(result.exitCode!==0)throw Error('Python private-directory/nested-process verification failed: '+String(result.stderr).slice(-2500));
        const data=JSON.parse(String(result.stdout));
        if(!data.nestedChild||!data.privateCleanup||!data.defaultTempCleanup)throw Error('Incomplete Python private-directory proof.');
        const privateDirectory=path.join(directory,'private');
        if(fs.lstatSync(privateDirectory).isSymbolicLink()||fs.readFileSync(path.join(privateDirectory,'host.txt'),'utf8')!=='normal-host-proof')throw Error('Normal-user private-directory readback failed.');
        fs.unlinkSync(path.join(privateDirectory,'host.txt'));fs.rmdirSync(privateDirectory);fs.rmdirSync(directory);
        return {...data,normalHostManageable:true,executable:python.executable,version:python.version};
    } finally {
        if(fs.existsSync(directory)){
            // Only this random, host-created tiny probe tree is eligible. Node
            // removes junction entries themselves; it does not follow targets.
            if(path.dirname(directory)!==folder||!path.basename(directory).startsWith('.dca-directory-probe-'))throw Error('Probe cleanup containment failed.');
            fs.rmSync(directory,{recursive:true});
        }
    }
}
