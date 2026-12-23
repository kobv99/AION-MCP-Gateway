import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import path from 'node:path'
export async function connect(dir){
 const client=new Client({name:'AION Desktop',version:'0.1.0'},{versionNegotiation:{mode:{pin:'2026-07-28'}}})
 const transport=new StdioClientTransport({command:path.join(dir,'AION-MCP.exe'),args:['--read-write'],cwd:dir,stderr:'pipe'})
 transport.stderr?.resume()
 try{
 await client.connect(transport)
 const list=await client.listTools()
 const names=list.tools.map(t=>t.name).sort()
 const allowed=new Set(names)
 async function call(name,args={}){
  if(!allowed.has(name)||!args||Array.isArray(args)||typeof args!=='object'||JSON.stringify(args).length>8192)throw Error('Request denied')
  const result=await client.callTool({name,arguments:args})
  if(result.isError)throw Error('Check the tool parameters or workspace permissions')
  const text=result.content[0].text;try{return JSON.parse(text)}catch{return {text}}
 }
 const policy=await call('permission_profile')
 if(policy.profile!=='custom'||policy.defaults.EXECUTE!=='DENY'||policy.defaults.DANGEROUS!=='DENY')throw Error('Unexpected permission profile')
 return {names,call,close:()=>client.close(),schemas:Object.fromEntries(list.tools.map(t=>[t.name,t.inputSchema]))}
 }catch(e){await client.close();throw e}
}
