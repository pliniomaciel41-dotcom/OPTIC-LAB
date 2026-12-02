'use strict';
// Modelo didático: cena RGB linear -> filtro Bayer -> carga -> ADC -> demosaicing.
const W=64,H=40,FULL_WELL=12000,PHOTON_RATE=1800;
const $=id=>document.getElementById(id);
const scene=$('scene'),sensor=$('sensor'),result=$('result'),hist=$('histogram');
const sctx=scene.getContext('2d',{willReadFrequently:true}),mctx=sensor.getContext('2d'),rctx=result.getContext('2d'),hctx=hist.getContext('2d');
const inputs=['light','exposure','qe','bits'].map($);
const names=['Vermelho','Verde','Azul'],letters=['R','G','B'],classes=['red','green','blue'];
const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));
const fmt=(v,digits=0)=>v.toLocaleString('pt-BR',{minimumFractionDigits:digits,maximumFractionDigits:digits});
const toLinear=v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;
const toDisplay=v=>Math.round(255*(v<=0.0031308?12.92*v:1.055*v**(1/2.4)-0.055));
const channel=(x,y)=>y%2===0?(x%2===0?0:1):(x%2===0?1:2);
const photons=new Float64Array(W*H),electrons=new Float64Array(W*H),codes=new Uint16Array(W*H);
let source,selectedX=33,selectedY=14,adcMax=255,photoRequest=0;

