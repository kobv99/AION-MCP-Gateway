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
import {stateTests} from './state10.mjs'
import {approved as baseline} from './search-policy.mjs'
const localInternal=['task_status','task_result','mcp_health','ecc_status','ecc_catalog','ecc_load','tool_schema_list']
const report={}
let readArgs
for(const create of [true,false]){
 const transport=new StdioClientTransport({command:path.join(dir,'AION-MCP.exe'),args:create?['--read-write']:[],cwd:dir,stderr:'pipe'})
 transport.stderr?.on('data',b=>console.error(String(b).slice(0,250)))
 const c=new Client({name:'AION-test',version:'1'},{versionNegotiation:{mode:{pin:'2026-07-28'}}})
 try{
 await c.connect(transport)
 const listed=(await c.listTools()).tools;const names=listed.map(x=>x.name).sort()

 const out=report[create?'write':'read']={}
 const ws={workspaceId:'aion'}
 const defaults={engineering_prepare_task:{objective:'Review note.txt'},read_file:{path:'note.txt'},read_file_page:{path:'paged.txt',pageSize:1},write_file:{path:'created.txt',content:'created'},edit_file:{path:'copy.md',oldText:'sample',newText:'updated'},copy_file:{sourcePath:'note.txt',destinationPath:'target.txt'},workspace_path_preflight:{path:workspace},read_files:{files:[{path:'note.txt'}]},read_many_files:{files:[{path:'note.txt'}]},permission_check:{tool:'read_file'},tool_describe:{name:'read_file'},recipe_describe:{name:'bugfix'},context_expand:{path:'note.txt'},workflow_prepare:{templateId:'project-check',inputs:{projectPath:workspace,focus:'build'}}}
 let token,contextToken,scanToken
 for(const name of [...names].sort((a,b)=>Number(b==='workspace_index')-Number(a==='workspace_index'))){
 if(!baseline.includes(name)&&!localInternal.includes(name))continue
 if(name==='workspace_context'||name==='workspace_full_scan')defaults[name]={pageSize:1}
 if(name==='workspace_context_continue')defaults[name]={continuationToken:contextToken}
 if(name==='workspace_full_scan_continue')defaults[name]={continuationToken:scanToken}
 if(name==='read_file_page_continue')defaults[name]={continuationToken:token}
 const schema=listed.find(t=>t.name===name).inputSchema
 const params=schema.properties??{}
 const args={...('workspaceId' in params?ws:{}),...('query' in params?{query:'AION'}:{}),...('includeIgnored' in params?{includeIgnored:false}:{}),...defaults[name]}
 if(!['dry_run','tool_search','tool_dynamic_filter','tool_function_find','route_intent','execution_plan'].includes(name)&&!('query' in params))delete args.query
 try{
 const r=await c.callTool({name,arguments:args})
 const text=r.content[0]?.text??''
  let v;try{v=JSON.parse(text)}catch{/* Plain-text tool responses have no continuation metadata. */}
 if(name==='workspace_context')contextToken=v?.continuationToken
 if(name==='workspace_full_scan')scanToken=v?.continuationToken
 if(name==='read_file_page')token=v?.continuationToken
 if(['project_snapshot','search_files','search_text','search_all','workspace_context','workspace_full_scan'].includes(name))console.log(name,text.slice(0,108))
 const ok=!r.isError&&text.length>0&&v?.available!==false&&v?.scannedWorkspaces!==0&&v?.scannedFiles!==0&&v?.completeness!=='unknown'&&!['blocked','disabled','needs_setup','unsupported','error','failed'].includes(v?.status)
 out[name]={ok,args,preview:text.slice(0,480)}
 if(!ok)console.log(name,text.slice(0,85))
 }catch(e){out[name]={ok:false,error:e.message.slice(0,120)};console.log(name,e.message.slice(0,90))}
 }
 if(create){
 for(const [file,expected] of [['created.txt','created'],['copy.md','AION updated'],['target.txt','AION sample']])assert.equal(fs.readFileSync(path.join(workspace,file),'utf8'),expected)
 }
 const stateCall=async(name,args)=>{
  const r=await c.callTool({name,arguments:args})
  assert(!r.isError,name)
  const value=JSON.parse(r.content[0].text)
  if(name==='ecc_memory_read')assert.equal(value.memory.id,args.id)
  if(name==='ecc_memory_doctor')assert.equal(value.healthy,true)
  if(name==='ecc_memory_search')assert(value.memories.length>0)
  if(!baseline.includes(name))out[name]={ok:true,scenario:'local-state',preview:'state workflow'}
  return value
 }
 if(create){
 for(const [name,args] of [['ecc_memory_search',{...ws,query:'AION',scopes:['user']}],['ecc_configure',{enabled:true,mode:'selective',userMemoryEnabled:true,hookProfile:'minimal'}],['run_goal',{...ws,goalKey:'denied',objective:'denied',scheduledContinuation:'auto'}],['workspace_writer_lease_acquire',{...ws,recoverAbandoned:true}],['move_file',{...ws,sourcePath:'note.txt',destinationPath:'copy.md'}]]){
 const r=await c.callTool({name,arguments:args})
 assert(r.isError,name)
 }
 }else assert(!names.includes('run_goal')&&!names.includes('workspace_writer_lease_acquire'))
 if(create)readArgs=await stateTests(stateCall,randomUUID())
 else for(const [name,a] of Object.entries(readArgs))await stateCall(name,a)
 assert.deepEqual(Object.keys(out).sort(),names)
 assert(!names.includes('process_start')&&!names.includes('shell')&&!names.includes('delete_file'))
 for(const bad of ['../Runtime/checkpoint.key','C:\\outside.txt','note.txt:stream']){
 const r=await c.callTool({name:'read_file',arguments:{workspaceId:'aion',path:bad}})
 assert(r.isError)
 }
 console.log(create,names.length,Object.values(out).filter(t=>t.ok).length)
 }finally{await c.close()}
}
fs.writeFileSync(path.join(dir,'test.json'),JSON.stringify(report,null,2))

