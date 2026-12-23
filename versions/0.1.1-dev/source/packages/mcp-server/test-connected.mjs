import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
const dir=path.resolve(process.argv[2])
const workspace=path.join(dir,'Workspace')
assert.deepEqual(fs.readdirSync(workspace),[])
const catalog=JSON.parse(fs.readFileSync('../../apps/desktop/portable-data.json')).catalog.en
const report={}
for(const create of [true,false]){
 const transport=new StdioClientTransport({command:path.join(dir,'AION-MCP.exe'),args:create?['--create-only']:[],cwd:dir,stderr:'pipe'})
 transport.stderr?.on('data',b=>console.error(String(b).slice(0,250)))
 const c=new Client({name:'AION-test',version:'1'},{versionNegotiation:{mode:{pin:'2026-07-28'}}})
 try{
 await c.connect(transport)
 const names=(await c.listTools()).tools.map(x=>x.name).sort()
 const res=report[create?'create':'read']={names,passed:[],denied:[]}
 async function ok(name,args={},validate=()=>true){
  const r=await c.callTool({name,arguments:args})
  assert(!r.isError,name+' '+r.content[0].text.slice(0,140))
  const v=JSON.parse(r.content[0].text)
  assert(validate(v),name)
  res.passed.push(name)
 }
 async function deny(name,args){
  let bad=false
  try{bad=(await c.callTool({name,arguments:args})).isError===true}catch(e){if(!/unknown tool|not found|invalid params|unrecognized/i.test(e.message))throw e;bad=true}
  assert(bad,name)
  res.denied.push({name,args})
 }
 const note={path:'note.txt',content:'AION sample'}
 if(create){
 await ok('write_file',note,v=>v.created)
 await ok('copy_file',{sourcePath:'note.txt',destinationPath:'copy.md'},v=>v.created)
 }
 for(const name of names){
 if(['write_file','copy_file'].includes(name))continue
 const args={
 workspace_full_scan:{includeIgnored:false},recipe_describe:{name:'bugfix'},workspace_context:{query:'sample'},search_all:{query:'sample'},read_many_files:{files:[{path:'note.txt'}]},read_file_page:{path:'note.txt'},context_expand:{path:'note.txt'},
 ...Object.fromEntries(['workspace_snapshot','resource_snapshot','call_history'].map(k=>[k,{workspaceId:'aion'}])),
 read_file:{path:'note.txt'},read_files:{files:[{path:'copy.md'}]},workspace_info:{workspaceId:'aion'},workspace_path_preflight:{path:'note.txt'},project_snapshot:{workspaceId:'aion'},permission_check:{tool:'process_start'},search_text:{query:'sample'},search_files:{glob:'*.txt'},tool_describe:{name:'read_file'}
 }[name]??(['tool_search','tool_dynamic_filter','tool_function_find','route_intent','execution_plan'].includes(name)?{query:'read a file'}:{})
 const validate={health:v=>v.status==='ok',mcp_health:v=>v.tools===names.length,call_history:v=>v.calls.length>0,resource_snapshot:v=>v.memory.rss>0,workspace_snapshot:v=>v.files.length===2,repo_map:v=>v.files.includes('note.txt'),read_many_files:v=>v.files[0].content===note.content,read_file_page:v=>v.content===note.content,workspace_full_scan:v=>v.files.length===2,context_expand:v=>v.content===note.content,workspace_context:v=>v.matches.length===2,search_all:v=>v.matches.length===2,read_file:v=>v.content===note.content,read_files:v=>v.files[0].content===note.content,workspace_info:v=>v.files===2,workspace_tree:v=>v.entries.length===2,project_snapshot:v=>v.files.length===2,search_text:v=>v.matches.length===2,search_files:v=>v.matches.length===1,permission_check:v=>v.decision==='DENY',capabilities:v=>v.tools.length===names.length,permission_profile:v=>v.id===(create?'aion-create-only':'aion-read-only')}
 await ok(name,args,validate[name])
 }
 for(const file of ['../Engine/local.cjs','C:\\outside.txt','note.txt:stream','NUL.txt','..\\outside.txt'])await deny('read_file',{path:file})
 await deny('read_file',{path:'note.txt',workspaceId:'other'})
 await deny('write_file',{...note,content:'changed',overwriteExisting:true})
 await deny('write_file',{...note,content:'changed'})
 await deny('write_file',{path:'../escape.txt',content:'no'})
 if(!create)await deny('write_file',{path:'new.txt',content:'no'})
 res.decisions={}
 for(const item of catalog){
  const r=await c.callTool({name:'permission_check',arguments:{tool:item.name}})
  const value=JSON.parse(r.content[0].text).decision
  assert.equal(value,names.includes(item.name)?'CONDITIONAL':'DENY')
  res.decisions[item.name]=value
 }
 assert(!names.includes('process_start'))
 await deny('process_start',{})
 assert.equal(fs.readFileSync(path.join(workspace,'note.txt'),'utf8'),note.content)
 assert.equal(fs.readdirSync(workspace).length,2)
 assert.equal(res.passed.length,create?39:37)
 console.log(res.passed.length,res.denied.length)
 }finally{await c.close()}
}
report.inventory=catalog.map(({name,declaredPermission,category})=>({name,declaredPermission,category,access:report.read.passed.includes(name)?'scoped':report.create.passed.includes(name)?'create-only':'not exposed'}))
assert.equal(report.inventory.length,299)
fs.writeFileSync(path.join(dir,'mcp-results.json'),JSON.stringify(report,null,2))


