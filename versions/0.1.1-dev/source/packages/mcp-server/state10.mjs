import {randomUUID} from 'node:crypto'
export async function stateTests(call,uid){
 const ws={workspaceId:'aion'}
 const check=(value,label)=>{if(!value)throw Error(label)}
 const path=uid+'.txt',destinationPath=uid+'.md',operationId=randomUUID()
 await call('write_file',{...ws,path,operationId,content:'original'})
 check((await call('write_file_status',{...ws,operationId})).state==='succeeded','receipt')
 const edit=await call('edit_file',{...ws,path,oldText:'original',newText:'edited'})
 await call('restore_checkpoint',{...ws,checkpointId:edit.checkpointId})
 check((await call('read_file',{...ws,path})).content==='original','restore')
 await call('apply_patch',{...ws,files:[{path,content:'updated'}]})
 await call('move_file',{...ws,sourcePath:path,destinationPath})
 check((await call('read_file',{...ws,path:destinationPath})).content==='updated','move')
 const watch=await call('workspace_index_watch',ws)
 check(watch.watcher&&!watch.watcherError,'watch')
 check((await call('workspace_index_stop',ws)).stopped,'stop')
 const writerLease=await call('workspace_writer_lease_acquire',{...ws,ttlSeconds:60})
 await call('workspace_writer_lease_renew',{...ws,writerLease,ttlSeconds:90})
 await call('workspace_writer_lease_release',{...ws,writerLease})
 check((await call('workspace_writer_lease_status',ws)).state==='unleased','release')
 for(const n of ['cache_clear','cache_invalidate'])check((await call(n,{})).cleared,n)
 const cp=await call('session_checkpoint',{summary:'AION fixture'})
 check(cp.id,'session')
 const g=await call('run_goal',{...ws,goalKey:uid,objective:'Validate local fixture',scheduledContinuation:'off',acceptanceCriteria:[{id:'a',title:'Inspect text'}],iterationPolicy:{mode:'iterate',maxIterations:3}})
 const goalId=g.goalId,leaseToken=g.leaseToken
 check(goalId&&leaseToken,'goal')
 const auth=async()=>{
  const v=await call('get_goal',{goalId})
  return {goalId,leaseToken,expectedRevision:v.revision,expectedUserIntentRevision:v.userIntentRevision}
 }
 await call('update_goal_plan',{...await auth(),steps:[{id:'a',title:'Inspect text',status:'in_progress'}]})
 await call('update_goal_acceptance',{...await auth(),updates:[{criterionId:'a',status:'pending'}]})
 await call('revise_goal_intent',{...await auth(),steering:'Verify local file contents'})
 const cap=await call('create_context_capsule',{...await auth(),completedWork:['Read fixture']})
 const capsuleId=cap.capsule.capsuleId??cap.capsule.id
 await call('record_delivery_receipt',{receiptId:uid,goalId,channel:'local-test',state:'reserved',basedOnUserIntentRevision:(await auth()).expectedUserIntentRevision})
 for(const n of ['checkpoint_goal','checkpoint_goal_engineering']){
  const {expectedRevision}=await auth()
  await call(n,{goalId,leaseToken,expectedRevision,currentPhase:'verify',summary:'Checked test file',stepUpdates:[],nextAction:'Review results',blockers:[],evidence:[],activeTaskIds:[]})
 }
 await call('advance_goal_iteration',{...await auth(),evidenceAdded:true,nextAction:'Inspect fixture results'})
 const readArgs={get_goal:{goalId},get_goal_plan:{goalId},list_context_capsules:{goalId},get_context_capsule:{capsuleId},context_pressure:{goalId},list_delivery_receipts:{goalId},goal_result:{...ws,goalId},write_file_status:{...ws,operationId}}
 for(const [n,a] of Object.entries(readArgs))await call(n,a)
 const standalone=await call('run_goal',{...ws,goalKey:'close-'+uid,objective:'Verify workspace',scheduledContinuation:'off'})
 const preview=await call('reconcile_goals',{...ws,goalIds:[standalone.goalId],reason:'abandoned',summary:'Preview only',apply:false})
 check(preview.apply===false&&preview.results[0].goalId===standalone.goalId,'preview')
 const final=await call('finish_goal',{goalId:standalone.goalId,leaseToken:standalone.leaseToken,expectedRevision:standalone.revision,status:'completed',summary:'Fixture checked',evidence:[{kind:'note',value:'Checked local fixture'}]})
 check(final.status==='completed','finish goal')
 check((await call('hook_register',{name:'aion.local.'+uid,event:'beforeRead'})).registered,'hook')
 check((await call('tool_schema_register',{id:'aion.local.'+uid,version:'1.0.0',schema:{type:'object',properties:{}},permission:'READ'})).registered,'schema')
 const config=await call('ecc_configure',{enabled:true,mode:'selective',userMemoryEnabled:false,hookProfile:'minimal'})
 check(config.configuration.userMemoryEnabled===false,'project mode')
 const title='fixture'+uid.replaceAll('-','')
 const memory=await call('ecc_memory_save',{...ws,title,body:'AION test '+title,sourceHarness:'aion',scope:'project'})
 check(memory.memory.scope==='project','scope')
 const args={...ws,scopes:['project']}
 readArgs.ecc_memory_doctor=args
 readArgs.ecc_memory_search={...args,query:title}
 readArgs.ecc_memory_read={...args,id:memory.memory.id}
 check((await call('ecc_memory_doctor',args)).healthy,'memory doctor')
 check((await call('ecc_memory_search',readArgs.ecc_memory_search)).memories.some(m=>m.id===memory.memory.id),'memory search')
 check((await call('ecc_memory_read',readArgs.ecc_memory_read)).memory.title===title,'memory read')
 return readArgs
}
