const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {receive,parseItem,decide,transfer}=require('./PharmaService/materials');
const {processJob}=require('./PharmaService/material-worker');
const {poll,check}=require('./PharmaMonitoring/materials');
const batch=require('./ejemplos-materiales/Materiales-alta-actualizacion-v0.6.json');
const baja=require('./ejemplos-materiales/Materiales-baja-v0.5.json');
const res={status(n){this.code=n;return this},json(obj){return obj}};
const job={...parseItem(batch.items[0],'ITEM'),trtype:'ITEM',id:'test',created:Date.now()};
test('Campos, ceros, fijos y baja',()=>{
  assert.deepEqual(job.errors,[]);
  for(let i=0;i<13;i++){
    const item=structuredClone(batch.items[0]);
    item.entities[0].values.splice(i,1);
    assert.equal(parseItem(item,'ITEM').errors.length,1);
  }
  const values=transfer(job,'ui','test').entities[0].values;
  assert.equal(values.length,24);
  const fields=Object.fromEntries(values.map(v=>[v.valuename,v.filler]));
  assert.equal(fields.ITEM_NUMERICNOTE3,'0');
  assert.equal(fields.ITEM_STOCKUNIT,'ui');
  assert.equal(fields.ITEM_VALIDITYTIME,'4');
  assert.equal(fields.ITEM_NUMERICNOTE2,'24');
  assert.equal(fields.ITEM_VALIDITYUNIT,'M');
  assert.equal(fields.MESSAGE_ID,undefined);
  const item=parseItem(baja.items[0],baja.trtype);
  assert.deepEqual(item.errors,[]);
  assert.equal(transfer({...item,trtype:baja.trtype}).entities[0].values.length,1);
});
test('Matriz de estados',()=>{
  const states=[undefined,'V','S','N',null];
  assert.deepEqual(states.map(s=>decide('ITEM',s)),['CREATE','UPDATE','2510','2513','2513']);
  assert.deepEqual(states.map(s=>decide('ITEM_OBSOLETE',s)),['2511','OBSOLETE','2510','OBSOLETE','2513']);
});
test('201 con todos rechazados, 503 si no hay persistencia',async()=>{
  const handler=receive(async()=>{throw Error('offline')});
  const result=await handler({body:{...batch,items:[{},null]}},res);
  assert.equal(res.code,201);
  assert.ok(result.results.every(r=>r.rejected));
  await handler({body:batch},res);
  assert.equal(res.code,503);
});
test('Lote parcial, XML real en carpeta temporal, actualización y entrega',async t=>{
  const dir=fs.mkdtempSync(path.join(require('os').tmpdir(),'mat-test-'));
  const express=require('./QADBuffer/node_modules/express');
  const app=express();
  app.use(express.json());
  require('./QADBuffer/materials').install(app,(_,__,next)=>next(),fn=>fn(),path.join(dir,'items.xml'));
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  await require('events').once(server,'listening');
  const buffer=require('./material-buffer.cjs')('http://127.0.0.1:'+server.address().port+'/temporary-revision',fetch,()=> 'test');
  const input=structuredClone(batch);
  input.items[1].entities[0].values[2].filler=' ';
  const handler=receive(jobs=>buffer('POST',{batchID:input.messageID,jobs}));
  const result=await handler({body:input},res);
  assert.deepEqual(result.results.map(r=>r.status),[201,400]);
  await handler({body:input},res);
  const queue=await buffer('GET',undefined,'queued');
  assert.equal(queue.length,1);
  const [task]=queue;
  const statements=[];
  const client={release(){},async query(sql){
    statements.push(sql);
    return {rows:sql.includes('xfp_articles')?[{state:'V'}]:[]};
  }};
  const deps={buffer,log(){},live:'"live_test"',xsi:'"xsi_test"',timeout:600000,success:['TEST_OK'],
    pool:{connect:async()=>client},units:()=>new Map([['UN',{target:'ui'}]]),
    insert:async(_,data)=>{assert.equal(data.entities[0].values.length,24);return {transferid:'10',entities:[{id:'20'}]}}};
  const changes=await processJob(task,deps);
  assert.equal(changes.operation,'UPDATE');
  assert.equal(statements.at(-1),'COMMIT');
  assert.ok(statements.some(s=>s.includes('"live_test".xfp_articles')));
  await assert.rejects(processJob(task,{...deps,insert:async()=>{throw Error('db')}}));
  assert.equal(statements.at(-1),'ROLLBACK');
  await buffer('PATCH',{id:task.id,from:'queued',changes});
  let status='READY';
  deps.pool.query=async(sql,args)=>{
    assert.ok(sql.includes('"xsi_test".importentities'));
    assert.deepEqual(args,['10','20',task.itemCode]);
    return {rows:[{status,state:'V'}]};
  };
  const sent=[];
  deps.send=async d=>sent.push(d);
  await poll(deps);
  assert.equal(sent.length,0);
  status='ERROR';
  assert.equal((await check({...task,...changes},deps)).code,'2515');
  status='TEST_OK';
  await poll(deps);
  assert.equal(sent[0].status,'2211');
  assert.equal(sent[0].messageID,task.messageID);
  assert.deepEqual(await buffer('GET'),[]);
});
test('SQL de PharmaService y script en esquemas del entorno',async()=>{
  const dir=path.join(__dirname,'PharmaService');
  const local=require('module').createRequire(path.join(dir,'server.js'));
  const source=fs.readFileSync(path.join(dir,'server.js'),'utf8').split('const server = createServer(app);')[0];
  const env={...process.env,OPCENTER_LIVE_SCHEMA:'live_test',OPCENTER_XSI_SCHEMA:'xsi_test'};
  local('dotenv').config({path:path.join(dir,'.env'),processEnv:env});
  const insert=new Function('require','__dirname','process',source+'\nreturn createImportTransfer')(local,dir,{env});
  for(const data of [transfer(job,'ui','alta'),transfer({...job,trtype:'ITEM_OBSOLETE'},null,'baja')]){
    const sql=[];
    const client={async query(q,args){
      sql.push({q,args});
      return {rows:[{max_id:'30',execution_id:'2'}]};
    }};
    const result=await insert(client,data);
    assert.equal(result.transferid,'31');
    assert.equal(sql.filter(s=>s.q.includes('INSERT INTO "xsi_test".importvalues')).length,data.trtype==='ITEM'?24:1);
    assert.ok(sql.some(s=>s.q.includes('"live_test".pck_e2s_scripts_action_create_')));
    assert.equal(result.entities[0].status,'READY');
  }
});