// Cena própria: paisagem estilizada, construída em Canvas e reduzida à matriz do sensor.
function sampleScene(){
  const canvas=document.createElement('canvas');canvas.width=640;canvas.height=400;
  const c=canvas.getContext('2d');
  function poly(fill,points){c.fillStyle=fill;c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fill();}
  const sky=c.createLinearGradient(0,0,0,270);sky.addColorStop(0,'#537f99');sky.addColorStop(1,'#e5c4a0');c.fillStyle=sky;c.fillRect(0,0,640,400);
  c.fillStyle='#f7e5b6';c.beginPath();c.arc(470,84,46,0,2*Math.PI);c.fill();
  poly('#9b9c91',[[0,205],[95,117],[174,187],[265,102],[375,218],[472,153],[555,197],[640,130],[640,300],[0,300]]);
  poly('#e1d9c6',[[211,156],[265,102],[326,169],[276,143],[264,158],[251,141]]);
  poly('#637d77',[[0,237],[112,167],[206,235],[302,184],[385,237],[501,190],[640,231],[640,330],[0,330]]);
  poly('#4d6d58',[[0,255],[94,228],[193,261],[302,234],[431,252],[640,220],[640,400],[0,400]]);
  poly('#c4a67a',[[0,330],[170,280],[288,263],[387,267],[640,330],[640,400],[0,400]]);
  poly('#688c91',[[0,340],[152,306],[296,292],[384,280],[470,285],[418,303],[293,337],[224,400],[0,400]]);
  poly('#90aeb1',[[0,354],[159,318],[248,312],[190,325],[92,358],[0,367]]);
  // Casa com telhado vermelho: alvo de cor e detalhes.
  c.fillStyle='#e8cf9d';c.fillRect(405,211,103,71);
  poly('#ad4838',[[391,216],[456,168],[521,216]]);
  c.fillStyle='#463b31';c.fillRect(449,246,20,36);c.fillStyle='#5d8090';c.fillRect(418,229,20,18);c.fillRect(480,229,17,18);
  c.fillStyle='#d8d7b4';c.fillRect(427,229,2,18);c.fillRect(418,237,20,2);
  for(const [x,y,h] of [[45,265,62],[77,267,78],[111,265,48],[555,285,90],[593,280,112],[620,270,70]]){c.fillStyle='#453f30';c.fillRect(x-3,y-12,6,20);poly('#355447',[[x,y-h],[x-h*.28,y],[x+h*.28,y]]);poly('#496b50',[[x,y-h],[x,y],[x-h*.28,y]]);}
  c.fillStyle='#cfc9a3';for(let i=0;i<16;i++){const x=(i*59+17)%640,y=369+(i*13)%30;c.fillRect(x,y,3+(i%4)*2,2);}
  sctx.clearRect(0,0,W,H);sctx.drawImage(canvas,0,0,W,H);readScene();
}
function readScene(){source=sctx.getImageData(0,0,W,H).data;}
function pixelRGB(i,normalized){const ch=channel(i%W,Math.floor(i/W));const v=toDisplay(normalized);return [ch===0?v:0,ch===1?v:0,ch===2?v:0];}
function update(){
  const light=Number($('light').value),time=Number($('exposure').value),qe=Number($('qe').value)/100,bits=Number($('bits').value);
  adcMax=2**bits-1;
  $('lightVal').textContent=light+'%';$('exposureVal').textContent=time+' ms';$('qeVal').textContent=Math.round(qe*100)+'%';
  const mosaic=mctx.createImageData(W,H),out=rctx.createImageData(W,H);
  let saturated=0;
  const bins=new Uint32Array(32);
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){
    const i=y*W+x,ch=channel(x,y);
    const incoming=toLinear(source[4*i+ch]/255)*PHOTON_RATE*time*light/100;
    photons[i]=incoming;
    const collected=incoming*qe;
    if(collected>=FULL_WELL)saturated++;
    electrons[i]=Math.min(FULL_WELL,collected);
    codes[i]=Math.round(electrons[i]/FULL_WELL*adcMax);
    bins[Math.min(31,Math.floor(codes[i]/adcMax*32))]++;
    const rgb=pixelRGB(i,codes[i]/adcMax);mosaic.data.set([...rgb,255],4*i);
  }
  // Interpolação local: para cada componente não medida, média dos vizinhos da mesma cor.
  // No interior da matriz RGGB, a vizinhança 3×3 contém as amostras necessárias.
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){
    const i=y*W+x,own=channel(x,y);
    for(let ch=0;ch<3;ch++){
      let v;
      if(ch===own)v=codes[i]/adcMax;
      else{
        let sum=0,count=0;
        for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
          const nx=x+dx,ny=y+dy;
          if(nx>=0&&nx<W&&ny>=0&&ny<H&&channel(nx,ny)===ch){sum+=codes[ny*W+nx];count++;}
        }
        v=count?sum/count/adcMax:0;
      }
      out.data[i*4+ch]=toDisplay(clamp(v,0,1));
    }out.data[i*4+3]=255;
  }
  mctx.putImageData(mosaic,0,0);rctx.putImageData(out,0,0);
  const sat=saturated/(W*H)*100;
  $('saturation').textContent=fmt(sat,1)+'%';$('saturationBar').style.width=sat+'%';
  $('exposureHint').textContent=sat>0?'Alguns fotossítios atingiram sua capacidade máxima. Neles, mais luz não produz um sinal maior.':electrons.every(v=>v<1200)?'Pouca carga coletada. A imagem tende a ficar escura neste modelo sem ganho.':'Nenhum fotossítio atingiu o limite de carga.';
  drawHistogram(bins);inspect();
}
function drawHistogram(bins){
  const w=hist.width,h=hist.height;hctx.clearRect(0,0,w,h);
  hctx.strokeStyle='#d5d8cd';hctx.lineWidth=1;
  for(let k=0;k<4;k++){const y=8+k*(h-10)/3;hctx.beginPath();hctx.moveTo(0,y);hctx.lineTo(w,y);hctx.stroke();}
  const peak=Math.max(...bins,1),bw=w/bins.length;
  for(let i=0;i<bins.length;i++){const bh=bins[i]/peak*(h-9);hctx.fillStyle=i===31?'#b94b27':'#547967';hctx.fillRect(i*bw+1,h-bh,bw-2,bh);}
}
function inspect(){
  const x=selectedX,y=selectedY,i=y*W+x,ch=channel(x,y);
  $('marker').style.left=x/W*100+'%';$('marker').style.top=y/H*100+'%';
  $('coordinate').textContent=`COL ${String(x+1).padStart(2,'0')} / LIN ${String(y+1).padStart(2,'0')}`;
  $('filterDot').className='legend-dot '+classes[ch];$('filterLabel').textContent='Filtro '+names[ch].toLowerCase();
  $('photons').textContent=fmt(photons[i]);$('electrons').textContent=fmt(electrons[i]);$('voltage').textContent=fmt(electrons[i]/FULL_WELL,3)+' V';
  $('digital').textContent=fmt(codes[i])+' / '+fmt(adcMax);$('binary').textContent=codes[i].toString(2).padStart(Number($('bits').value),'0')+'₂';
  const grid=$('neighborhood');grid.replaceChildren();
  for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++){
    const nx=x+dx,ny=y+dy,cell=document.createElement('div');cell.className='sample-pixel';
    if(nx>=0&&nx<W&&ny>=0&&ny<H){const j=ny*W+nx,cc=channel(nx,ny);cell.style.backgroundColor=`rgb(${pixelRGB(j,codes[j]/adcMax).join(',')})`;cell.textContent=letters[cc];cell.title=`Filtro ${names[cc]} · código ${codes[j]}`;}
    if(dx===0&&dy===0)cell.classList.add('selected');grid.append(cell);
  }
}
function selectPixel(x,y){selectedX=clamp(x,0,W-1);selectedY=clamp(y,0,H-1);inspect();}
sensor.addEventListener('click',ev=>{const b=sensor.getBoundingClientRect();selectPixel(Math.floor((ev.clientX-b.left)/b.width*W),Math.floor((ev.clientY-b.top)/b.height*H));});
sensor.addEventListener('keydown',ev=>{const moves={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};if(moves[ev.key]){ev.preventDefault();const [dx,dy]=moves[ev.key];selectPixel(selectedX+dx,selectedY+dy);}});
const presets={dark:[15,4,60,8],normal:[100,10,60,8],bright:[190,35,60,8],lowbits:[100,10,60,4]};
const presetButtons=[...document.querySelectorAll('[data-preset]')];
function applyPreset(name){inputs.forEach((el,i)=>el.value=presets[name][i]);presetButtons.forEach(b=>{const active=b.dataset.preset===name;b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));});update();}
inputs.forEach(input=>input.addEventListener('input',()=>{presetButtons.forEach(b=>{b.classList.remove('active');b.setAttribute('aria-pressed','false');});update();}));
presetButtons.forEach(b=>b.addEventListener('click',()=>applyPreset(b.dataset.preset)));
$('reset').addEventListener('click',()=>{selectedX=33;selectedY=14;applyPreset('normal');});
$('sample').addEventListener('click',()=>{photoRequest++;$('photo').value='';$('uploadStatus').textContent='';sampleScene();update();});
$('photo').addEventListener('change',async ev=>{
  const file=ev.target.files[0];if(!file)return;const request=++photoRequest;
  const url=URL.createObjectURL(file);const img=new Image();
  try{img.src=url;await img.decode();if(request!==photoRequest)return;
    // Enquadra a imagem sem deformação e sem enviar a foto pela internet.
    const scale=Math.max(W/img.naturalWidth,H/img.naturalHeight),dw=img.naturalWidth*scale,dh=img.naturalHeight*scale;
    sctx.fillStyle='#000';sctx.fillRect(0,0,W,H);sctx.drawImage(img,(W-dw)/2,(H-dh)/2,dw,dh);readScene();$('uploadStatus').textContent='Foto local carregada e reduzida a 64 × 40.';update();
  }catch(e){if(request===photoRequest)$('uploadStatus').textContent='Não foi possível abrir a imagem. Experimente JPG ou PNG.';}finally{URL.revokeObjectURL(url);}
});
$('fullscreen').addEventListener('click',async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen();}catch(e){$('uploadStatus').textContent='Tela cheia indisponível neste navegador. Use o modo de tela cheia do próprio navegador.';}});
if(!document.documentElement.requestFullscreen)$('fullscreen').hidden=true;
sampleScene();applyPreset('normal');
