import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
export const folder = resolve('.test-data')
mkdirSync(folder, { recursive: true })
export function sample() {
  const file = resolve(folder, 'sample.mp4')
  if (!existsSync(file))
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-t',
      '22',
      '-c:v',
      'libx264',
      '-threads',
      '4',
      '-preset',
      'veryfast',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-sc_threshold',
      '0',
      '-c:a',
      'aac',
      '-movflags',
      '+frag_keyframe+empty_moov+default_base_moof',
      file,
    ])
  return readFileSync(file)
}
export function sampleLow() {
  const file = resolve(folder, 'sample-low.mp4')
  if (!existsSync(file))
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-t',
      '10',
      '-c:v',
      'libx264',
      '-threads',
      '4',
      '-preset',
      'veryfast',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-sc_threshold',
      '0',
      '-c:a',
      'aac',
      '-movflags',
      '+frag_keyframe+empty_moov+default_base_moof',
      file,
    ])
  return readFileSync(file)
}
export function fragments(bytes) {
  const slices = []
  let start = 0
  for (let n = 0; n + 8 <= bytes.length; ) {
    const len = bytes.readUInt32BE(n)
    if (len < 8) throw Error('Unexpected box')
    if (['moof', 'mfra'].includes(bytes.toString('ascii', n + 4, n + 8))) {
      slices.push(bytes.buffer.slice(bytes.byteOffset + start, bytes.byteOffset + n))
      start = n
    }
    n += len
  }
  return slices
}
export const html = `<!doctype html><style>
body{margin:0;background:#282833;color:white}.video-player{position:relative;width:800px;height:450px}
video{width:100%;height:100%}</style><div class="video-player" data-a-target="video-player">
<video muted autoplay playsinline></video></div><div data-a-target="stream-title">Generated test</div>
<div data-a-target="stream-game-link">Test pattern</div><input aria-label="Chat">
<script>
async function start(){
 const v=document.querySelector('video')
 if(location.pathname==='/worker'){
   const w=new Worker(URL.createObjectURL(new Blob(['('+function(){
     const media=new MediaSource()
     self.postMessage({handle:media.handle},[media.handle])
     media.onsourceopen=async()=>{
       const buf=media.addSourceBuffer('video/mp4; codecs="avc1.64001E, mp4a.40.2"')
       const data=await (await fetch('https://www.twitch.tv/sample.mp4')).arrayBuffer()
       buf.appendBuffer(data)
     }
   }.toString()+')()'],{type:'text/javascript'})))
   w.onmessage=event=>{if(event.data.handle)v.srcObject=event.data.handle}
   return
 }
 if(location.pathname==='/encoded'){
   v.src=URL.createObjectURL(await (await fetch('/sample.mp4')).blob())
   return
 }
 const media=new MediaSource()
 v.src=URL.createObjectURL(media)
 await new Promise(r=>media.onsourceopen=r)
 const buf=media.addSourceBuffer('video/mp4; codecs="avc1.64001E, mp4a.40.2"')
 const bytes=await (await fetch('/sample.mp4')).arrayBuffer()
 const view=new DataView(bytes)
 const chunks=[]
 let start=0
 for(let n=0;n<bytes.byteLength;n+=view.getUint32(n)){
   const type=String.fromCharCode(...new Uint8Array(bytes,n+4,4))
   if(type==='moof'||type==='mfra'){chunks.push(bytes.slice(start,n));start=n}
 }
 const feed=()=>{
   if(!buf.updating&&chunks.length&&(!buf.buffered.length||buf.buffered.end(0)-v.currentTime<2)){
     buf.appendBuffer(chunks.shift())
   }
 }
 buf.onupdateend=feed
 setInterval(feed,200)
 feed()
}
start()
</script>`