test('Consola: ejemplos editables, Bearer en la URL base y rechazo parcial',async()=>{
  const html=fs.readFileSync(path.join(__dirname,'Consola QAD EBR/index.html'),'utf8');
  const controls=new Map();
  const document={
    getElementById(id){
      if(!controls.has(id)) controls.set(id,{value:id==='base'?'http://localhost:3000':id==='preset'?'create':'',
        addEventListener(type,fn){this[type]=fn;}});
      return controls.get(id);
    },
    querySelectorAll(){return [];}
  };
  const api=new Function('document',html.split('<script>')[1].split('</script>')[0]+';return {controls,isProtectedRequest}')(document);
  const c=api.controls;
  for(const key of ['materials','obsolete','partial']){
    assert.ok(html.includes('value="'+key+'"'));
    c.preset.value=key;
    c.preset.change();
    assert.equal(c.url.value,'http://localhost:3000/api/materials');
    assert.equal(c.method.value,'POST');
    assert.equal(c.headers.value,'Content-Type: application/json');
    assert.ok(api.isProtectedRequest({method:'POST',url:c.url.value}));
    assert.ok(!api.isProtectedRequest({method:'POST',url:'http://localhost:4000/api/materials'}));
    const body=JSON.parse(c.body.value);
    if(key!=='partial') assert.deepEqual(body,key==='materials'?batch:baja);
    else {
      const result=await receive(async()=>[])({body},res);
      assert.deepEqual(result.results.map(r=>r.status),[201,400]);
    }
    c.body.value='{}';
    c.load.click();
    assert.deepEqual(JSON.parse(c.body.value),body);
  }
});
