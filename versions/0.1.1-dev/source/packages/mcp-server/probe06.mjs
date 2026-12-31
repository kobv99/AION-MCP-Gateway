import {McpServer} from '@modelcontextprotocol/server'
import {serveStdio} from '@modelcontextprotocol/server/stdio'
import {ToolRegistry} from './dist/tool-registry.js'
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {createStdioMcpRuntime} from '../../apps/cli/src/runtime/stdio-mcp-runtime.ts'
import {SqliteDatabase,SqliteWorkspaceRepository,SqliteSettingsRepository} from '../../packages/storage/dist/index.js'
import {STDIO_ALLOWED_ROOTS_SETTING_KEY,STDIO_PERMISSION_PROFILE_SETTING_KEY,STDIO_STRICT_ROOTS_SETTING_KEY,UNRESTRICTED_SETTING_KEY,USER_SETTING_KEYS} from '@aion/shared'
import {randomBytes} from 'node:crypto'
const __dirname=import.meta.dirname
async function openApplication(){
 const data=path.resolve(__dirname,'../Runtime')
 check(process.env.AION_DATA_PATH===data&&fs.realpathSync.native(data).toLowerCase()===data.toLowerCase())
 const key=path.join(data,'checkpoint.key')
 if(!fs.existsSync(key))fs.writeFileSync(key,randomBytes(32),{flag:'wx'})
 const workspace={id:'aion',displayName:'AION Workspace',rootPath:root,realRootPath:root,createdAt:new Date().toISOString()}
 const db=new SqliteDatabase(path.join(data,'aion.sqlite'),{backupDirectory:path.join(data,'backups')})
 try{
  const repo=new SqliteWorkspaceRepository(db)
  const existing=await repo.get('aion')
  if(!existing)await repo.insert(workspace)
  else if(existing.realRootPath!==root)throw Error('Workspace path mismatch')
  const settings=new SqliteSettingsRepository(db)
  for(const [k,v] of [
    [STDIO_ALLOWED_ROOTS_SETTING_KEY,root],[STDIO_PERMISSION_PROFILE_SETTING_KEY,'custom'],
    [STDIO_STRICT_ROOTS_SETTING_KEY,'true'],[UNRESTRICTED_SETTING_KEY,'false'],
    [USER_SETTING_KEYS.stdioFullBypassAll,'false'],
    [USER_SETTING_KEYS.customPermissionProfile,JSON.stringify({read:'ALLOW',write:'ALLOW',execute:'DENY',dangerous:'DENY',allowedExecutables:[]})],
    ['extensions',JSON.stringify({mode:'allowlist',enabledServers:[]})]
  ])settings.set(k,v)
 }finally{db.close()}
 const runtime=createStdioMcpRuntime(data,workspace,false,{portableAion:true,permissionProfile:'custom',strictAllowedRoots:[root],fullBypassAll:false,checkpointEncryptionKey:fs.readFileSync(key)})
 await runtime.activityReady
 const policy=runtime.persistedSecurityPolicyProvider()
 const permissions=runtime.profileProvider().defaults
 check(policy.strictRoots&&policy.allowedRoots.length===1&&policy.allowedRoots[0]===root&&!policy.fullBypassAll&&!policy.unrestricted&&permissions.EXECUTE==='DENY'&&permissions.DANGEROUS==='DENY')
 const registry=new ToolRegistry(runtime.services,runtime.actor,{
  codexToolsEnabled:false,profileProvider:runtime.profileProvider,activityTracker:runtime.activityTracker,activeWorkspaceScopeProvider:runtime.activeWorkspaceScopeProvider,
  allowAiDeleteProvider:()=>false,hostMutationApprovalProvider:async()=>false,
  toolAvailabilitySnapshotProvider:()=>runtime.toolAvailabilityService.snapshot()
 })
 check(registry.listAll().length===299)
 return {registry,runtime}
}

