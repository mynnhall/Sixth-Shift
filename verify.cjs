'use strict';
// Node 22. Use --send only after confirming the configured provider and test recipients.
const crypto = require('node:crypto');
const live = process.argv.includes('--live');
const url = live ? 'https://sixth-shift.onrender.com' : 'http://127.0.0.1:35780';
async function test(){
  const response = await fetch(url+'/health',{signal:AbortSignal.timeout(85000),redirect:'error'});
  if(response.status!==200) throw Error('Unexpected /health HTTP '+response.status);
  const h=await response.json();
  if(h.service!=='sixth-shift-rooms'||h.v!==1) throw Error('Unexpected service or protocol');
  console.log('Room service v1 ready. Mail configured =', h.feedback);
  if(!process.argv.includes('--send'))return;
  if(!h.feedback)throw Error('Email disabled, check server environment');
  const id=crypto.randomBytes(8).toString('hex');
  const body=JSON.stringify({id,kind:'Other',text:'Sixth Shift 0.11.1.gpt delivery test '+id+'. No action required.',about:{Version:'0.11.1.gpt'}});
  const r=await fetch(url+'/feedback',{method:'POST',body,headers:{'content-type':'application/json'},redirect:'error',signal:AbortSignal.timeout(30000)});
  if(r.status!==200)throw Error('Feedback HTTP '+r.status);
  const receipt=await r.json();
  if(receipt.ok!==true||!['again','sent'].includes(receipt.why))throw Error('No provider receipt');
  console.log('Provider accepted message',id,'Check both inboxes for delivery.');
}
test().catch(e=>{console.error(e.message);process.exitCode=1});
