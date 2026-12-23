import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
const dir=resolve('../../../AION-Portable')
const transport=new StdioClientTransport({command:process.execPath,args:['--permission','--allow-fs-read='+dir,'--no-addons',resolve(dir,'metadata.cjs')],cwd:dir,env:{}})
const c=new Client({name:'AION-test',version:'1'},{versionNegotiation:{mode:{pin:'2026-07-28'}}})
try{
 await c.connect(transport)
 const names=(await c.listTools()).tools.map(x=>x.name).sort()
 assert.deepEqual(names,['capabilities','tool_categories','tool_describe'])
 for(const name of names)assert.ok(!(await c.callTool({name,arguments:name==='tool_describe'?{name:'dom_cdp'}:{}})).isError)
 const denied=await c.callTool({name:'process_start',arguments:{}}).then(r=>r.isError,()=>true)
 assert.ok(denied)
 console.log('PASS',names,denied)
}finally{await c.close()}
