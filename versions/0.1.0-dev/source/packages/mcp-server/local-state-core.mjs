import {RipgrepAdapter} from '../search/dist/index.js'
import {randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
const rgSearch=new RipgrepAdapter({
 async resolve(name){check(name==='rg');return {ok:true,value:'rg'}}
},{
 async run(command,args,cwd,opts){
  check(command==='rg'&&path.resolve(cwd).toLowerCase()===root.toLowerCase())
  const dir=process.env.AION_RG_QUEUE
  check(path.dirname(dir)===process.env.AION_DATA_PATH&&!fs.lstatSync(dir).isSymbolicLink())
  const req=path.join(dir,randomUUID()+'.req')
  const encoded=args.map(t=>Buffer.from(t).toString('base64')).join('\n')
  fs.writeFileSync(req+'.in',encoded,{flag:'wx'})
  fs.renameSync(req+'.in',req)
  const until=Date.now()+10000
  while(Date.now()<until&&!opts?.signal?.aborted){
   if(fs.existsSync(req+'.out')){
    const result=fs.readFileSync(req+'.out','utf8')
    fs.unlinkSync(req+'.out')
    const i=result.indexOf('\n'),exitCode=Number(result.slice(0,i))
    return {exitCode,stdout:result.slice(i+1),stderr:exitCode>1?'rg failed or request outside scope':''}
   }
   await sleep(25)
  }
  return {exitCode:2,stdout:'',stderr:'rg timeout',timedOut:true}
 }
})
import {ToolRegistry} from './dist/tool-registry.js'
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {createStdioMcpRuntime} from '../../apps/cli/src/runtime/stdio-mcp-runtime.ts'
import {SqliteDatabase,SqliteWorkspaceRepository,SqliteSettingsRepository} from '../../packages/storage/dist/index.js'
import {STDIO_ALLOWED_ROOTS_SETTING_KEY,STDIO_PERMISSION_PROFILE_SETTING_KEY,STDIO_STRICT_ROOTS_SETTING_KEY,UNRESTRICTED_SETTING_KEY,USER_SETTING_KEYS} from '@aion/shared'
import {randomBytes} from 'node:crypto'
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
 const runtime=createStdioMcpRuntime(data,workspace,false,{portableAion:true,portableSearch:rgSearch,permissionProfile:create?'custom':'safe',strictAllowedRoots:[root],fullBypassAll:false,checkpointEncryptionKey:fs.readFileSync(key)})
 await runtime.activityReady
 const policy=runtime.persistedSecurityPolicyProvider()
 const permissions=runtime.profileProvider().defaults
 check(policy.strictRoots&&policy.allowedRoots.length===1&&policy.allowedRoots[0]===root&&!policy.fullBypassAll&&!policy.unrestricted&&permissions.EXECUTE!=='ALLOW'&&permissions.DANGEROUS==='DENY')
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
import {startMcpStdio} from './dist/stdio.js'
import {approved} from './local-state-policy.mjs'
function accepts(name,a){
 try{
  boundary()
  check(!a.workspaceId||a.workspaceId==='aion')
  check(!a.includeIgnored&&!a.overwriteExisting&&(!a.writerLease||['workspace_writer_lease_renew','workspace_writer_lease_release'].includes(name))&&!a.goalLease&&!a.engineeringTask)
  check(!a.command&&!a.executable&&!a.server&&!a.url)
  if(['task_status','task_result','delegate_status'].includes(name))check(a.workspaceId==='aion')
  if(name==='ecc_catalog')check(!a.kind||['agent','memory','tool'].includes(a.kind))
  if(name==='ecc_load')check(a.id?.startsWith('ecc:agent:')||a.artifactId?.startsWith('ecc:agent:'))
  if(name==='ecc_configure')check(a.userMemoryEnabled===false&&a.mode==='selective'&&a.enabled===true&&!a.selectedRules?.length&&a.hookProfile==='minimal')
  if(name==='ecc_memory_save')check(a.scope==='project'&&a.workspaceId==='aion'&&a.sourceHarness==='aion')
  if(['ecc_memory_doctor','ecc_memory_search','ecc_memory_read'].includes(name))check(a.workspaceId==='aion'&&a.scopes?.length===1&&a.scopes[0]==='project')
  if(name==='reconcile_goals')check(a.apply===false)
  if(name==='tool_schema_register')check(a.id?.startsWith('aion.local.')&&a.permission==='READ'&&!a.streamable&&!a.parallelSafe)
  if(name==='hook_register')check(a.name?.startsWith('aion.local.')&&a.event==='beforeRead')
  if(name==='checkpoint_goal'||name==='checkpoint_goal_engineering')check(!a.activeTaskIds?.length&&!a.trackedTasks?.length)
  if(name==='run_goal')check(a.scheduledContinuation==='off')
  if(name==='workspace_writer_lease_acquire')check(!a.recoverAbandoned)
  if(name==='cache_invalidate')check(!a.path)
  if(name==='workspace_path_preflight')check(a.path===root)
  else if(a.path!==undefined&&a.path!=='.')file(a.path)
  if(name==='workflow_prepare')check(a.templateId==='project-check'&&a.inputs.projectPath===root&&Object.keys(a.inputs).length===2&&a.inputs.focus==='build')
  if(a.sourcePath!==undefined)inspect(a.sourcePath)
  if(a.destinationPath!==undefined)check(!fs.existsSync(file(a.destinationPath)))
  if(a.files!==undefined){
   check(Array.isArray(a.files)&&a.files.length<=8)
   for(const item of a.files)inspect(typeof item==='string'?item:item.path)
  }
  if(a.content!==undefined)check(Buffer.byteLength(a.content)<=65536)
  if(['read_file','edit_file','read_file_page'].includes(name))inspect(a.path)
  return true
 }catch{return false}
}
async function run(){
 boundary()
 const {registry,runtime}=await openApplication()
 const allowed=new Set(registry.list().filter(t=>approved.includes(t.name)&&(t.permission==='READ'||(create&&t.permission==='WRITE'))).map(t=>t.name))
 const prior=JSON.stringify(runtime.persistedSecurityPolicyProvider())
 process.stdin.once('end',()=>void runtime.close())
 startMcpStdio({
  services:runtime.services,actor:runtime.actor,activityTracker:runtime.activityTracker,
  codexToolsEnabled:false,ponytailModeProvider:()=>runtime.ponytailMode,
  profileProvider:runtime.profileProvider,authorizationModeProvider:()=> 'standard',
  invocationGuardProvider:()=>JSON.stringify(runtime.persistedSecurityPolicyProvider())===prior?undefined:'Policy changed. Reconnect.',
  allowAiDeleteProvider:()=>false,hostMutationApprovalProvider:async()=>false,
  destructivePolicyProvider:runtime.destructivePolicyProvider,activeWorkspaceScopeProvider:runtime.activeWorkspaceScopeProvider,
  toolAvailabilitySnapshotProvider:()=>runtime.toolAvailabilityService.snapshot(),
  portableBoundary:{tools:allowed,accepts,localStateWrites:create}
 })
}
run().catch(e=>{console.error(e.message);process.exit(1)})
