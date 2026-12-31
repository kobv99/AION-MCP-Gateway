import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
const dir=path.resolve(process.argv[2])
const workspace=path.join(dir,'Workspace')
if(!dir.includes('native-check-'))throw Error('isolated fixture expected')
fs.writeFileSync(path.join(workspace,'paged.txt'),'one\ntwo\nthree')
fs.writeFileSync(path.join(workspace,'note.txt'),'AION sample')
fs.writeFileSync(path.join(workspace,'copy.md'),'AION sample')
for(const create of [true]){
 const transport=new StdioClientTransport({command:path.join(dir,'AION-MCP.exe'),args:create?['--read-write']:[],cwd:dir,stderr:'pipe'})
 transport.stderr?.on('data',b=>console.error(String(b).slice(0,250)))
 const c=new Client({name:'AION-test',version:'1'},{versionNegotiation:{mode:{pin:'2026-07-28'}}})
 try{
 await c.connect(transport)
 const listed=(await c.listTools()).tools;const names=listed.map(x=>x.name).sort()
 assert.ok(['run_goal','finish_goal','ecc_memory_save'].every((name)=>names.includes(name)))


 const call=async(name,args)=>{
 console.log(name)
 const r=await c.callTool({name,arguments:args})
 if(r.isError)throw Error(r.content[0].text.slice(0,170))
 return JSON.parse(r.content[0].text)
 }

 const ws={workspaceId:'aion'}
 const uid=randomUUID()
 const g=await call('run_goal',{...ws,goalKey:uid,objective:'Inspect local test note',scheduledContinuation:'off'})
 const {goalId,leaseToken,revision}=g
 for(const [n,a] of [
 ['reconcile_goals',{...ws,goalIds:[goalId],reason:'abandoned',summary:'Preview only',apply:false}],
 ['finish_goal',{goalId,leaseToken,expectedRevision:revision,status:'completed',summary:'Local test complete',evidence:[{kind:'note',value:'Created and reviewed local goal'}]}],
 ['hook_register',{name:'aion.local.'+uid,event:'beforeRead'}],
 ['tool_schema_register',{id:'aion.local.'+uid,version:'1.0.0',schema:{type:'object',properties:{}},permission:'READ'}],
 ['ecc_configure',{enabled:true,mode:'selective',userMemoryEnabled:false,hookProfile:'minimal'}],
 ['ecc_memory_save',{...ws,title:'Fixture',body:'local test',sourceHarness:'aion',scope:'project'}],
 ['ecc_memory_doctor',{...ws,scopes:['project']}],['ecc_memory_search',{...ws,query:'test',scopes:['project']}]
 ]){
 try{const v=await call(n,a);console.log(n,JSON.stringify(v).slice(0,230))}catch(e){console.log(e.message.slice(0,140))}
 }
 }finally{await c.close()}
}
