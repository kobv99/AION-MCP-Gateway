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
 return readArgs
}
