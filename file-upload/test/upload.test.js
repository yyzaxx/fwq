import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

async function fixture(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'file-upload-test-'));
 process.env.UPLOAD_DIR=path.join(root,'uploads');
 const {server}=await import(`../server.js?test=${Date.now()}-${Math.random()}`);
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 return {root,server,base:`http://127.0.0.1:${server.address().port}`};
}
async function close(f){await new Promise(resolve=>f.server.close(resolve));await fs.rm(f.root,{recursive:true,force:true});}

test('上传、列表、下载、中文文件名和删除',async()=>{
 const f=await fixture();
 try{
  const body=Buffer.from('PDF upload test');
  let r=await fetch(f.base+'/api/files',{method:'POST',headers:{'x-file-name':encodeURIComponent('产品 说明.pdf'),'content-type':'application/octet-stream'},body});
  assert.equal(r.status,201);const created=(await r.json()).file;assert.equal(created.name,'产品 说明.pdf');assert.ok(created.path.startsWith(process.env.UPLOAD_DIR));
  assert.equal((await fs.readFile(created.path)).toString(),body.toString());
  r=await fetch(f.base+'/api/files');assert.equal((await r.json()).files.length,1);
  r=await fetch(f.base+`/api/files/${created.id}/download`);assert.equal(r.status,200);assert.equal(Buffer.from(await r.arrayBuffer()).toString(),body.toString());
  r=await fetch(f.base+'/api/files/'+created.id,{method:'DELETE'});assert.equal(r.status,200);await assert.rejects(fs.access(created.path));
 }finally{await close(f);}
});

test('拒绝路径穿越、隐藏文件、空文件和超大声明',async()=>{
 const f=await fixture();
 try{
  for(const name of ['../escape.txt','.env','..']){
   const r=await fetch(f.base+'/api/files',{method:'POST',headers:{'x-file-name':encodeURIComponent(name)},body:'bad'});assert.equal(r.status,400);
  }
  let r=await fetch(f.base+'/api/files',{method:'POST',headers:{'x-file-name':'empty.txt'},body:Buffer.alloc(0)});assert.equal(r.status,400);
  const status=await new Promise((resolve,reject)=>{
   const request=http.request(f.base+'/api/files',{method:'POST',headers:{'x-file-name':'large.zip','content-length':String(101*1024*1024)}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode));});
   request.on('error',reject);request.end();
  });assert.equal(status,413);
  const entries=await fs.readdir(process.env.UPLOAD_DIR);assert.equal(entries.filter(x=>!x.startsWith('.')).length,0);
 }finally{await close(f);}
});

test('跨站写入被拒绝，同站上传正常，不存在文件返回404',async()=>{
 const f=await fixture();
 try{
  let r=await fetch(f.base+'/api/files',{method:'POST',headers:{'x-file-name':'test.txt','origin':'https://evil.example'},body:'bad'});assert.equal(r.status,403);
  r=await fetch(f.base+'/api/files/aaaaaaaaaaaaaaaaaaaaaaaa/download');assert.equal(r.status,404);
  r=await fetch(f.base+'/api/files',{method:'POST',headers:{'x-file-name':'test.txt','origin':f.base},body:'ok'});assert.equal(r.status,201);
 }finally{await close(f);}
});
