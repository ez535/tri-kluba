import fs from 'fs'; import zlib from 'zlib';
export function decode(file){
 const b=fs.readFileSync(file); let p=8, chunks=[], w,h,ct;
 while(p<b.length){const len=b.readUInt32BE(p); const type=b.toString('ascii',p+4,p+8); const data=b.subarray(p+8,p+8+len);
  if(type==='IHDR'){w=data.readUInt32BE(0);h=data.readUInt32BE(4);ct=data[9];}
  if(type==='IDAT')chunks.push(data); p+=12+len;}
 const raw=zlib.inflateSync(Buffer.concat(chunks)); const ch=ct===6?4:ct===2?3:ct===4?2:1; const bpp=ch;
 const stride=w*ch; const out=Buffer.alloc(h*stride); let prev=Buffer.alloc(stride);
 for(let y=0;y<h;y++){const f=raw[y*(stride+1)]; const line=raw.subarray(y*(stride+1)+1,(y+1)*(stride+1)); const cur=Buffer.alloc(stride);
  for(let i=0;i<stride;i++){const a=i>=bpp?cur[i-bpp]:0, bb=prev[i], c=i>=bpp?prev[i-bpp]:0; let v=line[i];
   if(f===1)v+=a; else if(f===2)v+=bb; else if(f===3)v+=(a+bb)>>1; else if(f===4){const pp=a+bb-c;const pa=Math.abs(pp-a),pb=Math.abs(pp-bb),pc=Math.abs(pp-c);v+=(pa<=pb&&pa<=pc)?a:(pb<=pc?bb:c);}
   cur[i]=v&255;}
  cur.copy(out,y*stride); prev=cur;}
 return {w,h,ct,px:(x,y)=>[...out.subarray((y*w+x)*ch,(y*w+x)*ch+ch)]};
}
export const hex=c=>c.map(n=>n.toString(16).padStart(2,'0')).join('');
