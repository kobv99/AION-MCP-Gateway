import { useState,useEffect,type ReactElement } from 'react';
const defaults:Record<string,unknown>={
 "finish_goal":{"goalId":"","leaseToken":"","expectedRevision":0,"status":"completed","summary":"","evidence":[]},
 "reconcile_goals":{"workspaceId":"aion","goalIds":[],"reason":"abandoned","summary":"Preview","apply":false},
 "hook_register":{"name":"aion.local.note","event":"beforeRead"},
 "tool_schema_register":{"id":"aion.local.note","version":"1.0.0","permission":"READ","schema":{"type":"object","properties":{}}},
 "ecc_configure":{"enabled":true,"mode":"selective","userMemoryEnabled":false,"hookProfile":"minimal"},
 "ecc_memory_save":{"workspaceId":"aion","scope":"project","sourceHarness":"aion","title":"","body":""},
 "ecc_memory_read":{"workspaceId":"aion","scopes":["project"],"id":""},
 "ecc_memory_search":{"workspaceId":"aion","scopes":["project"],"query":"AION"},
 "ecc_memory_doctor":{"workspaceId":"aion","scopes":["project"]},

 "run_goal":{"workspaceId":"aion","goalKey":"local-review","objective":"Review workspace","scheduledContinuation":"off"},
 "workspace_writer_lease_acquire":{"workspaceId":"aion","ttlSeconds":60},
 "workspace_writer_lease_release":{"workspaceId":"aion","writerLease":{}},
 "workspace_writer_lease_renew":{"workspaceId":"aion","writerLease":{},"ttlSeconds":60},
 "session_checkpoint":{"summary":"Workspace review"},
 "get_goal":{"goalId":""},"get_goal_plan":{"goalId":""},"goal_result":{"workspaceId":"aion","goalId":""},
 "get_context_capsule":{"capsuleId":""},"context_pressure":{"goalId":""},"list_context_capsules":{"goalId":""},
 "list_delivery_receipts":{"goalId":""},

 "workspace_index_watch":{"workspaceId":"aion"},
 "workspace_index_stop":{"workspaceId":"aion"},
 "write_file_status":{"workspaceId":"aion","operationId":""},
 "restore_checkpoint":{"workspaceId":"aion","checkpointId":""},
 "move_file":{"workspaceId":"aion","sourcePath":"note.txt","destinationPath":"moved.txt"},
 "apply_patch":{"workspaceId":"aion","files":[{"path":"note.txt","content":"updated"}]},
  "backend_context": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "cache_stats": {
    "workspaceId": "aion"
  },
  "call_hierarchy": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "call_history": {
    "workspaceId": "aion"
  },
  "capabilities": {},
  "context_economy_stats": {},
  "context_expand": {
    "workspaceId": "aion",
    "query": "AION",
    "path": "note.txt"
  },
  "context_ranking": {
    "query": "AION"
  },
  "copy_file": {
    "workspaceId": "aion",
    "sourcePath": "note.txt",
    "destinationPath": "copy.md"
  },
  "debug_context": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "dependency_context": {
    "workspaceId": "aion"
  },
  "dependency_graph": {
    "workspaceId": "aion"
  },
  "discover_tests": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "dry_run": {
    "query": "AION"
  },
  "edit_file": {
    "workspaceId": "aion",
    "path": "note.txt",
    "oldText": "sample",
    "newText": "updated"
  },
  "engineering_prepare_task": {
    "workspaceId": "aion",
    "objective": "Review note.txt"
  },
  "execution_plan": {
    "query": "AION"
  },
  "find_definition": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "find_implementations": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "find_references": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "frontend_context": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "handoff_context": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "hook_list": {},
  "import_graph": {
    "workspaceId": "aion"
  },
  "list_checkpoints": {
    "workspaceId": "aion"
  },
  "list_goals": {
    "workspaceId": "aion"
  },
  "list_recovery_items": {
    "workspaceId": "aion"
  },
  "live_logs_query": {
    "workspaceId": "aion"
  },
  "live_logs_status": {},
  "mcp_discover": {},
  "mcp_list": {},
  "module_graph": {
    "workspaceId": "aion"
  },
  "permission_check": {
    "tool": "read_file"
  },
  "permission_profile": {},
  "plugin_list": {},
  "process_list": {
    "workspaceId": "aion"
  },
  "project_profile_get": {
    "workspaceId": "aion"
  },
  "read_file": {
    "workspaceId": "aion",
    "path": "note.txt"
  },
  "read_file_page": {
    "workspaceId": "aion",
    "path": "note.txt",
    "pageSize": 1
  },
  "read_file_page_continue": {
    "continuationToken": ""
  },
  "read_files": {
    "workspaceId": "aion",
    "files": [
      {
        "path": "note.txt"
      }
    ]
  },
  "read_many_files": {
    "workspaceId": "aion",
    "files": [
      {
        "path": "note.txt"
      }
    ]
  },
  "recipe_catalog": {},
  "recipe_describe": {
    "name": "bugfix"
  },
  "recipe_list": {},
  "recovery_status": {
    "workspaceId": "aion"
  },
  "regression_report": {
    "workspaceId": "aion"
  },
  "repo_map": {
    "workspaceId": "aion"
  },
  "resource_snapshot": {
    "workspaceId": "aion"
  },
  "response_mode": {},
  "route_intent": {
    "query": "AION"
  },
  "self_heal_plan": {
    "workspaceId": "aion"
  },
  "session_context": {},
  "session_handoff": {
    "workspaceId": "aion"
  },
  "session_history": {},
  "session_resume": {},
  "skill_match": {
    "query": "AION"
  },
  "skills_list": {
    "query": "AION"
  },
  "symbol_context": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "symbol_search": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "task_list": {
    "workspaceId": "aion"
  },
  "telemetry_dashboard": {},
  "test_context": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "test_failures": {
    "workspaceId": "aion"
  },
  "test_history": {
    "workspaceId": "aion"
  },
  "tool_aliases": {},
  "tool_categories": {},
  "tool_describe": {
    "name": "read_file"
  },
  "tool_dynamic_filter": {
    "query": "AION"
  },
  "tool_function_find": {
    "query": "AION"
  },
  "tool_schema_list": {},
  "tool_search": {
    "query": "AION"
  },
  "trace_symbol": {
    "workspaceId": "aion"
  },
  "type_search": {
    "workspaceId": "aion",
    "query": "AION"
  },
  "workflow_prepare": {
    "workspaceId": "aion",
    "templateId": "project-check",
    "inputs": {
      "projectPath": "@root",
      "focus": "build"
    }
  },
  "workflow_templates": {
    "workspaceId": "aion"
  },
  "workspace_index": {
    "workspaceId": "aion",
    "includeIgnored": false
  },
  "workspace_index_status": {
    "workspaceId": "aion"
  },
  "workspace_info": {
    "workspaceId": "aion"
  },
  "workspace_list": {},
  "workspace_path_preflight": {
    "path": "@root"
  },
  "workspace_snapshot": {
    "workspaceId": "aion"
  },
  "workspace_tree": {
    "workspaceId": "aion"
  },
  "workspace_writer_lease_status": {
    "workspaceId": "aion"
  },
  "write_file": {
    "workspaceId": "aion",
    "path": "note.txt",
    "content": "AION sample"
  },
  "search_files": {
    "workspaceId": "aion",
    "includeIgnored": false
  },
  "workspace_full_scan_continue": {
    "continuationToken": ""
  },
  "coverage_context": {
    "workspaceId": "aion"
  },
  "search_text": {
    "workspaceId": "aion",
    "query": "AION",
    "includeIgnored": false
  },
  "search_all": {
    "workspaceId": "aion",
    "query": "AION",
    "includeIgnored": false
  },
  "workspace_full_scan": {
    "workspaceId": "aion",
    "includeIgnored": false,
    "pageSize": 1
  },
  "workspace_context_continue": {
    "continuationToken": ""
  },
  "project_snapshot": {
    "workspaceId": "aion"
  },
  "workspace_context": {
    "workspaceId": "aion",
    "query": "AION",
    "includeIgnored": false,
    "pageSize": 1
  }
};
function sample(name:string,root:string):string{
 if(name==="write_file")return JSON.stringify({...defaults[name] as object,operationId:crypto.randomUUID()});
 return JSON.stringify(defaults[name]??{},(_key,v)=>v==='@root'?root:v);
}
export function LocalAccess({locale}:{locale:string}):ReactElement|null{
 const api=typeof window==='undefined'?undefined:window.aionRuntime;
 const [names,setNames]=useState<string[]>([]);
 const [tool,setTool]=useState('workspace_tree');
 const [input,setInput]=useState('{}');
 const [output,setOutput]=useState('');
 const [root,setRoot]=useState('');
 const [busy,setBusy]=useState(true);
 const th=locale==='th';
 useEffect(()=>{
  let active=true;
  if(api)void api.describe().then(async info=>{
   const [ws]=await api.call('workspace_list',{}) as {rootPath:string}[];
   const result=await api.call('workspace_tree',{workspaceId:'aion'});
   if(active)setRoot(ws?.rootPath??'');
   if(active){setNames(info.names);setOutput(JSON.stringify(result,null,2))}
  }).catch(()=>{if(active)setOutput('STDIO unavailable')}).finally(()=>{if(active)setBusy(false)});
  return (): void => {active=false};
 },[api]);
 if(!api)return null;
  async function run(): Promise<void>{
  if(!api||busy)return;
  if(['finish_goal','hook_register','tool_schema_register','ecc_configure','ecc_memory_save','workspace_writer_lease_acquire','workspace_writer_lease_renew','workspace_writer_lease_release','cache_clear','cache_invalidate','run_goal','update_goal_plan','update_goal_acceptance','create_context_capsule','revise_goal_intent','record_delivery_receipt','advance_goal_iteration','checkpoint_goal','checkpoint_goal_engineering','session_checkpoint','edit_file','write_file','copy_file','workspace_index','workspace_index_watch','workspace_index_stop','move_file','apply_patch','restore_checkpoint'].includes(tool)&&!window.confirm(th?'ยืนยันเปลี่ยนข้อมูลใน AION?':'Change local AION data?'))return;
  setBusy(true);
  try{setOutput(JSON.stringify(await api.call(tool,JSON.parse(input)),null,2))}
  catch{setOutput(th?'เรียกไม่สำเร็จ ตรวจสอบ JSON สิทธิ์ และชื่อไฟล์':'Call failed. Check JSON, file name and permissions.')}
  finally{setBusy(false)}
 }
 return <section className="aion-access">
  <strong>AION-MCP.exe · STDIO &nbsp; / &nbsp; {th?'อ่านและเขียน':'Read / Write'} · {names.length}</strong>
  <p>{th?'เรียกเครื่องมือใน Workspace ของ AION ด้วยพารามิเตอร์ JSON':'Run a tool in the AION Workspace with JSON arguments'}</p>
  <div className="runtime-controls">
   <select aria-label="MCP tool" disabled={busy} value={tool} onChange={e=>{setTool(e.target.value);setInput(sample(e.target.value,root));setOutput('')}}>{names.map(n=><option key={n}>{n}</option>)}</select>
   <input aria-label="JSON" value={input} disabled={busy} maxLength={8192} onChange={e=>setInput(e.target.value)}/>
   <button type="button" className="primary" disabled={busy||!names.length} onClick={()=>void run()}>{busy?'…':th?'เรียกใช้':'Run'}</button>
  </div>
   {tool.startsWith('ecc_memory_') && <p>{th?'เรียก ecc_configure ก่อนใช้บันทึกโครงการครั้งแรก':'Run ecc_configure before using project memory for the first time.'}</p>}
  <pre aria-live="polite">{output}</pre>
  <small>{th?'ผลด้านบนมาจาก Runtime จริง ส่วนการตั้งค่าระบบและบริการภายนอกยังไม่เชื่อมต่อ':'Live STDIO output above. Host settings and external services are not connected.'}</small>
 </section>
}


