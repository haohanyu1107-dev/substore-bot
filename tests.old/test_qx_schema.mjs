// Grammar fixtures checked against official crossutility/Quantumult-X/sample.conf.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qx-schema-'));
process.env.BOT_TEST='1';process.env.BOT_TOKEN='TEST-NO-SEND';
process.env.DB_FILE=path.join(dir,'db.json');
process.env.SUBSTORE_URL='http://127.0.0.1:18990';
fs.writeFileSync(process.env.DB_FILE,JSON.stringify({users:{},shorts:{}}));
const m=await import('../bot.mjs');
let count=0;
function ck(v, label){assert.ok(v,label);count++;}
try {
 const node={name:'reality',type:'vless',server:'2001:db8::1',port:443,uuid:'11111111-1111-1111-1111-111111111111',tls:'reality',pbk:'test-pbk',sid:'0123',sni:'apple.com',flow:'xtls-rprx-vision'};
 const line=m.legacyProxyLinesFromNodes([node],'QX')[0];
 ck(line.startsWith('vless=[2001:db8::1]:443,'),'native VLESS with IPv6 brackets');
 ck(line.includes('reality-base64-pubkey=test-pbk'),'official public-key option');
 ck(line.includes('reality-hex-shortid=0123'),'official short-id option');
 ck(line.includes('vless-flow=xtls-rprx-vision'),'preserve Vision');
 ck(line.includes('fast-open=false'),'disable TFO for Reality');
 ck(line.endsWith('tag=reality'),'tag is last');
 const ws=m.legacyProxyLinesFromNodes([{...node,net:'ws',path:'/socket',host:'cdn.example.com'}],'QX')[0];
 ck(ws.includes('obfs=wss'),'TLS websocket remains wss, not plain ws');
 ck(ws.includes('obfs-uri=/socket'),'websocket path');
 ck(!ws.includes('obfs=over-tls'),'only one obfs mode');
 const parsed=m.parseNodeLines(ws,'QX');
 ck(parsed.names.length===1 && parsed.names[0]==='reality','completion parser extracts tag');
 const done=m.completeProxyConfig(ws,'QX');
 ck(done.body.includes('static=') && done.body.includes('reality'),'policy group contains node');
 ck(m.legacyProxyLinesFromNodes([{...node,net:'grpc'}],'QX').length===0,'unsupported gRPC not downgraded');
 ck(m.legacyProxyLinesFromNodes([{...node,type:'hysteria2'}],'QX').length===0,'unsupported hy2 not forged');
 ck(m.PROTO_CLIENTS.reality.includes('QX'),'current capability matrix updated');
 console.log(`qx schema: ${count} assertions passed`);
} finally {fs.rmSync(dir,{recursive:true,force:true});}
