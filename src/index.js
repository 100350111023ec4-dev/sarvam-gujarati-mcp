import { prepareGeneration, generationFingerprint, reserveGeneration, voiceChoices } from './generation-approval.js';
import { serveVoiceOptions, voiceOptions, voiceOptionsPath } from './voice-options-service.js';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { McpServer } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { DurableObject } from 'cloudflare:workers';
import { sign, verify, seal, unseal, esc, sarvamBody, decodeWav, boundedInt } from './core.js';

// Atomically reserve quota before sending billable API calls. Failed calls count
// too, because an upstream timeout does not prove that Sarvam did not bill it.
export class UsageLimiter extends DurableObject {
  async fetch(request) {
    const {type, chars=0, calls=0, id, fingerprint}=await request.json();
    const auth=type==='login';
    const key=auth?'login':'speech';
    const period=auth?Math.floor(Date.now()/3600000):Math.floor(Date.now()/86400000);
    const maxChars=boundedInt(this.env.DAILY_CHAR_LIMIT,6000,1,100000);
    const maxCalls=boundedInt(this.env.DAILY_REQUEST_LIMIT,40,1,1000);
    const result=await this.ctx.storage.transaction(async tx=>{
      let state=await tx.get(key);
      if (!auth) {
        const reservation=reserveGeneration(state,{id,fingerprint,chars,calls},Date.now(),{chars:maxChars,calls:maxCalls});
        if (!reservation.ok) return reservation;
        await tx.put(key,reservation.used);
        return {ok:true,used:{chars:reservation.used.chars,calls:reservation.used.calls}};
      }
      if(!state||state.period!==period) state={period,chars:0,calls:0};
      if(state.calls>=15) return {ok:false}; state.calls++;
      await tx.put(key,state); return {ok:true,used:state};
    });
    return Response.json(result);
  }
}
async function reserve(env,type,details={}) {
  const stub=env.LIMITER.get(env.LIMITER.idFromName('single-owner'));
  const r=await stub.fetch('https://internal.invalid/reserve',{method:'POST',body:JSON.stringify({type,...details})});
  if(!r.ok) throw new Error('Usage limiter unavailable. No speech generated.');
  return r.json();
}
const headers={ 'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" };
const page=(body,status=200,cookie)=>new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sarvam MCP authorization</title><style>body{font:16px system-ui;max-width:480px;margin:12vh auto;padding:24px;color:#182432;background:#f7f9fc}main{background:white;padding:24px;border:1px solid #d8dfe8;border-radius:12px}input,button{box-sizing:border-box;width:100%;padding:12px;margin:10px 0}button{background:#124978;color:white;border:0;border-radius:6px}small{overflow-wrap:anywhere;display:block;color:#42566b}</style><main>${body}</main></html>`,{status,headers:{...headers,'Content-Type':'text/html; charset=utf-8',...(cookie?{'Set-Cookie':cookie}:{})}});
const cookieName='__Host-sarvam-consent';
const clearCookie=`${cookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
function configured(env) { return typeof env.SARVAM_API_KEY==='string'&&env.SARVAM_API_KEY.length>0&&typeof env.OWNER_PASSWORD==='string'&&env.OWNER_PASSWORD.length>=32&&typeof env.SIGNING_SECRET==='string'&&env.SIGNING_SECRET.length>=32&&env.OWNER_PASSWORD!==env.SIGNING_SECRET&&typeof env.AUDIO?.get==='function'&&typeof env.AUDIO?.put==='function'; }
async function passwordMatches(env,entered) {
  if(typeof entered!=='string'||entered.length>512) return false;
  return verify(env.SIGNING_SECRET,'password:'+entered,await sign(env.SIGNING_SECRET,'password:'+env.OWNER_PASSWORD));
}
async function serveAudio(request,env,url) {
  const match=/^\/audio\/([a-f0-9-]{36}\.wav)$/.exec(url.pathname);
  if(!match||!['GET','HEAD'].includes(request.method)) return new Response('Not found',{status:404,headers});
  const key=match[1],exp=Number(url.searchParams.get('exp')),sig=url.searchParams.get('sig')??'';
  if(!Number.isSafeInteger(exp)||exp<=Math.floor(Date.now()/1000)||!await verify(env.SIGNING_SECRET,`audio:${key}:${exp}`,sig)) return new Response('Link invalid or expired',{status:403,headers});
  const obj=await env.AUDIO.get('clips/'+key,'arrayBuffer');
  if(!obj) return new Response('Audio not found',{status:404,headers});
  return new Response(request.method==='HEAD'?null:obj,{headers:{...headers,'Content-Type':'audio/wav','Content-Length':String(obj.byteLength),'Content-Disposition':`inline; filename="${key}"`}});
}
const publicHandler={ async fetch(request,env) {
  const url=new URL(request.url);
  try {
    if(url.pathname==='/health'&&request.method==='GET') return Response.json({service:'sarvam-gujarati-mcp',ready:configured(env)},{status:configured(env)?200:503,headers});
    if(!configured(env)) return new Response('Server configuration incomplete',{status:503,headers});
    if(url.pathname==='/generate') { const result=await generationPage(request,env,url); result.headers.set('Referrer-Policy','same-origin'); return result; }
    if(url.pathname.startsWith('/audio/')) return await serveAudio(request,env,url);
    if(url.pathname==='/'&&request.method==='GET') return page('<h1>Sarvam Gujarati MCP</h1><p>Private owner-only voice-generation service. Connect via OAuth at /mcp.</p>');
    if(url.pathname==='/authorize'&&request.method==='GET') {
      if(url.search.length>8000) return page('<h1>Request too long</h1>',400);
      const auth=await env.OAUTH_PROVIDER.parseAuthRequest(request);
      const client=await env.OAUTH_PROVIDER.lookupClient(auth.clientId);
      if(!client) return page('<h1>Unknown OAuth client</h1>',400);
      const nonce=crypto.randomUUID();
      const ticket=await seal(env.SIGNING_SECRET,{query:url.search,nonce,exp:Date.now()+600000});
      return page(`<h1>Connect Gujarati voice generation</h1><p>This client will be allowed to use your paid Sarvam API within the configured quota.</p><small>Client: ${esc(client.clientName||auth.clientId)}<br>Redirect: ${esc(auth.redirectUri)}</small><p>Only approve a connection you initiated. Check the redirect host carefully.</p><form method="post" action="/authorize"><input type="hidden" name="ticket" value="${esc(ticket)}"><label>Owner password<input type="password" name="password" required autocomplete="current-password" maxlength="512"></label><button type="submit">Authorize voice generation</button></form>`,200,`${cookieName}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`);
    }
    if(url.pathname==='/authorize'&&request.method==='POST') {
      if(request.headers.get('Origin')!==url.origin) return page('<h1>Invalid origin</h1>',403,clearCookie);
      if(!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) return page('<h1>Invalid form</h1>',400,clearCookie);
      const raw=await request.text(); if(raw.length>20000) return page('<h1>Request too long</h1>',413,clearCookie);
      const form=new URLSearchParams(raw);
      const ticket=await unseal(env.SIGNING_SECRET,form.get('ticket'));
      const nonce=(request.headers.get('Cookie')||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.split('=')[1];
      if(!nonce||nonce!==ticket.nonce) return page('<h1>Consent expired</h1><p>Restart connection from ChatGPT.</p>',403,clearCookie);
      if(!(await reserve(env,'login')).ok) return page('<h1>Too many authorization attempts</h1><p>Try again in the next UTC hour.</p>',429,clearCookie);
      if(!await passwordMatches(env,form.get('password'))) return page('<h1>Incorrect owner password</h1><p>Restart connection from ChatGPT.</p>',403,clearCookie);
      const auth=await env.OAUTH_PROVIDER.parseAuthRequest(new Request(url.origin+'/authorize'+ticket.query));
      const client=await env.OAUTH_PROVIDER.lookupClient(auth.clientId);
      if(!client) return page('<h1>Unknown OAuth client</h1>',400,clearCookie);
      const scopes=(auth.scope||[]).filter(s=>s==='tts:generate');
      if((auth.scope||[]).some(s=>s!=='tts:generate')) return page('<h1>Unsupported scope</h1>',400,clearCookie);
      const {redirectTo}=await env.OAUTH_PROVIDER.completeAuthorization({request:auth,userId:'owner',metadata:{clientName:client.clientName||'MCP client'},scope:scopes,props:{userId:'owner',permission:'tts:generate'}});
      return new Response(null,{status:302,headers:{...headers,Location:redirectTo,'Set-Cookie':clearCookie}});
    }
    return new Response('Not found',{status:404,headers});
  } catch { return page('<h1>Request could not be completed</h1><p>Restart the connection or check your configuration.</p>',400,clearCookie); }
}};

const generationCookie='__Host-sarvam-generation';
const generationCookieValue=(value,age)=>`${generationCookie}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;
const clearGenerationCookie=generationCookieValue('',0);

async function generationPage(request,env,url) {
  if (request.method==='GET') {
    const options=Object.entries(voiceChoices).map(([id,voice])=>`<option value="${id}">${esc(voice.label)}</option>`).join('');
    const fields=Array.from({length:8},(_,i)=>`<fieldset><legend>Line ${i+1}</legend><label>Role <input name="role${i}" maxlength="40"></label><label>Voice <select name="voice${i}">${options}</select></label><p><label>Gujarati dialogue <textarea name="text${i}" maxlength="1200" rows="2"></textarea></label></p></fieldset>`).join('');
    return page(`<h1>Gujarati voice generation</h1><p>Enter one or more lines. Review the full script and estimated cost before approving any paid request.</p><form method="post" action="/generate">${fields}<button>Review script and estimated cost</button></form>`);
  }
  if (request.method!=='POST') return new Response(null,{status:405,headers});
  if (request.headers.get('Origin')!==url.origin) return page('<h1>Invalid origin</h1>',403);
  const body=await boundedForm(request);
  if (!body) return page('<h1>Invalid or oversized form</h1>',400);
  const ticketValue=body.get('ticket');
  if (ticketValue===null) {
    let draft;
    try {
      draft=prepareGeneration(Array.from({length:8},(_,i)=>({role:body.get('role'+i),speaker:body.get('voice'+i),text:body.get('text'+i)})).filter(line=>line.text?.trim()));
    } catch (error) { return page(`<h1>Check your script</h1><p>${esc(error.message)}</p><a href="/generate">Start again</a>`,400); }
    const id=crypto.randomUUID();
    const ticket=await seal(env.SIGNING_SECRET,{purpose:'generation',id,lines:draft.lines,exp:Date.now()+300000});
    if(ticket.length>16000) return page('<h1>Script is too large to approve</h1>',413);
    const review=draft.lines.map(line=>`<li><strong>${esc(line.role)}</strong> · ${esc(voiceChoices[line.speaker].label)} · pace ${line.pace}<p style="white-space:pre-wrap">${esc(line.text)}</p></li>`).join('');
    return page(`<h1>Review paid generation</h1><ol>${review}</ol><p>${draft.characters} characters · ${draft.requests} requests · estimated ₹${draft.estimatedInr.toFixed(3)} at published pay-as-you-go rates. Actual billing can differ.</p><form method="post" action="/generate"><input type="hidden" name="ticket" value="${esc(ticket)}"><label>Worker owner password <input type="password" name="password" required autocomplete="current-password" maxlength="512"></label><button>Approve and generate · estimated ₹${draft.estimatedInr.toFixed(3)}</button></form>`,200,generationCookieValue(id,300));
  }
  const ticket=await unseal(env.SIGNING_SECRET,ticketValue);
  const cookie=(request.headers.get('Cookie')??'').split(';').map(item=>item.trim()).find(item=>item.startsWith(generationCookie+'='));
  if(ticket.purpose!=='generation'||cookie!==generationCookie+'='+ticket.id) return page('<h1>Invalid or expired approval</h1>',403,clearGenerationCookie);
  if(!(await reserve(env,'login')).ok) return page('<h1>Too many authorization attempts</h1>',429,clearGenerationCookie);
  if(!await passwordMatches(env,body.get('password'))) return page('<h1>Incorrect owner password</h1>',403,clearGenerationCookie);
  const draft=prepareGeneration(ticket.lines);
  const fingerprint=await generationFingerprint(draft.lines);
  const reservation=await reserve(env,'speech',{id:ticket.id,fingerprint,chars:draft.characters,calls:draft.requests});
  if(!reservation.ok) return page(`<h1>${reservation.reason==='duplicate'?'Request already submitted':'Daily usage cap reached'}</h1><p>No synthesis request was sent.</p>`,reservation.reason==='duplicate'?409:429,clearGenerationCookie);
  const clips=[];
  for (const [index,line] of draft.lines.entries()) {
    try { clips.push(await makeClip(env,url.origin,line,index+1,line.role)); }
    catch { break; }
  }
  const complete=clips.length===draft.requests;
  return page(`<h1>${complete?'Audio ready':'Generation stopped'}</h1><p>${clips.length} of ${draft.requests} WAV clips saved. Estimated approved cost ₹${draft.estimatedInr.toFixed(3)}. Quota reserved today: ${reservation.used.chars} characters and ${reservation.used.calls} requests (UTC).</p><ol>${clips.map(clip=>`<li><a href="${esc(clip.download_url)}" download>${esc(clip.role)} · WAV</a> · ${clip.duration_seconds} seconds · expires ${esc(clip.expires_at)}</li>`).join('')}</ol><p>Download WAV clips and upload them to HeyGen in line order. ${complete?'':'The batch stopped on its first failure and was not retried.'}</p>`,complete?200:502,clearGenerationCookie);
}

async function boundedForm(request) {
  if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded') || !request.body) return null;
  const reader=request.body.getReader();
  const decoder=new TextDecoder();
  let size=0, text='';
  for (;;) {
    const {done,value}=await reader.read();
    if(done) return new URLSearchParams(text+decoder.decode());
    size+=value.byteLength;
    if(size>40000) { await reader.cancel(); return null; }
    text+=decoder.decode(value,{stream:true});
  }
}

async function makeClip(env,origin,line,index,role) {
  const r=await fetch('https://api.sarvam.ai/text-to-speech',{method:'POST',redirect:'manual',headers:{'api-subscription-key':env.SARVAM_API_KEY,'Content-Type':'application/json'},body:JSON.stringify(sarvamBody(line)),signal:AbortSignal.timeout(60000)});
  if(!r.ok) throw new Error(`Sarvam HTTP ${r.status}. Check key, balance, model, speaker or rate limit. Not automatically retried.`);
  const result=await r.json();
  const {bytes,duration_seconds}=decodeWav(result.audios?.[0]);
  const key=crypto.randomUUID()+'.wav';
  if(bytes.byteLength>25*1024*1024) throw new Error('Audio exceeds KV value size limit.');
  const expires=Math.floor(Date.now()/1000)+boundedInt(env.AUDIO_LINK_HOURS,24,1,48)*3600;
  await env.AUDIO.put('clips/'+key,bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),{expiration:expires});
  const sig=await sign(env.SIGNING_SECRET,`audio:${key}:${expires}`);
  return {index,role,model:line.model,speaker:line.speaker,language:'gu-IN',pace:line.pace,text:line.text,duration_seconds,download_url:`${origin}/audio/${key}?exp=${expires}&sig=${sig}`,expires_at:new Date(expires*1000).toISOString(),request_id:result.request_id??null};
}
const reply=(value,isError=false)=>({content:[{type:'text',text:JSON.stringify(value,null,2)}],...(isError?{isError:true}:{})});
function makeServer(origin) {
  const server=new McpServer({name:'sarvam-gujarati-mcp',version:'1.0.0'});
  server.registerTool('sarvam_voice_options',{description:'Show example Gujarati voice settings without using credits. Listen to actual samples before choosing.',inputSchema:{},annotations:{readOnlyHint:true,openWorldHint:false}},async()=>reply(voiceOptions));
  server.registerTool('sarvam_generation_approval_page',{description:'Open the owner approval page to review estimated cost and approve an exact script. This tool does not generate audio.',inputSchema:{},annotations:{readOnlyHint:true,openWorldHint:false}},async()=>reply({url:origin+'/generate'}));
  return server;
}
const mcpHandler={async fetch(request,env,ctx){
  if(!configured(env)) return new Response('Server configuration incomplete',{status:503,headers});
  if(ctx.props?.userId!=='owner'||ctx.props?.permission!=='tts:generate') return new Response('Forbidden',{status:403,headers});
  const origin=new URL(request.url).origin;
  return createMcpHandler(()=>makeServer(origin),{route:'/mcp',responseMode:'json'})(request,env,ctx);
}};
export default {async fetch(request,env,ctx){
  let resource;
  try {resource=new URL(env.MCP_RESOURCE); if(resource.protocol!=='https:'||resource.pathname!=='/mcp'||resource.search||resource.hash||resource.hostname.toLowerCase().includes('replace_with')) throw new Error();}
  catch {return new Response('Set MCP_RESOURCE to the exact deployed HTTPS /mcp URL in wrangler.jsonc.',{status:503,headers});}
  if(new URL(request.url).origin!==resource.origin) return new Response('Incorrect host',{status:403,headers});
  if(new URL(request.url).pathname===voiceOptionsPath) return serveVoiceOptions(request,env,resource);
  const provider=new OAuthProvider({apiRoute:'/mcp',apiHandler:mcpHandler,defaultHandler:publicHandler,authorizeEndpoint:'/authorize',tokenEndpoint:'/oauth/token',clientRegistrationEndpoint:'/oauth/register',clientIdMetadataDocumentEnabled:true,scopesSupported:['tts:generate'],resourceMetadata:{resource:resource.href,authorization_servers:[resource.origin],scopes_supported:['tts:generate'],resource_name:'Sarvam Gujarati MCP'}});
  return provider.fetch(request,env,ctx);
}};
