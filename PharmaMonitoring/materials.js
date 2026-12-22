'use strict';
const messages={
  '2210':'creado con éxito en eBR','2211':'actualizado con éxito en eBR','2212':'dado de baja con éxito en eBR',
  '2510':'previamente obsoleto en eBR','2511':'inexistente en eBR para baja','2512':'unidad de medida no válida',
  '2513':'estado no permitido en eBR','2514':'error de creación','2515':'error de actualización',
  '2516':'error de baja','2517':'error técnico de importación XSI','3000':'tiempo de procesamiento agotado'
};
async function check(job,{pool,live,xsi,timeout,success}) {
  const expired=Date.now()-job.created>=timeout;
  const {rows}=await pool.query(`SELECT UPPER(TRIM(e.status)) AS status,TRIM(e.errordescription) AS detail,
    TRIM(a.etatart) AS state FROM ${xsi}.importentities e
    LEFT JOIN ${live}.xfp_articles a ON TRIM(a.codeart)=TRIM($3)
    WHERE e.transferid=$1 AND e.id=$2`,[job.transferid,job.entityid,job.itemCode]);
  const row=rows[0];
  if(row?.status==='ERROR'||(expired && row?.status==='RETRY'))
    return {code:{CREATE:'2514',UPDATE:'2515',OBSOLETE:'2516'}[job.operation],detail:row.detail};
  if(rows.length===1 && success.includes(row.status) && row.state===(job.operation==='OBSOLETE'?'S':'V'))
    return {code:{CREATE:'2210',UPDATE:'2211',OBSOLETE:'2212'}[job.operation]};
  return expired?{code:'3000'}:null;
}

async function poll(deps){
  const {buffer,send,log}=deps;
  const jobs=await buffer('GET',undefined,'monitor');
  for(const job of jobs){
    try {
      if(job.stage==='pending'){
        const result=await check(job,deps);
        if(!result) continue;
        const changes={...result,stage:'delivery'};
        await buffer('PATCH',{id:job.id,from:'pending',changes});
        Object.assign(job,changes);
      }
      if(job.stage!=='delivery'||job.attempts>=5) continue;
      const delivery={attemptId:require('node:crypto').randomUUID(),messageID:job.messageID,status:job.code,
        messageDetail:'Material '+job.itemCode+' '+messages[job.code]+(job.detail?' - '+job.detail:'')};
      try {await send(delivery);}
      catch(e){
        await buffer('PATCH',{id:job.id,from:'delivery',changes:{attempts:job.attempts+1,lastError:e.message}});
        throw e;
      }
      await buffer('DELETE',{id:job.id});
      log('material_delivered',{messageID:job.messageID,code:job.code});
    } catch(e){log('material_monitor_error',{messageID:job.messageID,error:e.message});}
  }
}
module.exports={check,poll};
