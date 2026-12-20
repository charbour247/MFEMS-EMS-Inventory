// Run with: node tests/backend-regression.js
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const context = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname,'..','EMS_Inventory_Google_Apps_Script.gs'),'utf8'),context);
function spreadsheet(raw,display=raw) {
  return {getSheetByName:()=>({getDataRange:()=>({getValues:()=>raw,getDisplayValues:()=>display})})};
}
const headers = [' Name ','Pin','role','status'];
const raw = [headers,['Test',12,'Administrator','Active']];
const display = [headers,['Test','0012','Administrator','Active']];
const user = context.readObjects_(spreadsheet(raw,display),'Users',true)[0];
assert.equal(user.pin,'0012');
const exact = context.readObjects_(spreadsheet([headers,['Test','0042','Administrator','Active']]),'Users',true)[0];
assert.equal(exact.pin,'0042');
assert.throws(()=>context.readObjects_({getSheetByName:()=>null},'Users',true),/Missing sheet tab/);
assert.throws(()=>context.readObjects_(spreadsheet([['name']]),'Users',true),/missing headers/);
assert.throws(()=>context.readObjects_(spreadsheet([[...headers,' pin ']]),'Users',true),/duplicate account headers/);
const item = context.readObjects_(spreadsheet([['name','qty'],['Bandage',12]]),'Inventory',false)[0];
assert.equal(item.qty,12);
console.log('Passed: normalized headers, displayed PIN text including leading zeros, missing/duplicate columns, missing tabs, numeric inventory.');

let accountRows, writes, releases;
context.ContentService={MimeType:{JSON:'json'},createTextOutput:text=>({setMimeType:()=>JSON.parse(text)})};
context.LockService={getScriptLock:()=>({waitLock(){},releaseLock(){releases++;}})};
context.SpreadsheetApp={flush(){},openById:()=>({getSheetByName:()=>({
  getDataRange:()=>({getDisplayValues:()=>accountRows}),
  getLastRow:()=>accountRows.length,
  getRange:(row,column,height,width)=>({setNumberFormat:format=>assert.equal(format,'@'),setValues:values=>writes.push({row,column,height,width,values})})
})})};
function change(overrides={},rows){
  accountRows=rows || [headers,['Test','0123','Inventory User','Active'],['Other','9876','Administrator','Active']];
  writes=[];releases=0;
  return context.doPost({postData:{contents:JSON.stringify({sheetId:'test',action:'changePin',currentPin:'0123',newPin:'4567',...overrides})}});
}
assert.equal(change().ok,true);
assert.deepEqual(writes.map(write=>[write.row,write.column,write.height,write.width,String(write.values[0][0])]),[[2,2,1,1,'4567']]);
assert.equal(releases,1);
for(const overrides of [{currentPin:'0000'},{currentPin:'9876',newPin:'0123'},{newPin:'short'},{newPin:'9876'},{currentPin:''}]){
  assert.equal(change(overrides).ok,false);
  assert.equal(writes.length,0);
}
assert.equal(change({},[headers,['Test','0123','Inventory User','Inactive']]).ok,false);
assert.equal(writes.length,0);
assert.equal(releases,1);
assert.equal(change({},[headers,['Test','0123','Inventory User','Active'],['Duplicate','0123','Administrator','Active']]).ok,false);
assert.equal(writes.length,0);
assert.equal(context.doGet({parameter:{action:'changePin'}}).ok,false);
function register(overrides={},rows){
  accountRows=rows || [headers,['Existing','0123','Inventory User','Active']];
  writes=[];releases=0;
  return context.doPost({postData:{contents:JSON.stringify({sheetId:'test',action:'registerUser',name:'New User',pin:'0007',...overrides})}});
}
assert.equal(register().ok,true);
assert.equal(JSON.stringify(writes.map(write=>[write.row,write.column,write.height,write.width,write.values])),JSON.stringify([[3,1,1,4,[['New User','0007','Inventory User','Active']]]]));
assert.equal(releases,1);
assert.equal(register({pin:'0123'}).ok,false);
assert.equal(writes.length,0);
assert.equal(register({pin:'7'}).ok,false);
assert.equal(writes.length,0);
assert.throws(()=>context.validateUserPins_([{pin:'1234'},{pin:'1234'}]),/unique PIN/);
assert.throws(()=>context.validateUserPins_([{pin:'123'}]),/4-digit PIN/);
assert.throws(()=>context.validateUserPins_([{pin:1234}]),/4-digit PIN/);
context.validateUserPins_([{pin:'0123'},{pin:'9876'}]);
console.log('Passed: verified PIN registration and changes, leading-zero identifiers, duplicate/invalid/inactive PIN rejection, single-cell changes, and PIN validation.');