const root=path.resolve(__dirname,'../Workspace')
const create=process.argv[2]==='--read-write'
const metadata='recipe_describe tool_aliases tool_search tool_dynamic_filter tool_function_find tool_schema_list recipe_list execution_plan recipe_catalog route_intent context_economy_stats tool_categories tool_describe'.split(' ')
const local='context_ranking symbol_search find_definition type_search find_references discover_tests import_graph workspace_index_status cache_stats list_checkpoints recovery_status health mcp_health resource_snapshot call_history workspace_snapshot repo_map read_many_files read_file_page workspace_full_scan context_expand workspace_context search_all capabilities permission_check permission_profile workspace_list workspace_info workspace_tree workspace_path_preflight read_file read_files search_files search_text project_snapshot'.split(' ')
const enabled=new Set([...metadata,...local,...(create?['write_file','copy_file','edit_file','restore_checkpoint','workspace_index','workspace_index_stop']:[])])
const profile={id:create?'aion-read-write':'aion-read-only',workspaceId:'aion',tools:[...enabled],defaultDecision:'DENY',overwrite:false,delete:false,execute:false,flatTextFilesOnly:true}
function check(b){if(!b)throw Error('DENIED')}
function boundary(){
 check(process.permission?.has('fs.read',root)&&!process.permission.has('child')&&!process.permission.has('fs.read',path.resolve(root,'../Data')))
 check(!fs.lstatSync(root).isSymbolicLink()&&fs.realpathSync.native(root).toLowerCase()===root.toLowerCase())
}
function valid(name){
 return typeof name==='string'&&/^[a-z0-9_-][a-z0-9_.-]{0,90}\.(txt|md|json|csv|log)$/i.test(name)&&!/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name)
}
function file(name){check(valid(name));return path.join(root,name)}
function inspect(name){
 const s=fs.lstatSync(file(name))
 check(s.isFile()&&s.nlink===1&&!s.isSymbolicLink()&&s.size<=65536)
 return s
}
function entries(){
 const files=fs.readdirSync(root).filter(valid)
 check(files.length<=128)
 return files.map(name=>({path:name,size:inspect(name).size}))
}
function read(a){
 const s=inspect(a.path)
 const fd=fs.openSync(file(a.path),'r')
 try{
  const now=fs.fstatSync(fd)
  check(now.ino===s.ino&&now.dev===s.dev&&now.nlink===1&&now.size===s.size)
  let content=new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(fs.readFileSync(fd))
  if(a.startLine||a.endLine)content=content.split('\n').slice((a.startLine??1)-1,a.endLine).join('\n')
  return {path:a.path,content}
 }finally{fs.closeSync(fd)}
}
function write(name,content){
 check(create&&entries().length<128&&typeof content==='string'&&Buffer.byteLength(content)<=65536)
 fs.writeFileSync(file(name),content,{flag:'wx'})
 index=null
 return {path:name,created:true,bytes:Buffer.byteLength(content)}
}
import {randomUUID} from 'node:crypto'
const checkpoints=new Map()
let index=null
const hash=text=>createHash('sha256').update(text).digest('hex')
function update(name,old,next){
 check(create&&old!==next&&Buffer.byteLength(next)<=65536&&read({path:name}).content===old)
 const tmp=path.join(root,'.aion-'+randomUUID()+'.tmp')
 fs.writeFileSync(tmp,next,{flag:'wx'})
 try{
  check(read({path:name}).content===old)
  fs.renameSync(tmp,file(name))
 }catch(e){fs.unlinkSync(tmp);throw e}
 index=null
 const id=randomUUID()
 checkpoints.set(id,{path:name,before:old,after:hash(next)})
 if(checkpoints.size>32)checkpoints.delete(checkpoints.keys().next().value)
 return {path:name,checkpointId:id,bytes:Buffer.byteLength(next)}
}
function notes(){
 return entries().map(f=>({...f,text:read(f).content}))
}
function symbols(n,a){
 const results=[]
 for(const {path,text} of notes()){
  const lines=text.split('\n')
  for(let i=0;i<lines.length;i++){
   const line=lines[i]
   const m=line.match(/^\s*(?:export\s+)?(?:async\s+)?(class|interface|type|enum|function|const|let|var|def|struct)\s+([a-zA-Z_$][\w$]*)/)
   if(n==='find_references'){
    check(a.query)
    if(!line.includes(a.query))continue
   }else{
    if(!m||a.query&&!m[2].includes(a.query))continue
    if(n==='type_search'&&!['class','type','interface','enum','struct'].includes(m[1]))continue
   }
   results.push({path,line:i+1,text:line.slice(0,260)})
   if(results.length>=Math.min(a.limit??80,200))return {results}
  }
 }
 return {results}
}
function advanced(n,a){
 check(!a.writerLease&&!a.goalLease&&!a.engineeringTask)
 switch(n){
 case 'edit_file':{
  check(a.oldText.length>0)
  const old=read(a).content
  const parts=old.split(a.oldText)
  check(parts.length-1===(a.expectedOccurrences??1)&&parts.length>1)
  check((parts.length-1)*a.newText.length<=65536)
  return update(a.path,old,parts.join(a.newText))
 }
 case 'restore_checkpoint':{
  const c=checkpoints.get(a.checkpointId)
  check(c)
  const old=read(c).content
  check(hash(old)===c.after)
  const result=update(c.path,old,c.before)
  checkpoints.delete(a.checkpointId)
  return result
 }
 case 'list_checkpoints':return {scope:'session',items:[...checkpoints].reverse().slice(0,a.limit??32).map(([checkpointId,c])=>({checkpointId,path:c.path}))}
 case 'recovery_status':check(!a.goalId);return {scope:'session',checkpoints:checkpoints.size}
 case 'workspace_index':{
  check(!a.includeIgnored)
  index=notes().map(({path,text})=>({path,digest:hash(text),lines:text.split('\n').length}))
  return {files:index}
 }
 case 'workspace_index_status':case 'cache_stats':return {indexed:index!==null,files:index?.length??0,scope:'session',bytes:Buffer.byteLength(JSON.stringify(index??[]))}
 case 'workspace_index_stop':index=null;return {indexed:false}
 case 'context_ranking':{
  check(a.query)
  const ranked=notes().map(({path,text})=>({path,hits:text.toLowerCase().split(a.query.toLowerCase()).length-1})).filter(x=>x.hits).sort((a,b)=>b.hits-a.hits)
  return {ranked:ranked.slice(0,a.limit??128)}
 }
 case 'symbol_search':case 'find_definition':case 'type_search':case 'find_references':return symbols(n,a)
 case 'discover_tests':return {files:entries().filter(x=>/(^|[._-])(test|tests|spec)[._-]/i.test(x.path)&&(!a.query||x.path.includes(a.query)))}
 case 'import_graph':{
  check(!a.path||a.path==='.')
  const edges=[]
  for(const {path,text} of notes()){
   for(const m of text.matchAll(/^\s*(?:import|export)\s+(?:[^'";\n]*?\s+from\s+)?['"]([^'"\n]+)['"]/gm)){
    edges.push({from:path,to:m[1].slice(0,256)})
    if(edges.length>=500)return {edges,truncated:true}
   }
  }
  return {edges}
 }
 default:throw Error('DENIED')
 }
}

const history=[]
const scan=(a)=>{
 check(!a.includeIgnored&&(!a.path||a.path==='.')&&!a.glob)
 return entries()
}
function queryFiles(a){
 check(typeof a.query==='string'&&a.query.length>0)
 return scan(a).flatMap(f=>{
  const text=read(f).content
  const offset=text.indexOf(a.query)
  if(offset<0&&!f.path.includes(a.query))return []
  return [{...f,offset,excerpt:text.slice(Math.max(0,offset-50),Math.max(0,offset)+150)}]
 }).slice(0,a.maxResults??128)
}
function extra(n,a){
 switch(n){
 case 'health':case 'mcp_health':
  check((!a.operation||a.operation==='check_all')&&!a.tool)
  return {status:'ok',server:'AION Local',workspaceAccessible:fs.statSync(root).isDirectory(),uptime:process.uptime(),tools:enabled.size}
 case 'resource_snapshot':
  check(!a.goalId)
  return {scope:'AION Local process',cpu:process.cpuUsage(),memory:process.memoryUsage(),uptime:process.uptime()}
 case 'call_history':
  check(!a.goalId&&!a.cursor&&!a.since&&!a.until&&!a.transport)
  return {scope:'current STDIO session',calls:history.filter(t=>!a.toolName||t.name===a.toolName).slice(-(a.limit??100))}
 case 'workspace_snapshot':return {workspaceId:'aion',files:entries().map(f=>({...f,mtime:inspect(f.path).mtime.toISOString()}))}
 case 'repo_map':return {root:'.',files:scan(a).map(f=>f.path)}
 case 'read_many_files':
  check(a.files.length<=8)
  return {files:a.files.map(f=>read(typeof f==='string'?{path:f}:f))}
 case 'read_file_page':{
  const lines=read({path:a.path}).content.split('\n')
  const start=a.startLine??1
  const page=lines.slice(start-1,start-1+(a.pageSize??100))
  check(!a.responseTargetBytes)
  return {path:a.path,startLine:start,content:page.join('\n'),nextLine:start+page.length<=lines.length?start+page.length:null}
 }
 case 'workspace_full_scan':{
  const files=scan(a)
  check(!a.pageSize||a.pageSize>=files.length)
  return {files:files.map(f=>({...f,lines:read(f).content.split('\n').length}))}
 }
 case 'context_expand':
  if(a.path&&a.path!=='.')return read({path:a.path})
  return {matches:queryFiles(a)}
 case 'workspace_context':case 'search_all':
  check((!a.mode||a.mode==='optimized')&&(!a.intent||a.intent==='auto')&&!a.responseTargetBytes&&!a.pageSize)
  return {matches:queryFiles(a)}
 default:return advanced(n,a)
 }
}

function dispatch(n,a){
 check(!a.workspaceId||a.workspaceId==='aion')
 const workspace={id:'aion',name:'AION Workspace',rootPath:root}
 switch(n){
 case 'capabilities':case 'permission_profile':return profile
 case 'permission_check':check(typeof a.tool==='string');return {tool:a.tool,decision:enabled.has(a.tool)?'CONDITIONAL':'DENY',profile}
 case 'workspace_list':return {workspaces:[workspace]}
 case 'workspace_info':return {...workspace,files:entries().length}
 case 'workspace_path_preflight':return {allowed:a.path==='.'||valid(a.path),workspaceId:'aion'}
 case 'project_snapshot':return {workspace,files:entries().map(f=>({...f,sha256:createHash('sha256').update(read(f).content).digest('hex')}))}
 case 'workspace_tree':check(!a.path||a.path==='.');return {entries:entries().slice(0,a.maxEntries??128)}
 case 'read_file':return read(a)
 case 'read_files':check(a.files.length<=8);return {files:a.files.map(read)}
 case 'copy_file':check(!a.writerLease&&!a.goalLease&&!a.engineeringTask);return write(a.destinationPath,read({path:a.sourcePath}).content)
 case 'write_file':check(!a.overwriteExisting&&!a.mode&&!a.operationId&&!a.writerLease&&!a.goalLease&&!a.engineeringTask);return write(a.path,a.content)
 case 'search_files':case 'search_text':{
  check(!a.regex&&!a.includeIgnored&&(!a.path||a.path==='.')&&(!a.glob||a.glob==='*'||/^\*\.[a-z]+$/i.test(a.glob)))
  const matches=[]
  for(const f of entries()){
   if(a.glob&&a.glob!=='*'&&!f.path.endsWith(a.glob.slice(1)))continue
   if(n==='search_files')matches.push(f)
   else {const i=read(f).content.indexOf(a.query);if(i>=0)matches.push({...f,offset:i})}
   if(matches.length>=(a.maxResults??128))break
  }
  return {matches}
 }
 default:return extra(n,a)
 }
}
boundary()
async function main(){
const {registry,runtime}=await openApplication()
if(process.argv.includes('--probe')){
 for(const name of ['workspace_list','workspace_info','workspace_tree','read_file','list_goals','workflow_templates','workspace_writer_lease_status','list_recovery_items','list_checkpoints','workspace_index_status','list_context_capsules','list_delivery_receipts','project_profile_get','engineering_get_status','get_scheduled_continuation','workflow_prepare','automation_status','automation_events','task_list','test_history','session_history','verify_incremental','live_logs_status','telemetry_dashboard','task_status','workspace_snapshot','context_pressure','hook_list','plugin_list','mcp_discover','mcp_resources','mcp_health','session_context','get_goal_plan','workflow_templates','workflow_prepare','project_profile_get','regression_report','self_heal_plan','coverage_context','test_failures','response_mode','dry_run','permission_check','context_economy_stats','project_snapshot','permission_profile']){
 const t=registry.listAll().find(x=>x.name===name)
 if(!t||t.permission!=='READ')continue
 console.log('ARGS',name,JSON.stringify(t.inputSchema.safeParse(a0()).data)); function a0(){return Object.fromEntries(Object.entries({workspaceId:'aion',path:name==='read_file'?'note.txt':'.',query:'AION',includeIgnored:false}).filter(([k])=>k in (t.inputSchema.shape??{})))
 } const a=a0();if(!t.inputSchema.safeParse(a).success){console.log(name,'requires',t.inputSchema.safeParse(a).error.issues.map(i=>i.path[0]).join());continue}
 try{const r=await registry.invoke(name,a); console.log(name,r.isError?'ERROR':'ok',r.content[0].text.slice(0,83))}catch(e){console.log(name,e.message.slice(0,75))}
 }
 await runtime.close();return
}
process.stdin.once('end',()=>void runtime.close())
serveStdio(()=>{
 const server=new McpServer({name:'AION Local',version:'0.1.1-dev'},{capabilities:{tools:{}}})
 for(const tool of registry.listAll()){
  if(!enabled.has(tool.name))continue
  server.registerTool(tool.name,{description:'AION scoped portable subset. Flat text files only. No overwrite, deletion or execution. '+tool.description,inputSchema:tool.inputSchema},async a=>{
   try{
    boundary()
    history.push({name:tool.name,time:new Date().toISOString()})
    if(history.length>100)history.shift()
    if(metadata.includes(tool.name))return await registry.invoke(tool.name,a)
    return {content:[{type:'text',text:JSON.stringify(dispatch(tool.name,a))}]}
   }catch{return {isError:true,content:[{type:'text',text:'AION denied or unsupported input'}]}}
  })
 }
 return server
},{legacy:'reject'})



}
main().catch(e=>{console.error(e);process.exitCode=1;process.exit(1)})





