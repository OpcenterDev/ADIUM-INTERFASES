'use strict';
module.exports=function buffer(base,fetchWithTls,authorization){
  return async function request(method,body,stage=''){
    const url=new URL('materials',base);
    if(stage) url.searchParams.set('stage',stage);
    const response=await fetchWithTls(url.href,{
      method,signal:AbortSignal.timeout(10000),
      headers:{authorization:authorization(),'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body)
    });
    if(!response.ok) throw Error('QADBuffer materiales HTTP '+response.status);
    return response.json();
  };
};
