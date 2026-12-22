import fs from 'node:fs'; import { execFileSync } from 'node:child_process';
const chrome='C:/Program Files/Google/Chrome/Application/chrome.exe';
const jobs=[
 ['num8', 110,585, 90,38, 8],
 ['name4', 90,890, 190,100, 4],
 ['foot4', 70,1195, 200,90, 4],
];
for(const [name,x,y,w,h,s] of jobs){
  const html=`<!doctype html><html><body style="margin:0;background:#444"><div style="width:${w*s}px;height:${h*s}px;overflow:hidden;position:relative"><img src="../trikviz-ad-portrait.png" style="position:absolute;left:${-x*s}px;top:${-y*s}px;width:${1080*s}px;height:${1350*s}px"></div></body></html>`;
  fs.writeFileSync(`z2-${name}.html`,html);
  execFileSync(chrome,['--headless=new','--disable-gpu','--hide-scrollbars','--force-device-scale-factor=1',`--window-size=${w*s},${h*s}`,`--screenshot=C:/Users/user/Desktop/tri-kluba-main/brand/_tmp/z2-${name}.png`,`file:///C:/Users/user/Desktop/tri-kluba-main/brand/_tmp/z2-${name}.html`],{stdio:'ignore'});
}
console.log('ok');
