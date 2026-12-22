'use strict';
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {create}=require('xmlbuilder2');

async function read(file) {
  let xml;
  try {xml=await fs.readFile(file,'utf8');}
  catch(e){if(e.code==='ENOENT') return []; throw e;}
  const root=create(xml).root().node;
  if(root.nodeName!=='Materials') throw Error('XML de materiales inválido');
  return Array.from(root.childNodes).filter(n=>n.nodeType===1).map(n=>JSON.parse(n.textContent));
}

async function save(file,jobs) {
  const root=create().ele('Materials');
  for(const job of jobs) root.ele('Material').txt(JSON.stringify(job));
  await fs.writeFile(file+'.tmp',root.end({prettyPrint:true}),'utf8');
  await fs.rename(file+'.tmp',file);
}

function install(app,auth,lock,file) {
  const route='/materials';
  const handle=fn=>async(req,res,next)=>{
    try {await lock(async()=>{
      const jobs=await read(file);
      const result=fn(jobs,req.body,req.query);
      if(result.write) await save(file,jobs);
      res.status(result.status||200).json(result.body);
    });} catch(e){next(e);}
  };
  app.get(route,auth,handle((jobs,_,query)=>{
    if(query.stage!=='queued') return {body:jobs.filter(j=>j.stage!=='queued')};
    // No decidir otra alta o baja del mismo SKU con el estado LIVE anterior.
    const busy=new Set(jobs.filter(j=>j.stage==='pending').map(j=>j.itemCode));
    const ready=[];
    for(const job of jobs){
      if(job.stage!=='queued'||busy.has(job.itemCode)) continue;
      busy.add(job.itemCode);
      ready.push(job);
    }
    return {body:ready};
  }));
  app.post(route,auth,handle((jobs,{jobs:incoming,batchID})=>{
    if(!Array.isArray(incoming)||!batchID) return {status:400,body:{}};
    const conflicts=[];
    for(const input of incoming){
      const old=jobs.find(j=>j.messageID===input.messageID);
      if(old){
        if(old.trtype!==input.trtype || JSON.stringify(old.data)!==JSON.stringify(input.data))
          conflicts.push(input.messageID);
        continue;
      }
      jobs.push({...input,batchID,id:randomUUID(),stage:'queued',created:Date.now(),attempts:0});
    }
    return {write:true,body:conflicts};
  }));
  app.patch(route,auth,handle((jobs,{id,from,changes})=>{
    const job=jobs.find(j=>j.id===id && j.stage===from);
    if(!job) return {status:409,body:{}};
    Object.assign(job,changes);
    return {write:true,body:{ok:true}};
  }));
  app.delete(route,auth,handle((jobs,{id})=>{
    const index=jobs.findIndex(j=>j.id===id && j.stage==='delivery');
    if(index>=0) jobs.splice(index,1);
    return {write:index>=0,body:{ok:true}};
  }));
}
module.exports={install,read,save};
