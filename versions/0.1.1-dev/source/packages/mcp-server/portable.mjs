import {McpServer} from '@modelcontextprotocol/server'
import {serveStdio} from '@modelcontextprotocol/server/stdio'
import {ToolRegistry} from './dist/tool-registry.js'
const registry=new ToolRegistry({}, {clientId:'aion-catalog',clientName:'AION'}, {codexToolsEnabled:false,hostMutationApprovalProvider:async()=>false})
serveStdio(()=>{
 const server=new McpServer({name:'AION Metadata',version:'0.1.1-dev'},{capabilities:{tools:{}}})
 for(const tool of registry.listAll()){
  if(!['capabilities','tool_categories','tool_describe'].includes(tool.name))continue
  server.registerTool(tool.name,{description:tool.description,inputSchema:tool.inputSchema},async input=>registry.invoke(tool.name,input))
 }
 return server
},{legacy:'reject'})
