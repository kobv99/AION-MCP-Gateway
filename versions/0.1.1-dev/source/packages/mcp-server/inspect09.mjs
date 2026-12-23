import {ToolRegistry} from './dist/tool-registry.js'
const registry=new ToolRegistry({}, {clientId:'aion',clientName:'AION'},{codexToolsEnabled:false})
for(const t of registry.listAll().filter(t=>/goal|continuation|capsule|receipt|workspace_writer|workspace_index|cache_|session_checkpoint|write_file_status|workflow_start/.test(t.name))){
 const r=t.inputSchema.safeParse({})
 console.log(t.name,t.permission,r.success?'':r.error.issues.map(x=>x.path.join('.')).join(','),Object.keys(t.inputSchema.shape??{}).join(',').slice(0,90))
}
