'use strict';
const {decide,transfer}=require('./materials');

async function processJob(job,{pool,live,xsi,units,insert}) {
  const unit=job.trtype==='ITEM'?units().get(job.data.ITEM_STOCKUNIT.toUpperCase())?.target?.trim():null;
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[job.id]);
    // El identificador estable permite recuperar un COMMIT si falló el PATCH del buffer.
    const descriptions=['CREATE','UPDATE','OBSOLETE'].map(action=>action+' '+job.itemCode+' '+job.id);
    const prior=await client.query(`SELECT t.description,t.id::text AS transferid,e.id::text AS entityid
      FROM ${xsi}.importtransfers t JOIN ${xsi}.importentities e ON e.transferid=t.id
      WHERE t.description=ANY($1::text[]) AND t.trtype=$2`,[descriptions,job.trtype]);
    let outcome;
    if(prior.rows.length){
      const {description,transferid,entityid}=prior.rows[0];
      outcome={stage:'pending',operation:description.split(' ')[0],transferid,entityid};
    } else if(job.trtype==='ITEM' && !unit) {
      outcome={stage:'delivery',code:'2512'};
    } else {
      const {rows}=await client.query(`SELECT TRIM(etatart) AS state FROM ${live}.xfp_articles
        WHERE TRIM(codeart)=TRIM($1)`,[job.itemCode]);
      const operation=rows.length>1?'2513':decide(job.trtype,rows[0]?.state);
      if(/^25/.test(operation)) outcome={stage:'delivery',code:operation};
      else {
        const description=operation+' '+job.itemCode+' '+job.id;
        const result=await insert(client,transfer(job,unit,description));
        outcome={stage:'pending',operation,transferid:result.transferid,entityid:result.entities[0].id};
      }
    }
    await client.query('COMMIT');
    return outcome;
  } catch(e) {
    await client.query('ROLLBACK').catch(()=>{});
    throw e;
  } finally {client.release();}
}

function start(deps){
  const {buffer,log}=deps;
  async function poll(){
    try {
      const jobs=await buffer('GET',undefined,'queued');
      for(const job of jobs){
        let changes;
        try {changes=await processJob(job,deps);}
        catch(e){
          log('material_error',{messageID:job.messageID,error:e.message});
          const attempts=job.attempts+1;
          changes=attempts>=5?{stage:'delivery',code:'2517',attempts:0}:{attempts};
        }
        if(changes.stage) changes.attempts=0;
        await buffer('PATCH',{id:job.id,from:'queued',changes});
        log('material_processed',{messageID:job.messageID,...changes});
      }
    } catch(e){log('materials_queue_error',{error:e.message});}
    finally {setTimeout(poll,5000).unref();}
  }
  void poll();
}
module.exports={processJob,start};
