import type { AionApi } from '@aion/ipc-contracts';

declare global {
  interface Window {
    readonly aion: AionApi;
  }
}

export {};
declare global { interface Window { readonly aionReadOnly?: boolean } }
declare global { interface Window { readonly aionLocal?: { read: string[], create: string[] } } }
declare global { interface Window { readonly aionRuntime?: {
  describe:()=>Promise<{names:string[],schemas:Record<string,{required?:string[]}>}>;
  call:(name:string,args:Record<string,unknown>)=>Promise<unknown>
} } }
