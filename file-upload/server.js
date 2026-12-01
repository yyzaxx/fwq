import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';

const root=path.dirname(fileURLToPath(import.meta.url));
const uploadDir=process.env.UPLOAD_DIR||path.join(root,'files');
const port=Number(process.env.PORT||7390);
const maxBytes=100*1024*1024;
const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml'};
await fsp.mkdir(uploadDir,{recursive:true,mode:0o700});

class HttpError extends Error{constructor(status,message){super(message);this.status=status;}}
function reply(res,status,data,type='application/json; charset=utf-8',headers={}){
 res.writeHead(status,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'same-origin',...headers});
 res.end(Buffer.isBuffer(data)?data:type.startsWith('application/json')?JSON.stringify(data):data);
}
function safeName(value){
 if(typeof value!=='string'||value!==path.basename(value)||/[\\/]/.test(value))throw new HttpError(400,'文件名无效');
 const name=value.normalize('NFC').replace(/[\x00-\x1f\x7f]/g,'').trim();
 if(!name||['.','..'].includes(name)||name.startsWith('.'))throw new HttpError(400,'文件名无效或不能为空');
 const maxNameBytes=255-25; // 24 hex characters and the separator precede the filename.
 if(Buffer.byteLength(name)<=maxNameBytes)return name;
 const extension=path.extname(name);
 const suffix=Buffer.byteLength(extension)<=32?extension:'';
 const stem=suffix?name.slice(0,-suffix.length):name;
 let shortened='',bytes=Buffer.byteLength(suffix);
 for(const char of stem){
  bytes+=Buffer.byteLength(char);
  if(bytes>maxNameBytes)break;
  shortened+=char;
 }
 return shortened.trimEnd()+suffix;
}
function storedName(id,name){
 if(!/^[a-f0-9]{24}$/.test(id))throw new HttpError(400,'文件编号无效');
 return `${id}-${safeName(name)}`;
}
async function files(){
 const entries=await fsp.readdir(uploadDir,{withFileTypes:true});
 const result=[];
 for(const entry of entries){
  if(!entry.isFile())continue;
  const match=entry.name.match(/^([a-f0-9]{24})-(.+)$/);if(!match)continue;
  const stat=await fsp.stat(path.join(uploadDir,entry.name));
  result.push({id:match[1],name:match[2],size:stat.size,updatedAt:stat.mtime.toISOString(),path:path.join(uploadDir,entry.name)});
 }
 return result.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
}
async function saveUpload(req,id,name){
 const target=storedName(id,name),filename=path.join(uploadDir,target);
 const temp=path.join(uploadDir,`.${id}.${randomBytes(6).toString('hex')}.uploading`);
 let size=0,handle;
 try{
  handle=await fsp.open(temp,'wx',0o600);
  for await(const chunk of req){
   size+=chunk.length;if(size>maxBytes)throw new HttpError(413,'单个文件不能超过100MB');
   await handle.write(chunk);
  }
  if(size===0)throw new HttpError(400,'不能上传空文件');
  await handle.close();handle=null;
  await fsp.rename(temp,filename);
  return {id,name:safeName(name),size,updatedAt:(await fsp.stat(filename)).mtime.toISOString(),path:filename};
 }finally{
  await handle?.close().catch(()=>{});
  await fsp.rm(temp,{force:true});
 }
}

export const server=http.createServer(async(req,res)=>{
 try{
  const url=new URL(req.url,'http://localhost');
  if(['POST','PUT','PATCH','DELETE'].includes(req.method)){
   const origin=req.headers.origin;
   if(origin){let same=false;try{same=new URL(origin).host===req.headers.host;}catch{}if(!same)return reply(res,403,{error:'请从本站操作文件'});}
   if(req.headers['sec-fetch-site']==='cross-site')return reply(res,403,{error:'跨站请求已拒绝'});
  }
  if(url.pathname==='/api/files'&&req.method==='GET')return reply(res,200,{files:await files()});
  if(url.pathname==='/api/files'&&req.method==='POST'){
   const name=safeName(decodeURIComponent(String(req.headers['x-file-name']||'')));
   if(Number(req.headers['content-length'])>maxBytes)return reply(res,413,{error:'单个文件不能超过100MB'});
   const id=randomBytes(12).toString('hex');
   return reply(res,201,{file:await saveUpload(req,id,name)});
  }
  const match=url.pathname.match(/^\/api\/files\/([a-f0-9]{24})(?:\/(download))?$/);
  if(match){
   const id=match[1],download=match[2];
   const list=await files(),file=list.find(x=>x.id===id);
   if(!file)return reply(res,404,{error:'文件不存在或已删除'});
   if(req.method==='DELETE')return reply(res,200,{deleted:true,...await fsp.unlink(file.path).then(()=>({id}))});
   if(req.method==='GET'&&download){
    const filename=path.join(uploadDir,storedName(id,file.name));
    const stat=await fsp.stat(filename);
    res.writeHead(200,{'content-type':'application/octet-stream','content-length':stat.size,'content-disposition':`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,'cache-control':'private, no-store','x-content-type-options':'nosniff'});
    if(req.headers['if-none-match'])return res.end();
    return fs.createReadStream(filename).on('error',()=>res.destroy()).pipe(res);
   }
  }
  if(req.method==='GET'&&['','/','/index.html','/app.js','/styles.css','/favicon.svg'].includes(url.pathname)){
   const name=url.pathname==='/'?'index.html':url.pathname.slice(1);
   return reply(res,200,await fsp.readFile(path.join(root,'public',name)),types[path.extname(name)]||'application/octet-stream',{'content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
  }
  reply(res,404,{error:'页面不存在'});
 }catch(error){reply(res,error.status||400,{error:error.status?error.message:'操作未完成，请稍后重试'});if(!error.status)console.error(error);}
});

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))server.listen(port,'127.0.0.1',()=>console.log(`文件上传已启动：http://127.0.0.1:${port}，保存到 ${uploadDir}`));
