import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
export function verifyInit(raw, token, now = Date.now()) {
  if (!raw || raw.length > 16384) return null;
  const q = new URLSearchParams(raw);
  if ([...q.keys()].some(k => q.getAll(k).length !== 1)) return null;
  const hash = q.get('hash') || '';
  if (!/^[a-f0-9]{64}$/i.test(hash)) return null;
  const age = now / 1000 - Number(q.get('auth_date'));
  if (!Number.isFinite(age) || age < -30 || age > 86400) return null;
  q.delete('hash');
  const check = [...q.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k,v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', secret).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return null;
  const user = JSON.parse(q.get('user') || '{}');
  return Number.isSafeInteger(user.id) && user.id > 0 ? user : null;
}
export function miniHandler(ctx) {
 return async function(req,res,p) {
  if (p !== '/mini' && p !== '/mini/' && p !== '/mini/api/subscriptions') return false;
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  if (req.method !== 'GET') {res.writeHead(405);res.end();return true;}
  if (p !== '/mini/api/subscriptions') {
   res.setHeader('Content-Type','text/html; charset=utf-8');res.end(fs.readFileSync(new URL('./mini.html',import.meta.url)));return true;
  }
  const auth = String(req.headers.authorization || '');
  const raw = auth.startsWith('tma ') ? auth.slice(4) : '';
  const user = verifyInit(raw,ctx.token);
  if (!user) { console.warn(`mini auth rejected: raw=${raw ? 'present' : 'missing'}`); res.writeHead(401,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Telegram 登录凭证无效或已过期，请关闭后从 Bot 的 /panel 重新打开。'}));return true; }
  if (!ctx.allowed(user.id)) { console.warn(`mini auth denied: user=${user.id}`); res.writeHead(403,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'当前 Telegram 账号没有面板访问权限。'}));return true;}
  const cid = String(user.id);
  const rows = ctx.subsOf(cid).map((s,i)=>{
   const exp=ctx.effExpire(s);const never=ctx.effExpireNever(s);
   const days=never?null:exp?ctx.daysLeft(exp):null;
   const total=ctx.effTotal(s);const used=ctx.effUsed(s);
   const code=ctx.bindCode('sub',cid,s);
   const status=ctx.subStatus(s);
   return {id:i+1,name:ctx.subTitle(s),nodes:Number(s.flow?.nodes)||0,remaining:ctx.effUnlimited(s)?null:total?Math.max(total-used,0):null,unlimited:ctx.effUnlimited(s),days,never,date:never?'长期有效':exp?ctx.date(exp):'源站未提供',attention:status.e!=='🟢',link:`${ctx.base}/g/${encodeURIComponent(code)}`};
  });
  res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify({user:{name:user.first_name||''},subscriptions:rows}));return true;
 };
}
