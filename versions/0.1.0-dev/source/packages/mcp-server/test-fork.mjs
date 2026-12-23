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
 const transport=new StdioClientTransport({command:path.join(dir,'AION-MCP.exe'),args:create?['--read-write']:[],cwd:dir,stderr:'pipe'})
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
  assert(validate(v)&&v?.status!=='needs_setup'&&v?.available!==false,name)
  res.passed.push(name);return v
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
 const fixture=path.join(workspace,'model.test.txt')
 fs.writeFileSync(fixture,"import X from 'demo'\nclass AionModel {}\nnew AionModel()")
 for(const name of ['symbol_search','find_definition','find_references','type_search'])await ok(name,{query:'AionModel'},v=>v.results.length>0)
 await ok('context_ranking',{query:'AionModel'},v=>v.ranked[0].hits===2)
 await ok('discover_tests',{workspaceId:'aion'},v=>v.files[0].path==='model.test.txt')
 await ok('import_graph',{workspaceId:'aion'},v=>v.edges[0].to==='demo')
 fs.unlinkSync(fixture)
 const ws={workspaceId:'aion'}
 if(create){
 const change=await ok('edit_file',{path:'note.txt',oldText:'sample',newText:'updated'},v=>!!v.checkpointId)
 const changed=path.join(workspace,'note.txt')
 assert.equal(fs.readFileSync(changed,'utf8'),'AION updated')
 fs.writeFileSync(changed,'outside change')
 await deny('restore_checkpoint',{...ws,checkpointId:change.checkpointId})
 assert.equal(fs.readFileSync(changed,'utf8'),'outside change')
 fs.writeFileSync(changed,'AION updated')
 await ok('restore_checkpoint',{...ws,checkpointId:change.checkpointId},v=>v.path==='note.txt')
 await ok('workspace_index',{...ws,includeIgnored:false},v=>v.files.length===2)
 }
 await ok('workspace_index_status',ws,v=>v.indexed===create)
 await ok('cache_stats',ws,v=>v.files===(create?2:0))
 await ok('list_checkpoints',ws,v=>v.items.length===(create?1:0))
 await ok('recovery_status',ws,v=>v.checkpoints===(create?1:0))
 if(create)await ok('workspace_index_stop',ws,v=>!v.indexed)
 for(const name of names){
 if(res.passed.includes(name))continue
 if(['write_file','copy_file'].includes(name))continue
 const args={...Object.fromEntries('list_goals workflow_templates workspace_writer_lease_status list_recovery_items project_profile_get task_list test_history regression_report self_heal_plan test_failures'.split(' ').map(k=>[k,{workspaceId:'aion'}])),dry_run:{query:'AION'},
 workspace_full_scan:{includeIgnored:false},recipe_describe:{name:'bugfix'},workspace_context:{query:'sample'},search_all:{query:'sample'},read_many_files:{files:[{path:'note.txt'}]},read_file_page:{path:'note.txt'},context_expand:{path:'note.txt'},
 ...Object.fromEntries(['workspace_snapshot','resource_snapshot','call_history'].map(k=>[k,{workspaceId:'aion'}])),
 read_file:{path:'note.txt'},read_files:{files:[{path:'copy.md'}]},workspace_info:{workspaceId:'aion'},workspace_path_preflight:{path:'note.txt'},project_snapshot:{workspaceId:'aion'},permission_check:{tool:'process_start'},search_text:{query:'sample'},search_files:{glob:'*.txt'},tool_describe:{name:'read_file'}
 }[name]??(['tool_search','tool_dynamic_filter','tool_function_find','route_intent','execution_plan'].includes(name)?{query:'read a file'}:{})
 const validate={health:v=>v.status==='ok',mcp_health:v=>v.tools===names.length,call_history:v=>v.calls.length>0,resource_snapshot:v=>v.memory.rss>0,workspace_snapshot:v=>v.files.length===2,repo_map:v=>v.files.includes('note.txt'),read_many_files:v=>v.files[0].content===note.content,read_file_page:v=>v.content===note.content,workspace_full_scan:v=>v.files.length===2,context_expand:v=>v.content===note.content,workspace_context:v=>v.matches.length===2,search_all:v=>v.matches.length===2,read_file:v=>v.content===note.content,read_files:v=>v.files[0].content===note.content,workspace_info:v=>v.files===2,workspace_tree:v=>v.entries.length===2,project_snapshot:v=>v.files.length===2,search_text:v=>v.matches.length===2,search_files:v=>v.matches.length===1,permission_check:v=>v.decision==='DENY',capabilities:v=>v.tools.length===names.length,permission_profile:v=>v.id===(create?'aion-read-write':'aion-read-only')}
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
 assert.equal(res.passed.length,create?72:66)
 console.log(res.passed.length,res.denied.length)
 }finally{await c.close()}
}
report.inventory=catalog.map(({name,declaredPermission,category})=>({name,declaredPermission,category,access:report.read.passed.includes(name)?'scoped':report.create.passed.includes(name)?'read-write':'not exposed'}))
assert.equal(report.inventory.length,299)
fs.writeFileSync(path.join(dir,'mcp-results.json'),JSON.stringify(report,null,2))


