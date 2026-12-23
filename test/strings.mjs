// 找出/改写 JS 里含中文的字符串
import fs from 'node:fs';
const CN=/[\u4e00-\u9fff《》（），。：；“”、？！]/;
export function scan(src, {wrap}={}){ let i=0,out='',found=[]; 
 const rec=(stop)=>{ let r='',prev=''; let depth=0;
  while(i<src.length){const c=src[i];
   if(stop&&c==='}'&&depth===0) return r;
   if(c==='{')depth++; if(c==='}')depth--;
   if(src.startsWith('//',i)){const e=src.indexOf('\n',i);const j=e<0?src.length:e;r+=src.slice(i,j);i=j;continue;}
   if(src.startsWith('/*',i)){const j=src.indexOf('*/',i)+2;r+=src.slice(i,j);i=j;continue;}
   if(c==='/'&&(/[(,=:[!&|?{};\n]$/.test(prev)||/(?:return|=>)$/.test(r.trimEnd()))){let j=i+1,cls=false;for(;src[j]!=='/'||cls;j++){if(src[j]==='\\')j++;else if(src[j]==='[')cls=true;else if(src[j]===']')cls=false;}j++;while(/[a-z]/.test(src[j]))j++;r+=src.slice(i,j);i=j;prev='x';continue;}
   if(c==="'"||c==='"'){let j=i+1;while(src[j]!==c){if(src[j]==='\\')j++;j++;}const lit=src.slice(i,j+1);i=j+1;
     if(CN.test(lit)&&/[\u4e00-\u9fff（），。]/.test(lit)){const key=eval(lit);found.push({key,at:i,before:r.slice(-40)});const tagged=/L\($/.test(r);r+=wrap&&!tagged?`L(${lit})`:lit;}else r+=lit;prev='x';continue;}
   if(c==='`'){i++;let quasis=[''],t='`';
     while(src[i]!=='`'){ if(src[i]==='\\'){t+=src.slice(i,i+2);const raw=src[i+1];quasis[quasis.length-1]+=raw==='n'?'\n':raw;i+=2;continue;}
       if(src.startsWith('${',i)){i+=2;const inner=rec(true);i++;t+='${'+inner+'}';quasis.push('');continue;}
       t+=src[i];quasis[quasis.length-1]+=src[i];i++;}
     i++;t+='`'; const key=quasis.map((q,k)=>(k?`{${k-1}}`:'')+q).join('');
     if(/[\u4e00-\u9fff（），。]/.test(quasis.join(''))){found.push({key,at:i,before:r.slice(-40)});r+=(wrap&&!/L$/.test(r)?'L':'')+t;}else r+=t;prev='x';continue;}
   r+=c;if(!/\s/.test(c))prev=c;else if(c==='\n')prev+=''; i++;}
  return r;};
 out=rec(false);return{out,found};}
