const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
};
const json = (data, status=200) => new Response(JSON.stringify(data), {status, headers:{...cors,'Content-Type':'application/json'}});
function safeName(s){return String(s||'track').replace(/[^a-zA-Z0-9._ -]/g,'').slice(0,100)||'track'}
export default {
  async fetch(request, env) {
    if(request.method==='OPTIONS') return new Response(null,{headers:cors});
    const url=new URL(request.url);
    if(url.pathname==='/api/tracks' && request.method==='GET'){
      const listed=await env.MUSIC_BUCKET.list({limit:1000});
      const tracks=listed.objects.map(o=>({id:o.key,title:o.customMetadata?.title||o.key,artist:o.customMetadata?.artist||'Unknown artist',album:o.customMetadata?.album||'',size:o.size,uploaded:o.uploaded}));
      return json({tracks});
    }
    if(url.pathname==='/api/upload' && request.method==='POST'){
      const form=await request.formData();const file=form.get('file');
      if(!file || typeof file==='string') return json({error:'Audio file is required'},400);
      if(file.size>100*1024*1024) return json({error:'Maximum upload size is 100 MB per track'},413);
      const key=`${crypto.randomUUID()}-${safeName(file.name)}`;
      await env.MUSIC_BUCKET.put(key,file.stream(),{httpMetadata:{contentType:file.type||'application/octet-stream'},customMetadata:{title:String(form.get('title')||file.name),artist:String(form.get('artist')||'Unknown artist'),album:String(form.get('album')||'')}});
      return json({ok:true,id:key});
    }
    if(url.pathname.startsWith('/api/media/') && request.method==='GET'){
      const key=decodeURIComponent(url.pathname.slice('/api/media/'.length));const object=await env.MUSIC_BUCKET.get(key);
      if(!object)return json({error:'Track not found'},404);
      const headers=new Headers(cors);object.writeHttpMetadata(headers);headers.set('etag',object.httpEtag);headers.set('Accept-Ranges','bytes');
      const range=request.headers.get('Range');
      if(range){const match=/bytes=(\d*)-(\d*)/.exec(range);if(match){const start=Number(match[1]||0),end=match[2]?Number(match[2]):object.size-1;if(start>=object.size||end<start)return new Response(null,{status:416,headers:{...Object.fromEntries(headers),'Content-Range':`bytes */${object.size}`}});const length=Math.min(end,object.size-1)-start+1;const ranged=await env.MUSIC_BUCKET.get(key,{range:{offset:start,length}});headers.set('Content-Range',`bytes ${start}-${start+length-1}/${object.size}`);headers.set('Content-Length',String(length));return new Response(ranged.body,{status:206,headers});}}
      headers.set('Content-Length',String(object.size));return new Response(object.body,{headers});
    }
    if(url.pathname.startsWith('/api/media/') && request.method==='DELETE'){
      const key=decodeURIComponent(url.pathname.slice('/api/media/'.length));await env.MUSIC_BUCKET.delete(key);return json({ok:true});
    }
    return json({error:'Not found'},404);
  }
};
