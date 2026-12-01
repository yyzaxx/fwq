const $=s=>document.querySelector(s);
let allFiles=[],search='',uploading=false,toastTimer,currentPath='';
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const size=n=>n<1024?`${n} B`:n<1024**2?`${(n/1024).toFixed(1)} KB`:n<1024**3?`${(n/1024**2).toFixed(1)} MB`:`${(n/1024**3).toFixed(1)} GB`;
const date=s=>new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(s));
function toast(text){$('#toast').textContent=text;$('#toast').classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').classList.remove('show'),2600);}
function extension(name){const parts=name.split('.');return parts.length>1?parts.pop().slice(0,5):'FILE';}
function render(){
 const query=search.toLowerCase(),files=allFiles.filter(f=>f.name.toLowerCase().includes(query));
 $('#count').textContent=allFiles.length;
 $('#files').innerHTML=files.map(f=>`<article class="file" data-id="${f.id}"><div class="file-icon">${esc(extension(f.name))}</div><div class="file-main"><div class="file-name" title="${esc(f.name)}">${esc(f.name)}</div><div class="file-meta">${size(f.size)} · ${date(f.updatedAt)}</div></div><div class="file-actions"><button class="action path" data-action="path">复制路径</button><a class="action" href="/api/files/${f.id}/download" download>下载</a><button class="action delete" data-action="delete">删除</button></div></article>`).join('');
 $('#empty').hidden=files.length>0;
 if(!files.length)$('#empty h3').textContent=allFiles.length?'没有匹配的文件':'还没有上传文件';
}
async function load(){try{const r=await fetch('/api/files');const d=await r.json();if(!r.ok)throw Error(d.error);allFiles=d.files;render();}catch(e){toast(e.message||'读取文件失败');}}
function upload(file,onProgress){return new Promise((resolve,reject)=>{
 const xhr=new XMLHttpRequest();xhr.open('POST','/api/files');xhr.setRequestHeader('x-file-name',encodeURIComponent(file.name));xhr.setRequestHeader('content-type','application/octet-stream');
 xhr.upload.onprogress=e=>{if(e.lengthComputable)onProgress(Math.round(e.loaded/e.total*100));};
 xhr.onload=()=>{let d={};try{d=JSON.parse(xhr.responseText);}catch{}if(xhr.status>=200&&xhr.status<300)resolve(d.file);else reject(Error(d.error||'上传失败'));};
 xhr.onerror=()=>reject(Error('网络中断，请重新上传'));xhr.onabort=()=>reject(Error('上传已取消'));xhr.send(file);
});}
async function addFiles(list){
 const files=[...list];if(!files.length||uploading)return;
 if(files.length>20){toast('每次最多上传20个文件');return;}
 if(files.some(f=>f.size>100*1024*1024)){$('#error').textContent='单个文件不能超过100MB';return;}
 if(files.some(f=>!f.size)){$('#error').textContent='不能上传空文件';return;}
 uploading=true;$('#error').textContent='';$('#upload-progress').hidden=false;$('#choose').disabled=true;
 const uploaded=[];
 try{
  for(let i=0;i<files.length;i++){
   $('#progress-label').textContent=`正在上传 ${i+1} / ${files.length}：${files[i].name}`;$('#progress-bar').style.width='0';$('#progress-percent').textContent='0%';
   const file=await upload(files[i],p=>{$('#progress-bar').style.width=p+'%';$('#progress-percent').textContent=p+'%';});uploaded.push(file);
  }
 }catch(e){$('#error').textContent=e.message;}
 finally{
  uploading=false;$('#upload-progress').hidden=true;$('#choose').disabled=false;$('#file-input').value='';
  if(uploaded.length){
   allFiles=[...uploaded.reverse(),...allFiles];render();toast(`已上传 ${uploaded.length} 个文件`);
   if(uploaded.length===files.length)showPath(uploaded[0]);
  }
 }
}
function showPath(file){currentPath=file.path;$('#file-path').value=file.path;$('#path-dialog').showModal();}
async function copy(){
 let copied=false;
 if(navigator.clipboard?.writeText){
  try{await navigator.clipboard.writeText(currentPath);copied=true;}catch{}
 }
 if(!copied){
  const field=$('#file-path');
  field.focus();
  field.select();
  field.setSelectionRange(0,field.value.length);
  try{copied=document.execCommand('copy');}catch{}
 }
 if(copied){toast('路径已复制，可粘贴到群聊');$('#path-dialog').close();}
 else toast('请长按路径，或按 Ctrl+C 复制');
}
$('#choose').onclick=()=>$('#file-input').click();
$('#dropzone').addEventListener('click',e=>{if(e.target.id!=='choose')$('#file-input').click();});
$('#dropzone').addEventListener('keydown',e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();$('#file-input').click();}});
$('#file-input').onchange=e=>addFiles(e.target.files);
$('#dropzone').addEventListener('dragover',e=>{e.preventDefault();$('#dropzone').classList.add('dragging');});
$('#dropzone').addEventListener('dragleave',()=>$('#dropzone').classList.remove('dragging'));
$('#dropzone').addEventListener('drop',e=>{e.preventDefault();$('#dropzone').classList.remove('dragging');addFiles(e.dataTransfer.files);});
$('#search').oninput=e=>{search=e.target.value;render();};
$('#files').addEventListener('click',async e=>{
 const button=e.target.closest('button[data-action]');if(!button)return;
 const file=allFiles.find(f=>f.id===button.closest('.file').dataset.id);if(!file)return;
 if(button.dataset.action==='path')return showPath(file);
 if(!confirm(`删除文件“${file.name}”？群聊中的路径也将失效。`))return;
 button.disabled=true;try{const r=await fetch('/api/files/'+file.id,{method:'DELETE'});const d=await r.json();if(!r.ok)throw Error(d.error);allFiles=allFiles.filter(f=>f.id!==file.id);render();toast('文件已删除');}catch(e){toast(e.message);button.disabled=false;}
});
$('#close-path').onclick=()=>$('#path-dialog').close();$('#copy-path').onclick=copy;
$('#path-dialog').addEventListener('click',e=>{if(e.target===$('#path-dialog'))$('#path-dialog').close();});
load();
