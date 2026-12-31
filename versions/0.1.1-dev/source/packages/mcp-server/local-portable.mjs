import {McpServer} from '@modelcontextprotocol/server'
import {serveStdio} from '@modelcontextprotocol/server/stdio'
import {ToolRegistry} from './dist/tool-registry.js'
import fs from 'node:fs'
import path from 'node:path'
const __dirname=import.meta.dirname
import {createHash} from 'node:crypto'
const registry=new ToolRegistry({}, {clientId:'aion-local',clientName:'AION'}, {codexToolsEnabled:false,hostMutationApprovalProvider:async()=>false})
const root=path.resolve(__dirname,'../Workspace')
const create=process.argv[2]==='--create-only'
const metadata='tool_aliases tool_search tool_dynamic_filter tool_function_find tool_schema_list recipe_list execution_plan recipe_catalog route_intent context_economy_stats tool_categories tool_describe'.split(' ')
const local='capabilities permission_check permission_profile workspace_list workspace_info workspace_tree workspace_path_preflight read_file read_files search_files search_text project_snapshot'.split(' ')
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
 default:throw Error('DENIED')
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
    if(metadata.includes(tool.name))return await registry.invoke(tool.name,a)
    return {content:[{type:'text',text:JSON.stringify(dispatch(tool.name,a))}]}
   }catch{return {isError:true,content:[{type:'text',text:'AION denied or unsupported input'}]}}
  })
 }
 return server
},{legacy:'reject'})
