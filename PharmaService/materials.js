'use strict';
const lengths = {ITEM_ITEMCODE:18, ITEM_PRINCIPALDESCRIPTION:40, ITEM_LARGEDESCRIPTION:250, ITEM_STOCKUNIT:2};
const indicators = ['ITEM_NUMERICNOTEUNIT1','ITEM_NUMERICNOTEUNIT7'];
const notes = [2,3,4,5,6].map(i=>'ITEM_NUMERICNOTE'+i);
const labels = ['Luz Inactinica','Vida útil','Hum min','Hum max','Temp min','Temp max','Sensible a la Humedad'];
const fixed = {ITEM_POTENCY1:'U', ITEM_TYPE:'1', ITEM_VALIDITYUNIT:'M', ITEM_NUMERICNOTE1:'', ITEM_NUMERICNOTE7:''};
labels.forEach((label,i)=>fixed['ITEM_ALPHANUMNOTE'+(i+1)]=label);
const types = {ITEM:'ITEM_CREATE_MODIFY_VALIDATE', ITEM_OBSOLETE:'ITEM_OBSOLETE'};

function parseItem(item,trtype) {
  const entity = item?.entities?.[0];
  const fields = Object.create(null), errors = [];
  const required = trtype==='ITEM' ?
    ['MESSAGE_ID', ...Object.keys(lengths),'ITEM_VALIDITYTIME',...notes,...indicators] :
    ['MESSAGE_ID','ITEM_ITEMCODE'];
  if (!Array.isArray(item?.entities) || item.entities.length!==1 || entity?.entitytype!==types[trtype] ||
      !Array.isArray(entity?.values)) errors.push('Entidad inválida');
  for (const pair of Array.isArray(entity?.values)?entity.values:[]) {
    const key=pair?.valuename, value=pair?.filler;
    if (!required.includes(key) || Object.hasOwn(fields,key)) {
      errors.push('Campo inesperado o repetido '+String(key)); continue;
    }
    fields[key]=typeof value==='string'?value.trim():value;
  }
  for (const key of required) {
    const value=fields[key];
    let valid=typeof value==='string' && value.length>0 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value);
    if (key==='ITEM_VALIDITYTIME') valid=Number.isInteger(value) && value>=0 && value<=9999;
    else if (notes.includes(key)) valid=typeof value==='number' && /^-?\d{1,7}(\.\d{1,3})?$/.test(String(value));
    else if (indicators.includes(key)) valid=['SI','NO'].includes(value);
    else if (lengths[key]) valid=valid && [...value].length<=lengths[key];
    if (!valid) errors.push(key+' ausente o inválido');
  }
  const {MESSAGE_ID:messageID,...data}=fields;
  return {messageID,itemCode:data.ITEM_ITEMCODE,data,errors};
}

function receive(enqueue) {
  return async (req,res)=>{
    const {items,messageID:batchID,trtype}=req.body||{};
    if (typeof trtype!=='string' || !Object.hasOwn(types,trtype) || typeof batchID!=='string' ||
        !batchID.trim() || !Array.isArray(items) || !items.length)
      return res.status(400).json({error:'Se requieren trtype, messageID e items válidos'});
    const results=[], jobs=[], seen=new Set();
    for (const [index,item] of items.entries()) {
      const {messageID,itemCode,data,errors}=parseItem(item,trtype);
      const identity={index,messageID,itemCode};
      if (seen.has(messageID)) errors.push('MESSAGE_ID duplicado');
      if (errors.length) {
        results.push({...identity,status:400,rejected:true,response:{error:errors.join(', ')}});
      } else {
        seen.add(messageID);
        jobs.push({messageID,batchID,itemCode,trtype,data});
        results.push({...identity,status:201,response:{message:'Mensaje recibido',messageID}});
      }
    }
    if (jobs.length) {
      try {
        const conflicts=await enqueue(jobs);
        for (const row of results) if (!row.rejected && conflicts.includes(row.messageID))
          Object.assign(row,{status:409,rejected:true,response:{error:'MESSAGE_ID en uso con otros datos'}});
      } catch {
        return res.status(503).json({error:'No se pudo confirmar la recepción en QADBuffer'});
      }
    }
    return res.status(201).json({status:201,results});
  };
}

function decide(trtype,state) {
  if (state==='S') return '2510';
  if (trtype==='ITEM_OBSOLETE') return state===undefined?'2511':state?'OBSOLETE':'2513';
  return state===undefined?'CREATE':state==='V'?'UPDATE':'2513';
}

function transfer(job,unit,description) {
  const {trtype,data}=job;
  const fields=trtype==='ITEM'?{...data,ITEM_STOCKUNIT:unit,...fixed}:{ITEM_ITEMCODE:job.itemCode};
  const values=Object.entries(fields).map(([valuename,value])=>({valuename,filler:String(value),tip:valuename}));
  return {trtype,description,mode_:'PARTIAL',filler:null,entities:[
    {entitytype:types[trtype],status:'READY',filler:null,values}
  ]};
}
module.exports={receive,decide,transfer,parseItem};
