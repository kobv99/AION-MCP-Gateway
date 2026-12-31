import {McpServer} from '@modelcontextprotocol/server'
import {serveStdio} from '@modelcontextprotocol/server/stdio'
import {ToolRegistry} from './dist/tool-registry.js'
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
const __dirname=import.meta.dirname
const registry=new ToolRegistry({}, {clientId:'aion-local',clientName:'AION'}, {codexToolsEnabled:false,hostMutationApprovalProvider:async()=>false})
const root=path.resolve(__dirname,'../Workspace')
const create=process.argv[2]==='--create-only'
const metadata='recipe_describe tool_aliases tool_search tool_dynamic_filter tool_function_find tool_schema_list recipe_list execution_plan recipe_catalog route_intent context_economy_stats tool_categories tool_describe'.split(' ')
const local='health mcp_health resource_snapshot call_history workspace_snapshot repo_map read_many_files read_file_page workspace_full_scan context_expand workspace_context search_all capabilities permission_check permission_profile workspace_list workspace_info workspace_tree workspace_path_preflight read_file read_files search_files search_text project_snapshot'.split(' ')
const enabled=new Set([...metadata,...local,...(create?['write_file','copy_file']:[])])
const profile={id:create?'aion-create-only':'aion-read-only',workspaceId:'aion',tools:[...enabled],defaultDecision:'DENY',overwrite:false,delete:false,execute:false,flatTextFilesOnly:true}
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
 return {path:name,created:true,bytes:Buffer.byteLength(content)}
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
 default:throw Error('DENIED')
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


