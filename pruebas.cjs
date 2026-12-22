const fs=require("fs"),p=require("path"),assert=require("assert/strict"),{execFileSync}=require("child_process");
if(!process.argv[2]){
 const shared=fs.mkdtempSync(p.join(require("os").tmpdir(),"adium-flow-"));
 try { for(const name of ["PharmaService","QADBuffer","PharmaMonitoring"])execFileSync(process.execPath,[__filename,name,shared],{cwd:p.join(__dirname,name),stdio:"inherit"});
 } finally {fs.rmSync(shared,{recursive:true,force:true})}
 new Function(fs.readFileSync(p.join(__dirname,"Consola QAD EBR/index.html"),"utf8").split("<script>")[1].split("</script>")[0]);console.log("Consola OK");
}else (async()=>{
const dir=process.cwd(),name=process.argv[2],local=require("module").createRequire(p.join(dir,"server.js"));
const tmp=fs.mkdtempSync(p.join(require("os").tmpdir(),"adium-test-"));
const res={status(n){this.code=n;return this},json(x){return x}};
try{
let src=fs.readFileSync("server.js","utf8").split(name==="PharmaMonitoring"?"void poll();":"const server = createServer(app);")[0];
const shared=process.argv[3],fixture=p.join(shared,"notification.json");
let sent,failRequest=false;
const load=key=>key==="./tls"?{configuredUrl:x=>x,fetchWithTls:async(url,options)=>{if(options.signal){sent=JSON.parse(options.body);return {ok:true,status:201}}if(failRequest)throw Error("mock");return {status:200,json:async()=>({status:200,mensaje:"OK"})}}}:local(key);
if(name==="PharmaService"){
local("dotenv").config({path:p.join(dir,".env")});
const api=new Function("require","__dirname",src+"\nreturn {readWorkOrderFormula,validateWorkOrderFormula,describeWorkOrderResult,handleBatchRequest,isNonModifiableWorkOrder,acknowledgeWorkOrder}")(load,tmp);
for(const estado of ["E","S","V"])assert.equal(api.isNonModifiableWorkOrder({estado}),estado!=="V");
const wo={trtype:"WO",entities:[{entitytype:"WO_H_CREATE_MODIFY",values:[{valuename:"WOH_PRODUCTCODE",filler:"SKU1"}]}]};
assert.throws(()=>api.readWorkOrderFormula(wo),/CODIGO_FO/);
wo.entities[0].values.push({valuename:"CODIGO_FO",filler:"FO1"});
const formula=api.readWorkOrderFormula(wo);
const valid={codigo_fo:"FO1",estado:"V"},other={codigo_fo:"FO2",estado:"V"},old={codigo_fo:"FO1",estado:"A"};
const failures=[];
for(const [rows,code] of [[[], "2502"],[[other],"2502"],[[old],"2503"],[[old,other],"2503"],[[valid,other],"2508"],[[valid],null]]){
 const client={query:async(sql,args)=>{assert.deepEqual(args,["FO1","SKU1"]);assert.match(sql,/^SELECT/);assert.match(sql,/TRIM\(codeproduit\) = TRIM\(\$2\)/);return {rows}}};
 if(!code)await api.validateWorkOrderFormula(client,formula);
 else await assert.rejects(api.validateWorkOrderFormula(client,formula),error=>{
   assert.equal(error.notificationCode,code);
   failures.push({body:{...wo,messageID:"m1",workOrderNumber:"AOTEST01"},data:wo,error,status:code,failureStage:"active_formula_check"});
   return true;
 });
}
await api.validateWorkOrderFormula(null,api.readWorkOrderFormula({trtype:"WO",entities:[{entitytype:"WO_H_CANCEL"}]}));
const run=orders=>api.handleBatchRequest({body:{orders},path:"/api/work-orders/cancel",get:()=>"mock"},res);
await run([]);assert.equal(res.code,400);
const r=await run([{messageID:"m1",workOrderNumber:"AOTEST01"},{messageID:"m2"}]);assert.equal(res.code,200);assert.deepEqual(r.results.map(v=>v.status),[200,422]);assert(!("response" in r.results[0]));
function checkMessage(row){
 assert.equal(typeof row.mensaje,"string");assert(row.mensaje.trim());
 for(const key of ["message","mensajedetalle","error"])assert(!Object.hasOwn(row,key));
 assert(!("codigomensaje" in row));
}
r.results.forEach(checkMessage);
failRequest=true;
const failed=await run([{messageID:"m3",workOrderNumber:"AOTEST03"}]);
assert.equal(failed.results[0].status,500);checkMessage(failed.results[0]);
const body={messageID:"m1",workOrderNumber:"AOTEST01"};
const missing=await api.acknowledgeWorkOrder(res,{body,error:Object.assign(Error("Falta SKU"),{status:400}),failureStage:"request_validation",status:"2503"});
assert.equal(missing.status,422);checkMessage(missing);assert.equal(sent,undefined);
for(const failure of failures){
 const ok=await api.acknowledgeWorkOrder(res,failure);
 assert.equal(ok.status,200);assert.equal(ok.mensaje,"Mensaje recibido");checkMessage(ok);
 assert.equal(sent.status,failure.status);assert.equal(sent.messageID,"m1");assert.match(sent.messageDetail,/FO/);
}
assert.doesNotMatch(sent.messageDetail,/No validado/i);assert.match(sent.messageDetail,/SKU1.*FO vigente/);
fs.writeFileSync(fixture,JSON.stringify(sent));
}else if(name==="QADBuffer"){
local("dotenv").config();const app=new Function("require","__dirname",src+"\nreturn app")(load,tmp);
const post=(app._router||app.router).stack.find(x=>x.route?.path==="/temporary-revision"&&x.route.methods.post).route.stack.at(-1).handle;
await post({body:JSON.parse(fs.readFileSync(fixture))},res,e=>{throw e});
assert.equal(res.code,201);
fs.copyFileSync(p.join(tmp,"TemporaryRevision.xml"),p.join(shared,"test.xml"));
const route=(app._router||app.router).stack.find(x=>x.route?.path==="/work-order-state").route.stack.at(-1).handle;
const send=()=>route({body:{OT:"AOTEST01A1",state:"L",eventId:"test",datetime:new Date().toISOString()}},res,e=>{throw e});
assert.equal((await send()).action,"created");assert.equal((await send()).action,"duplicate");assert.match(fs.readFileSync(p.join(tmp,"TemporaryRevision.xml"),"utf8"),/<state>L<\/state>/);
}else{
process.env.PHARMA_MONITORING_LOG_PATH=p.join(tmp,"monitoring.log");
process.env.TEMPORARY_REVISION_XML_PATH="../QADBuffer/TemporaryRevision.xml";
process.env.QAD_OT_STATUS_LISTEN="false";
let soap,deleted=false;
const monitor=new Function("require","__dirname","capture",src.replace("const XML_PATH =", "const XML_PATH = "+JSON.stringify(p.join(shared,"test.xml"))+"; //")+"\nauthenticateQad=async()=> 'test'; postQadSoap=async body=>{capture(body);return '<codigo>0</codigo>'};deleteFromQadBuffer=async()=>capture(null);return {processRevision,readRevisions}")(load,dir,v=>{if(v===null)deleted=true;else soap=v});
const [revision]=await monitor.readRevisions();
await monitor.processRevision(revision);
assert.match(soap,/<urn:codigomensaje>2508</);assert.match(soap,/<urn:mensajeid>m1</);assert.match(soap,/FO vigente/);assert(deleted);
const xml=new Function("require","__dirname",src+"\nreturn XML_PATH")(load,dir);assert.equal(xml,p.resolve(dir,"../QADBuffer/TemporaryRevision.xml"));
}
console.log(name,"OK");
}finally{fs.rmSync(tmp,{recursive:true,force:true})}
})().catch(e=>{console.error(e.message);process.exitCode=1});
