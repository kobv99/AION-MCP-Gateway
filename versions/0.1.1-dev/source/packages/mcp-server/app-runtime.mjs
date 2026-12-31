import {createStdioMcpRuntime} from '../../apps/cli/src/runtime/stdio-mcp-runtime.ts'
import {SqliteDatabase,SqliteWorkspaceRepository,SqliteSettingsRepository} from '../../packages/storage/dist/index.js'
import {STDIO_ALLOWED_ROOTS_SETTING_KEY,STDIO_PERMISSION_PROFILE_SETTING_KEY,STDIO_STRICT_ROOTS_SETTING_KEY,UNRESTRICTED_SETTING_KEY,USER_SETTING_KEYS} from '@aion/shared'
import {randomBytes} from 'node:crypto'
import {ToolRegistry} from './dist/tool-registry.js'
import fs from 'node:fs'
import path from 'node:path'
const __dirname=import.meta.dirname
const root=path.resolve(__dirname,'../Workspace')
function check(value){if(!value)throw Error('DENIED')}
export async function openApplication(){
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
    [STDIO_ALLOWED_ROOTS_SETTING_KEY,JSON.stringify([root])],[STDIO_PERMISSION_PROFILE_SETTING_KEY,'custom'],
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
