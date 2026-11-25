'use strict';
// Keep node text in browser typography; graph geometry remains on the canvas.
window.workflowEditorSurface={
 attach(canvas){
  const host=canvas.canvas.parentElement;host.querySelectorAll('.workflow-node-text-layer').forEach(n=>n.remove())
  const layer=document.createElement('div');layer.className='workflow-node-text-layer';layer.setAttribute('aria-hidden','true');host.append(layer)
  const labels=new Map(),draw=canvas.drawFrontCanvas,dispose=canvas.dispose
  const surface={layer,labels,visible:new Set(),next:new Set()}
  canvas.canvas._workflowLabels=surface
  canvas.drawFrontCanvas=function(){
   const result=draw.apply(this,arguments)
   for(const label of surface.visible)if(!surface.next.has(label))label.hidden=true
   const previous=surface.visible
   surface.visible=surface.next
   surface.next=previous
   previous.clear()
   return result
  }
  canvas.dispose=function(){layer.remove();delete this.canvas._workflowLabels;labels.clear();return dispose.apply(this,arguments)}
 },
 text(ctx,node,line,text,x,y){
  const surface=ctx.canvas._workflowLabels;if(!surface){ctx.fillText(text,x,y);return}
  const key=node.id+':'+line;let label=surface.labels.get(key)
  if(!label){label=document.createElement('span');label.style.left='0';label.style.top='0';label.style.lineHeight='1';surface.labels.set(key,label);surface.layer.append(label)}
  const matrix=ctx.getTransform(),font=ctx.font.match(/([\d.]+)px/),size=Number(font&&font[1]||14),scale=Math.abs(matrix.a)
  surface.next.add(label)
  if(label.hidden)label.hidden=false
  if(label.textContent!==text)label.textContent=text
  const position='translate('+(matrix.a*x+matrix.c*y+matrix.e)+'px,'+(matrix.b*x+matrix.d*y+matrix.f-size*scale)+'px)'
  const scaledFont=ctx.font.replace(/[\d.]+px/,(size*scale)+'px')
  const color=ctx.fillStyle
  if(label.workflowPosition!==position){label.style.transform=position;label.workflowPosition=position}
  if(label.workflowFont!==scaledFont){label.style.font=scaledFont;label.style.lineHeight='1';label.workflowFont=scaledFont}
  if(label.workflowColor!==color){label.style.color=color;label.workflowColor=color}
 }
}

