import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import path from 'node:path';import fs from 'node:fs';
const dir=path.resolve(process.argv[2]),report={};
for(const create of [true,false]){
 const c=new Client({name:'AION test',version:'1'},{versionNegotiation:{mode:{pin:'2026-07-28'}}});
 const t=new StdioClientTransport({command:path.join(dir,'AION-MCP.exe'),args:create?['--read-write']:[],cwd:dir,stderr:'pipe'});t.stderr?.resume();
 await c.connect(t);const names=(await c.listTools()).tools.map(x=>x.name);const out={};
 for(const [n,a] of Object.entries({codex_status:{},codex_task_list:{workspaceId:'aion'},task_status:{workspaceId:'aion',taskId:'none'},task_result:{workspaceId:'aion',taskId:'none',goalId:'none'},delegate_status:{workspaceId:'aion',delegateId:'none'},mcp_health:{},ecc_status:{},ecc_catalog:{kind:'agent'},ecc_load:{id:'ecc:agent:missing'},tool_schema_list:{}})){
 if(!names.includes(n))continue;const r=await c.callTool({name:n,arguments:a});out[n]={ok:!r.isError,text:r.content[0].text.slice(0,180)}
 }
 report[create?'write':'read']=out;console.log(create,Object.keys(out).length);await c.close()
}
fs.writeFileSync(path.join(dir,'internal.json'),JSON.stringify(report))

