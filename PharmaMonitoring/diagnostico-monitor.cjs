const fs=require('fs'),crypto=require('crypto'),path=require('path'),cp=require('child_process');
process.chdir(__dirname);
console.log("Node",process.version);
if(!fs.existsSync("server.js")){console.log("Copiar este diagnostico junto a server.js de PharmaMonitoring");process.exit(1)}
const raw=fs.readFileSync('server.js');
console.log("Version exacta IF2:",crypto.createHash('sha256').update(raw).digest('hex')==='2bd45f9312fd11527b66d2ca9d2a54024b14d1862af0f5968eedb06d8f314ea1');
const check=cp.spawnSync(process.execPath,['--check','server.js'],{encoding:'utf8'});
console.log('Sintaxis:',check.status===0?'OK':check.stderr.split(/\r?\n/).filter(x=>/SyntaxError|server\.js:\d+/.test(x)).join(' '));
for(const dep of ['dotenv','pg','jsonwebtoken','xmlbuilder2','undici','./tls']){
 try{require(dep);console.log(dep,'OK')}catch(e){console.log(dep,e.code||e.name,e.message.split('\n')[0].slice(0,110))}
}
try{
 const env=Object.assign({},require('dotenv').parse(fs.readFileSync('.env')),process.env);
 if(!env.PGPASSWORD&&fs.existsSync('../PharmaService/.env'))for(const [k,v] of Object.entries(require('dotenv').parse(fs.readFileSync('../PharmaService/.env'))))if(!(k in env))env[k]=v;
 const names='PGPASSWORD TEMPORARY_REVISION_XML_PATH QAD_SOAP_URL QAD_BUFFER_URL SERVICE_CLIENT_ID SERVICE_CLIENT_SECRET QAD_AUTH_USUARIO QAD_AUTH_PASSWORD QAD_AUTH_DNS QAD_AUTH_SISTEMA QAD_AUTH_DOMINIO'.split(' ');
 console.log('Faltan:',names.filter(k=>!env[k]).join(', ')||'ninguna');
 console.log('IF2 activa:',env.QAD_IF2_ENABLED==='true','XML visible:',fs.existsSync(env.TEMPORARY_REVISION_XML_PATH||''));
 for(const k of ['QAD_BUFFER_URL','QAD_SOAP_URL'])try{new URL(env[k])}catch{console.log('URL invalida:',k)}
}catch(e){console.log('Configuracion:',e.code||e.name)}
for(const file of ['daemon/pharmamonitoring.err.log','daemon/pharmamonitoring.wrapper.log','logs/service-stderr.log','logs/monitoring.log']){
 if(!fs.existsSync(file))continue;
 const stat=fs.statSync(file),fd=fs.openSync(file,'r'),buf=Buffer.alloc(Math.min(stat.size,65536));fs.readSync(fd,buf,0,buf.length,stat.size-buf.length);fs.closeSync(fd);
 console.log(file,stat.mtime.toISOString());
 const lines=buf.toString().split(/\r?\n/).map(line=>{
 try{const r=JSON.parse(line);return r.error||r.httpStatus>=400?[r.timestamp,r.event,r.httpStatus,(String(r.error).match(/ECONN\w+|ETIMEDOUT|ENOTFOUND|EACCES|ENOENT|authentication failed|permission denied|fetch failed/i)||[''])[0]].join(' '):''}catch{}
 const match=line.match(/SyntaxError: [^\r\n]{1,90}|(?:Reference|Type)Error: [\w .]+|Error: Falta [A-Z_]+|Cannot find module '[^']+'|server\.js:\d+|EACCES|ENOENT|EPERM|ECONNREFUSED|MODULE_NOT_FOUND/i);return match?match[0]:'';
 }).filter(Boolean);
 console.log(lines.slice(-6).join('\n')||'Sin errores reconocidos al final');
}
