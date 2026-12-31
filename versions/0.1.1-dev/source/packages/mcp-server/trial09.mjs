import {stateTests} from './state09.mjs'
import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
const dir=path.resolve(process.argv[2])
const workspace=path.join(dir,'Workspace')
if(!dir.includes('native-check-'))throw Error('isolated fixture expected')
fs.writeFileSync(path.join(workspace,'paged.txt'),'one\ntwo\nthree')
fs.writeFileSync(path.join(workspace,'note.txt'),'AION sample')
fs.writeFileSync(path.join(workspace,'copy.md'),'AION sample')
for(const create of [true]){
 const transport=new StdioClientTransport({command:path.join(dir,'AION-MCP.exe'),args:create?['--read-write']:[],cwd:dir,stderr:'pipe'})
 transport.stderr?.on('data',b=>console.error(String(b).slice(0,250)))
 const c=new Client({name:'AION-test',version:'1'},{versionNegotiation:{mode:{pin:'2026-07-28'}}})
 try{
 await c.connect(transport)
 const listed=(await c.listTools()).tools;const names=listed.map(x=>x.name).sort()
 assert.ok(names.includes('workspace_writer_lease_acquire'))


 const call=async(name,args)=>{
 console.log(name)
 const r=await c.callTool({name,arguments:args})
 if(r.isError)throw Error(r.content[0].text.slice(0,170))
 return JSON.parse(r.content[0].text)
 }
 await stateTests(call,randomUUID())
 }finally{await c.close()}
}
