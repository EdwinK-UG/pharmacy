/* Local, dependency-free branding. Use safeBrandTokens() after deriveBrandTokens(). */
function safeBrandTokens(raw) {
 if (!/^#[0-9a-f]{6}$/i.test(raw)) throw new TypeError('Brand must be #rrggbb');
 const rgb=h=>h.slice(1).match(/../g).map(x=>parseInt(x,16));
 const hex=a=>'#'+a.map(x=>Math.round(x).toString(16).padStart(2,'0')).join('');
 const mix=(a,b,t)=>hex(rgb(a).map((x,i)=>x+(rgb(b)[i]-x)*t));
 const lum=h=>rgb(h).map(x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4}).reduce((s,x,i)=>s+x*[.2126,.7152,.0722][i],0);
 const contrast=(a,b)=>(Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05);
 const adjust=(a,toward,on,min)=>{for(let n=0;n<=1000;n++){let c=mix(a,toward,n/1000);if(contrast(c,on)>=min)return c;}return toward;};
 const b700=adjust(raw,'#000000','#ffffff',6);
 const b800=adjust(b700,'#000000','#ffffff',7.5);
 const b900=adjust(b800,'#000000','#ffffff',10);
 const b200=adjust(mix(raw,'#ffffff',.62),'#ffffff','#304c3b',7);
 const b50=mix(raw,'#ffffff',.94), b100=mix(raw,'#ffffff',.86);
 const dsoft=mix(raw,'#14281e',.90);
 // Both gradient stops and white text are safe, independently of the chosen hue.
 return {'--brand-primary':raw,'--brand-primary-rgb':rgb(raw).join(' '),
 '--brand-primary-50':b50,'--brand-primary-100':b100,'--brand-primary-200':b200,
 '--brand-primary-700':b700,'--brand-primary-800':b800,'--brand-primary-900':b900,
 '--brand-secondary':b800,'--brand-secondary-rgb':rgb(b800).join(' '),
 '--brand-selected-dark':dsoft,'--brand-on-primary':'#ffffff'};
}
function applySafeBrand(raw,root=document.documentElement) {
 Object.entries(safeBrandTokens(raw)).forEach(([k,v])=>root.style.setProperty(k,v));
}
if(typeof module!=='undefined') module.exports={safeBrandTokens};
