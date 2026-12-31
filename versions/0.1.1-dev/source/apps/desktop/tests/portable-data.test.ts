import {it,expect} from 'vitest';
import {EMPTY_TUNNEL_STATUS} from '@aion/ipc-contracts';
import {ToolRegistry} from '@aion/mcp-server';
import {writeFileSync} from 'node:fs';
import {catalogDefinitions} from '../src/main/tool-catalog/catalog-definitions.js';
import {resolveCatalogCopy} from '../src/main/tool-catalog/catalog-copy.js';
it('exports offline metadata only',()=>{
 const defs=new ToolRegistry({}, {clientId:'portable',clientName:'portable'}, {codexToolsEnabled:false}).listAll();
 expect(defs.length).toBe(299);
 const data={tunnel:EMPTY_TUNNEL_STATUS,catalog:{}};
 for(const locale of ['th','en']){
 data.catalog[locale]=defs.map(def=>{
 const d=catalogDefinitions[def.name];
  const copy=(k: string): string => resolveCatalogCopy(locale,k).replace(/lnwjud/gi,'AION');
 return {name:def.name,category:d.category,origin:'lnwjud',title:copy(d.titleKey),shortDescription:copy(d.shortDescriptionKey),longDescription:copy(d.longDescriptionKey),declaredPermission:def.permission??'UNKNOWN',profileDecision:'DENY',riskMode:d.riskMode,readiness:'unknown',available:false,userPreference:'default',systemEligible:false,effectiveExposed:false,stale:true,checkedAt:null,supportsCancel:d.supportsCancel,supportsDryRun:d.supportsDryRun,requirements:[],remediationIds:[],inputSchema:null,searchText:[def.name,copy(d.titleKey),copy(d.shortDescriptionKey)]}
 })
 }
 writeFileSync('portable-data.json',JSON.stringify(data))
})
