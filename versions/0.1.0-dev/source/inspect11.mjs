import {ToolRegistry} from './packages/mcp-server/dist/tool-registry.js'
const names='codex_status codex_task_list task_status task_result delegate_status cancel_goal get_scheduled_continuation claim_scheduled_continuation hook_remove mcp_health mcp_resources ecc_status ecc_catalog ecc_load tool_schema_list workspace_register workspace_index_watch workspace_index_stop cache_clear cache_invalidate'.split(' ')
const r=new ToolRegistry({}, {clientId:'x',clientName:'x'},{codexToolsEnabled:false})
for(const n of names){const t=r.listAll().find(x=>x.name===n);if(t)console.log(n,t.permission,Object.keys(t.inputSchema.shape??{}).join(','))}
