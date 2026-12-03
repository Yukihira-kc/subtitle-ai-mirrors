'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('確定した文字だけが光り、F12、手修正、選択中、IMEに追従して消灯する', () => {
  let now = 100, nextFrame, expire;
  const document = Object.assign(new EventTarget(), {
    createElement: () => ({style:{}}),
    createDocumentFragment: () => ({nodes:[], append(value){this.nodes.push(value);}}),
  });
  const env = {window:{},document,performance:{now:()=>now},
    ResizeObserver: class {observe(){}},
    requestAnimationFrame(callback){nextFrame=callback;return 1;},
    setTimeout(callback){expire=callback;return 1;},clearTimeout(){}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/azure-final-flash.js'),'utf8'),env);
  const editor=Object.assign(new EventTarget(),{value:'送信手入力確定',selectionStart:0,selectionEnd:0});
  const ink={hidden:true,style:{},nodes:[],replaceChildren(fragment){this.nodes=fragment?.nodes||[];}};
  const confirmed=Array.from({length:4},()=>({})),interim=confirmed.map(()=>({}));
  const draft={composing:false,marks:[interim[0],interim[1],null,null,null,interim[2],confirmed[3]]};
  const flash=new env.window.AzureFinalFlash(editor,ink,()=>draft);
  function painted(){nextFrame();return ink.hidden?'':ink.nodes.map(node=>node.textContent||'').join('');}
  flash.confirm('送信確定',confirmed,interim);
  assert.equal(painted(),'送信確定');
  editor.value='手入力確定';draft.marks.splice(0,2);flash.refresh();
  assert.equal(painted(),'確定');
  editor.value='手入力訂定';flash.refresh();
  assert.equal(painted(),'定');
  editor.selectionStart=4;editor.selectionEnd=5;flash.refresh();
  assert.equal(painted(),'');
  editor.selectionStart=5;draft.composing=true;flash.refresh();
  assert.equal(painted(),'');
  draft.composing=false;flash.refresh();
  assert.equal(painted(),'定');
  now+=1200;expire();
  assert.equal(ink.hidden,true);
  assert.deepEqual([editor.value,editor.selectionStart,editor.selectionEnd],['手入力訂定',5,5]);
});
