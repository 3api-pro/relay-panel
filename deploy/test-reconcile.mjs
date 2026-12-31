import assert from 'node:assert/strict';
import { checkCredits } from './native-reconcile.mjs';
const source={query:async()=>({rows:['ok','missing','conflict','double',''].map(trade_no=>({trade_no,email:'a@example.test',money:'9.99',copies:'1'}))})};
const target={query:async(sql,[amount,email,trade])=>{
  assert.match(sql,/^select/);
  assert.equal(amount,'9.99');
  assert.equal(email,'a@example.test');
  return {rows:trade==='missing'?[]:trade==='double'?[{},{}]:[{consistent:trade==='ok'}]};
}};
assert.deepEqual(await checkCredits(source,target),{paid:5,existing:1,missing:1,conflict:3});
