import fs from 'node:fs'; import { execFileSync } from 'node:child_process';
const chrome='C:/Program Files/Google/Chrome/Application/chrome.exe';
const jobs=[
 ['badge', 60,40, 200,170, 2],
 ['head', 70,215, 450,130, 2],
 ['names', 80,885, 300,120, 2],
 ['nums', 105,582, 100,42, 4],
];
for(const [name,x,y,w,h,s] of jobs){
  const html=`<!doctype html><html><body style="margin:0;background:#444;display:flex;gap:6px;padding:6px">
<div style="width:${w*s}px;height:${h*s}px;overflow:hidden;position:relative"><img src="../trikviz-ad-portrait.png" style="position:absolute;left:${-x*s}px;top:${-y*s}px;width:${1080*s}px;height:${1350*s}px"></div>
<div style="width:${w*s}px;height:${h*s}px;overflow:hidden;position:relative"><img src="render-original.png" style="position:absolute;left:${-x*s}px;top:${-y*s}px;width:${1080*s}px;height:${1350*s}px"></div>
</body></html>`;
  fs.writeFileSync(`zoom-${name}.html`,html);
  execFileSync(chrome,['--headless=new','--disable-gpu','--hide-scrollbars','--force-device-scale-factor=1',`--window-size=${2*w*s+24},${h*s+12}`,`--screenshot=C:/Users/user/Desktop/tri-kluba-main/brand/_tmp/zoom-${name}.png`,`file:///C:/Users/user/Desktop/tri-kluba-main/brand/_tmp/zoom-${name}.html`],{stdio:'ignore'});
}
console.log('ok');