document.addEventListener('DOMContentLoaded',()=>{
 const body=document.querySelector('.workflow-editor-body'),panel=document.querySelector('.workflow-parameters');if(!body||!panel)return
 const handle=document.createElement('button');handle.type='button';handle.className='workflow-panel-resizer';handle.setAttribute('aria-label','调整属性面板宽度');handle.setAttribute('aria-description','使用左右方向键调整宽度');body.append(handle)
 const bar=document.createElement('div');bar.className='workflow-panel-dragbar';const title=document.createElement('span');title.textContent='属性面板';bar.append(title)
 const make=(label,path,action)=>{const b=document.createElement('button');b.type='button';b.title=label;b.setAttribute('aria-label',label);b.innerHTML='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6"><path d="'+path+'"/></svg>';b.addEventListener('click',action);bar.append(b);return b}
 const dock=()=>{stop();panel.classList.remove('is-floating');panel.style.removeProperty('left');panel.style.removeProperty('top');panel.style.removeProperty('width');panel.style.removeProperty('height')}
 const close=make('关闭浮动并归位','M5 5l14 14M19 5L5 19',dock);close.className='workflow-panel-float-close';panel.prepend(bar)
 const grip=document.createElement('button');grip.type='button';grip.className='workflow-panel-grip';grip.setAttribute('aria-label','调整属性面板大小');panel.append(grip)
 const boundedWidth=(value,available)=>Math.max(220,Math.min(value,Math.max(220,available-320)))
 const setWidth=value=>body.style.setProperty('--workflow-properties-width',value+'px')
 const MIN_W=220,MIN_H=160,EDGE=8,TOP_EDGE=56
 const place=(left,top,requestedWidth,requestedHeight)=>{
  const width=Math.max(MIN_W,Math.min(requestedWidth,innerWidth-EDGE*2))
  const height=Math.max(MIN_H,Math.min(requestedHeight,innerHeight-TOP_EDGE-EDGE))
  panel.style.width=width+'px';panel.style.height=height+'px'
  panel.style.left=Math.max(EDGE,Math.min(left,innerWidth-width-EDGE))+'px'
  panel.style.top=Math.max(TOP_EDGE,Math.min(top,innerHeight-height-EDGE))+'px'
 }
 const clamp=()=>{
  stop()
  if(!panel.classList.contains('is-floating'))return
  const rect=panel.getBoundingClientRect()
  place(rect.left,rect.top,rect.width,rect.height)
 }
 window.addEventListener('resize',clamp)
 handle.addEventListener('keydown',e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setWidth(boundedWidth(panel.offsetWidth+(e.key==='ArrowLeft'?16:-16),body.clientWidth))}})
 let gesture=null,frame=0
 const update=()=>{
  frame=0
  if(!gesture)return
  const {kind,rect,available,dx,dy}=gesture
  if(kind==='width'){
   const offset=rect.width-boundedWidth(rect.width-dx,available)
   handle.style.transform='translateX('+offset+'px)'
   return
  }
  if(kind==='size'){place(rect.left,rect.top,rect.width+dx,rect.height+dy);return}
  if(!gesture.origin){
   body.classList.add('is-detaching-panel')
   panel.classList.add('is-floating')
   place(rect.left,rect.top,rect.width,rect.height)
   gesture.origin=panel.getBoundingClientRect()
  }
  const origin=gesture.origin
  const x=Math.max(EDGE,Math.min(rect.left+dx,innerWidth-origin.width-EDGE))
  const y=Math.max(TOP_EDGE,Math.min(rect.top+dy,innerHeight-origin.height-EDGE))
  panel.style.transform='translate('+(x-origin.left)+'px,'+(y-origin.top)+'px)'
  gesture.position={x,y}
 }
 const stop=e=>{
  if(!gesture)return
  if(frame)cancelAnimationFrame(frame)
  if(e?.type==='pointerup'){
   gesture.dx=e.clientX-gesture.x;gesture.dy=e.clientY-gesture.y
   if(frame||gesture.origin||gesture.dx||gesture.dy)update()
  }
  if(gesture.kind==='width'){
   handle.style.removeProperty('transform')
   handle.classList.remove('is-dragging')
   if(e?.type==='pointerup'&&gesture.dx)setWidth(boundedWidth(gesture.rect.width-gesture.dx,gesture.available))
  }
  if(gesture.position){
   panel.style.removeProperty('transform')
   const {x,y}=gesture.position
   place(x,y,gesture.origin.width,gesture.origin.height)
  }
  body.classList.remove('is-detaching-panel')
  gesture=null;frame=0
 }
 const start=(e,kind)=>{if(gesture||e.button!==0||(kind==='move'&&e.target.closest('button')))return;e.preventDefault();const rect=panel.getBoundingClientRect();gesture={kind,x:e.clientX,y:e.clientY,rect,available:body.clientWidth,dx:0,dy:0};if(kind==='width')handle.classList.add('is-dragging');e.currentTarget.setPointerCapture(e.pointerId)}
 handle.addEventListener('pointerdown',e=>start(e,'width'));bar.addEventListener('pointerdown',e=>start(e,'move'));grip.addEventListener('pointerdown',e=>start(e,'size'))
 for(const target of [handle,bar,grip]){
  target.addEventListener('pointermove',e=>{
   if(!gesture)return
   gesture.dx=e.clientX-gesture.x;gesture.dy=e.clientY-gesture.y
   if(!frame)frame=requestAnimationFrame(update)
  })
  for(const event of ['pointerup','pointercancel','lostpointercapture'])target.addEventListener(event,stop)
 }
 window.addEventListener('blur',stop);document.addEventListener('keydown',e=>{if(e.key==='Escape'&&gesture){stop();dock()}})
 document.getElementById('panelToggle').addEventListener('click',e=>{if(panel.classList.contains('is-floating')&&!document.getElementById('workflowEditor').classList.contains('hidden')){e.preventDefault();e.stopImmediatePropagation();dock()}},true)
 new MutationObserver(()=>{if(document.getElementById('workflowEditor').classList.contains('hidden'))dock()}).observe(document.getElementById('workflowEditor'),{attributes:true,attributeFilter:['class']})
})
