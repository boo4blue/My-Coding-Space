import { getProvider, PROVIDERS } from './provider-registry.mjs';
// Keyless lanes (Workers AI binding, Pollinations anonymous) are always
// available; key lanes join only when a key is configured.
export function getProviderOrder(selected,configuredIds=[]){if(selected!=='auto')return getProvider(selected)?[selected]:[];const available=new Set(PROVIDERS.filter(p=>!p.requiresKey).map(p=>p.id));for(const id of configuredIds)if(getProvider(id)?.requiresKey)available.add(id);return ['workers-ai',[...available].filter(id=>id!=='workers-ai')].flat();}
export async function runWithFallback(order,operation){let lastError;for(const provider of order){try{return {provider,result:await operation(provider)};}catch(error){lastError=error;const status=Number(error?.status||0);const retryable=error?.retryable===true||status===429||status>=500||status===0;if(!retryable)throw error;}}if(lastError)throw lastError;throw new Error('No configured providers are available.');}
