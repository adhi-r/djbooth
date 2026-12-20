// Append muxed keyframe groups on the recording's original timeline. A native
// MP4 seek otherwise scans the file index and makes several speculative reads.
function playRecording(video,id,{stream,duration},signal,failed,wholeGroups){
  const native='/practice-media/'+id
  const mime=`video/mp4; codecs="avc1.${stream?.codec}, mp4a.40.2"`
  if(!stream||!window.MediaSource?.isTypeSupported(mime)){video.src=native;return}
  const source=new MediaSource(),url=URL.createObjectURL(source),{times}=stream
  const session=new AbortController(),options={signal:session.signal}
  let buffer,request,loading=-1,loadingEnd=-1
  const loaded=new Set()
  function close(){
    session.abort();request?.abort();URL.revokeObjectURL(url)
  }
  signal.addEventListener('abort',close,{once:true})
  function fallback(){
    if(session.signal.aborted)return
    const t=video.currentTime,playing=!video.paused
    close();video.src=native;video.currentTime=t
    if(playing)video.play().catch(e=>{if(!signal.aborted&&e.name!=='AbortError')failed()})
  }
  function fill(){
    if(!buffer||buffer.updating||source.readyState==='closed'||session.signal.aborted)return
    const t=video.currentTime
    let i=Math.max(0,times.findLastIndex(x=>x<=t))
    const until=t+(video.paused?3:12)
    // Remove whole groups, never half a GOP. A long set exceeds browser quotas.
    if(loading<0&&loaded.size>64){
      const old=[...loaded].find(j=>Math.abs(times[j]-t)>20)
      if(old!==undefined){
        loaded.delete(old);buffer.remove(times[old],times[old+1]??duration);return
      }
    }
    while(loaded.has(i)&&times[i]<until)i++
    if(loading>=0&&i>=loading&&i<=loadingEnd)return
    if(loading!==-1){request.abort();buffer.abort();loading=-1}
    if(i===times.length){if(source.readyState==='open')source.endOfStream();return}
    if(times[i]>=until)return
    // A single group can be shorter than the portal round trip. Transfer a
    // contiguous run, still appending fragments as soon as bytes arrive.
    loading=loadingEnd=i
    while(loadingEnd-i<7&&times[loadingEnd+1]<Math.max(times[i]+4,t+2)&&!loaded.has(loadingEnd+1))loadingEnd++
    request=new AbortController()
    read(i,loadingEnd,request.signal)
  }
  async function read(i,last,cancel){
    // A retry returns the same immutable group. Never replay its decoded prefix.
    let committed=0
    for(let attempt=0;!cancel.aborted;attempt++){
      const idle=new AbortController()
      let timer,received=0
      // Give a slow first byte on retry the remaining budget before the UI deadline.
      function progress(){clearTimeout(timer);timer=setTimeout(()=>idle.abort(),attempt&&!received?6000:3000)}
      try{
        progress()
        const res=await fetch(`/stream/${id}/${stream.version}/${i}-${last}`,{
          signal:AbortSignal.any([cancel,idle.signal]),priority:'high',cache:attempt?'reload':'default'})
        if(!res.ok)throw Error('Media unavailable')
        // Network chunks can split MP4 boxes. Send the decoder only complete
        // moof/mdat pairs, without waiting for the whole keyframe group.
        const reader=res.body.getReader()
        const batch=[]
        let pending=new Uint8Array()
        while(!cancel.aborted){
          const {done,value}=await reader.read()
          if(cancel.aborted)return
          if(done)break
          const chunk=value.subarray(Math.max(0,committed-received))
          received+=value.length
          progress()
          if(!chunk.length)continue
          const bytes=new Uint8Array(pending.length+chunk.length)
          bytes.set(pending);bytes.set(chunk,pending.length)
          const boxes=new DataView(bytes.buffer)
          let end=0
          while(end+8<=bytes.length){
            const mdat=end+boxes.getUint32(end)
            if(mdat<end+8)throw Error('Invalid fragment')
            if(mdat+8>bytes.length)break
            const next=mdat+boxes.getUint32(mdat)
            if(next<mdat+8)throw Error('Invalid media box')
            if(next>bytes.length)break
            end=next
          }
          pending=bytes.subarray(end)
          if(!end)continue
          if(wholeGroups){batch.push(bytes.subarray(0,end));continue}
          buffer.appendBuffer(bytes.subarray(0,end))
          await new Promise(resolve=>buffer.addEventListener('updateend',resolve,{once:true}))
          committed+=end
        }
        if(cancel.aborted)return
        if(!received||pending.length||received<committed)throw Error('Incomplete segment')
        if(batch.length){
          const bytes=await new Blob(batch).arrayBuffer()
          if(cancel.aborted)return
          buffer.appendBuffer(bytes)
          await new Promise(resolve=>buffer.addEventListener('updateend',resolve,{once:true}))
          committed+=bytes.byteLength
        }
        for(let j=i;j<=last;j++)loaded.add(j)
        loading=-1;fill()
        return
      }catch{
        if(cancel.aborted)return
        if(source.readyState!=='open')return fallback()
        if(!attempt||attempt===1&&wholeGroups&&received)continue
        // Losing the tail of a request isn't a playback failure while the
        // current frame is usable. Keep the decoder and retry on demand.
        if(video.seeking||video.readyState<(video.paused?2:3)){close();failed();return}
        clearTimeout(timer)
        if(video.paused){
          await new Promise(resolve=>{
            function resume(){
              video.removeEventListener('play',resume)
              video.removeEventListener('seeking',resume)
              cancel.removeEventListener('abort',resume)
              resolve()
            }
            video.addEventListener('play',resume)
            video.addEventListener('seeking',resume)
            cancel.addEventListener('abort',resume)
          })
        }else await new Promise(resolve=>setTimeout(resolve,1000))
      }finally{clearTimeout(timer)}
    }
  }
  source.addEventListener('sourceopen',()=>{
    try{
      source.duration=duration
      buffer=source.addSourceBuffer(mime)
      buffer.addEventListener('error',fallback,options)
      buffer.addEventListener('updateend',fill,options)
      buffer.appendBuffer(Uint8Array.from(atob(stream.init),c=>c.charCodeAt(0)))
    }catch{fallback()}
  },{...options,once:true})
  video.addEventListener('waiting',()=>{
    // WebKit can evict buffered media independently of our own trimming.
    if(!buffer||buffer.updating)return
    const ranges=buffer.buffered
    for(const j of loaded){
      const mid=(times[j]+(times[j+1]??duration))/2
      let present=false
      for(let k=0;k<ranges.length;k++)if(ranges.start(k)<=mid&&mid<ranges.end(k)){present=true;break}
      if(!present)loaded.delete(j)
    }
    fill()
  },options)
  for(const event of ['play','seeking','timeupdate'])video.addEventListener(event,fill,options)
  video.src=url
}

function mountPractice(root,sets,esc,studies){
  const $=s=>root.querySelector(s), pad=n=>String(n).padStart(2,'0')
  const clock=t=>t==null?'––:––':`${t>=3600?Math.floor(t/3600)+':':''}${pad(Math.floor(t/60)%60)}:${pad(Math.floor(t%60))}`
  const exact=t=>clock(Math.round(t*10)/10)+'.'+Math.round(t*10)%10
  const radar='53828371'
  root.innerHTML=`<aside><div class="cap">Recording</div><select aria-label="DJ set">${sets.map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select>
    <div class="cap" id="count"></div><div id="pairs"></div></aside>
    <article><div class="tools"><div id="meta" class="cap"></div><button id="prev">← Prev</button><button id="next">Next →</button></div>
    <h1></h1><div id="story" hidden><details><summary>Set energy · Chapter guide</summary><section></section></details><div id="energy"><svg viewBox="0 0 1000 44" preserveAspectRatio="none"></svg><div id="chapters"></div><i></i></div><div id="chapterInfo"></div></div>
    <div id="overview" class="strip"><canvas></canvas><i></i><div id="markers"></div><div role="tooltip" hidden></div></div>
    <div class="tools" id="transport">
      <button id="play">▶ Play</button><button id="back">−5s</button><button id="forward">+5s</button><output></output>
      <div class="tools"><button id="loop">↻ Loop</button><select aria-label="Speed" id="speed"><option>1×</option><option>0.85×</option><option>0.7×</option></select></div>
    </div>
    <div class="feature"><div><div class="camera-frame"><video playsinline controls preload="metadata"></video><div id="mediaState" role="status" hidden><span></span><button hidden>Retry</button></div></div><div id="missing"></div></div>
    <div id="lesson"></div></div>
    <div id="phrases"></div><div id="bands"></div><div id="lanes"></div><div class="foot"></div>
    <audio></audio><div id="notice" role="status"></div></article>`
  const video=$('video'),solo=$('audio'),picker=$('aside select'),list=$('#pairs')
  let set,data,index,marks,from,to,loop=false,generation=0,local,lanes=[],study,part=-1,loopStart,loopEnd
  let rolling=false,windowStart,windowEnd,liveBar,deckViews=[]
  const bar=()=>240/study.bpm
  const taxonomy={Opening:'Establishes the first rhythm',Groove:'Holds a steady pulse',Build:'Adds intensity or tension',Peak:'Sustains a local high or a run of drops',Release:'Reduces intensity or opens space',Closing:'Brings the set to its end'}
  $('#story section').innerHTML=`<p>The line combines loudness, bass presence and the intensity of rhythmic hits, relative to this set. Chapters describe longer changes. They can repeat or be skipped.</p>${Object.entries(taxonomy).map(([label,desc])=>`<div><strong>${label}</strong> ${desc}</div>`).join('')}`
  let chapter=-1,previewChapter=null,currentBar=-1
  function describeChapter(j){
    const c=data?.chapters?.[j]
    if(!c)return
    $('#chapterInfo').innerHTML=`<strong>${clock(c.start)} · ${esc(c.label)}</strong> ${esc(c.note)}`
  }
  function story(){
    chapter=-1;previewChapter=null
    $('#story').hidden=!data?.chapters
    if(!data?.chapters)return
    const points=data.energy.map((v,k)=>`${(k*1000/(data.energy.length-1)).toFixed(1)},${44-.42*v}`).join(' ')
    $('#energy svg').innerHTML=`<polygon points="0,44 ${points} 1000,44"/><polyline points="${points}"/>`
    const rail=$('#chapters');rail.replaceChildren()
    data.chapters.forEach((c,j)=>{
      const btn=document.createElement('button'),end=data.chapters[j+1]?.start??data.duration
      btn.style.width=100*(end-c.start)/data.duration+'%';btn.dataset.kind=c.label
      btn.innerHTML=`<span>${esc(c.label)}</span>`
      btn.title=`${clock(c.start)}–${clock(end)} · ${c.label}: ${taxonomy[c.label]}`
      btn.setAttribute('aria-label',btn.title)
      btn.onmouseenter=btn.onfocus=()=>{previewChapter=j;describeChapter(j)}
      btn.onmouseleave=btn.onblur=()=>{previewChapter=null;describeChapter(chapter)}
      btn.onclick=()=>{
        previewChapter=null
        clearLoop();seek(c.start);describeChapter(j)
      }
      rail.append(btn)
    })
  }
  const registers=[['Highs','2.15–6 kHz',2],['Mids','163 Hz–2.15 kHz',1],['Lows','25–163 Hz',0]]
  function bands(first=0,length=study.count){
    const panel=$('#bands')
    panel.innerHTML=`<div class="band-labels">${registers.map(([name,range])=>`<div>${name}<small>${range}</small></div>`).join('')}</div><div class="viewport"><div id="columns"></div></div><div role="tooltip" hidden></div>`
    const tip=panel.querySelector('[role=tooltip]')
    for(let k=first;k<first+length;k++){
      const slot=study.origin+k,levels=study.db[slot]
      const btn=document.createElement('button'),time=from+k*bar()
      $('#columns').append(btn)
      if(!levels){btn.disabled=true;continue}
      if(study.parts.some(p=>p.at===k))btn.classList.add('boundary')
      const label=rolling?exact(time):`Bar ${k+1} · ${exact(time)}`
      const readout=[]
      btn.innerHTML=registers.map(([name,,r])=>{
        const db=levels[r]
        const [a,b]=study.shares[slot][r],unknown=Math.round((100-a-b)*10)/10
        const quiet=r===1&&study.quiet?.[slot],tail=study.tails?.[slot]?.[r]
        const source=tail?` · faint A at ${exact(tail.pos)}${tail.period?' · '+tail.period+'-bar repeat':tail.back?' · earlier section':''}`:''
        readout.push(`${name}: ${a}% A · ${b}% B · ${unknown}% unmatched${quiet?' · B at '+exact(quiet):''}${source}`)
        return `<span class="${quiet?'faint':''}${tail?' tail':''}"><em style="height:${Math.max(5,Math.min(100,74+db*2.6))}%;--a:${a}%;--ab:${a+b}%"></em></span>`
      }).join('')
      btn.setAttribute('aria-label',`${label}. ${readout.join('. ')}`)
      btn.onmouseenter=btn.onfocus=()=>{
        tip.innerHTML=`<b>${label} · Estimated</b>${readout.map(s=>`<small>${s}</small>`).join('')}`
        tip.hidden=false;tip.style.left=Math.max(0,Math.min(panel.clientWidth-tip.offsetWidth,btn.getBoundingClientRect().left-panel.getBoundingClientRect().left+btn.offsetWidth/2-tip.offsetWidth/2))+'px'
      }
      btn.onmouseleave=btn.onblur=()=>tip.hidden=true
      btn.onclick=()=>{tip.hidden=true;bounds(time);seek(time)}
    }
  }
  function highlight(t){
    if(!study)return
    const count=Math.floor((t-from)/bar()+.00001),p=study.parts.findLastIndex(x=>x.at<=count)
    $('#bar').textContent=`Bar ${pad(count+1)} / ${study.count} · Beat ${1+Math.floor((t-from)*4/bar()+.00004)%4}`
    if(currentBar!==count){
      $('#columns .current')?.classList.remove('current');$('#columns').children[count]?.classList.add('current');currentBar=count
    }
    if(p===part)return
    part=p
    root.querySelectorAll('#phrases button').forEach((btn,j)=>btn.setAttribute('aria-current',j===p))
    $('#moves').textContent=study.parts[p]?.text||''
  }
  // Video seeking flushes its audio decoder even for buffered frames. Let the
  // audio clock repeat the recording and chase it with the picture at each wrap.
  let context,mixGain,loopGain,clip,voice,epoch,clipRequest,wrapping,wrapTimer
  function stopVoice(){
    clearTimeout(wrapTimer);wrapping=false
    if(!voice)return
    voice.stop();voice.disconnect();voice=null
    mixGain.gain.cancelScheduledValues(0);mixGain.gain.value=1
  }
  function resetAudio(){
    stopVoice();clipRequest?.abort();clipRequest=null;clip=null
  }
  function volume(){if(loopGain)loopGain.gain.value=video.muted?0:video.volume}
  video.addEventListener('volumechange',volume)
  async function prepareAudio(){
    const length=loopEnd-loopStart
    if(!loop||!data||length<=0||length>64||!window.AudioContext)return
    const request=clipRequest=new AbortController()
    try{
      context??=new AudioContext()
      await context.resume()
      // Give the selected picture and its audio priority over the optional loop copy.
      if(video.readyState<3)await new Promise(resolve=>video.addEventListener('canplay',resolve,{once:true,signal:request.signal}))
      if(request.signal.aborted)return
      const res=await fetch(`/loop/${set.id}/${Math.round(loopStart*1000)}/${Math.round(length*1000)}`,{signal:request.signal,priority:'low'})
      if(!res.ok)return
      const audio=await context.decodeAudioData(await res.arrayBuffer())
      if(request.signal.aborted||Math.abs(audio.duration-length)>.002)return
      if(!mixGain){
        const input=context.createMediaElementSource(video)
        mixGain=context.createGain();loopGain=context.createGain()
        input.connect(mixGain).connect(context.destination);loopGain.connect(context.destination);volume()
      }
      clip=audio
    }catch{/* Native playback still loops if the optional clip is unavailable. */}
  }
  function clearLoop(){resetAudio();loop=false;$('#loop').setAttribute('aria-pressed',false);root.querySelectorAll('.looping').forEach(b=>b.classList.remove('looping'))}
  function bounds(t){
    resetAudio()
    setBounds(t)
    if(loop)prepareAudio()
  }
  function setBounds(t){
    loopStart=from;loopEnd=to
    if(!study)return
    const span=$('#span').value,k=Math.max(0,Math.min(study.count-1,Math.floor((t-from)/bar()+.00001)))
    if(rolling){loopStart=Math.max(0,from+Math.floor((t-from)/bar()+.00001)*bar());loopEnd=Math.min(marks[t<from?index:index+1]??data.duration,loopStart+8*bar());return}
    if(span==='phrase'){
      const j=study.parts.findLastIndex(x=>x.at<=k)
      loopStart=from+study.parts[j].at*bar();loopEnd=from+(study.parts[j+1]?.at??study.count)*bar()
    }else if(+span){
      loopStart=from+Math.floor(k/span)*span*bar();loopEnd=Math.min(to,loopStart+span*bar())
    }
    root.querySelectorAll('#phrases button').forEach((b,j)=>b.classList.toggle('looping',loop&&from+study.parts[j].at*bar()<loopEnd-.01&&from+(study.parts[j+1]?.at??study.count)*bar()>loopStart+.01))
  }
  function showStudy(){
    part=-1;currentBar=-1
    $('#lesson').innerHTML=`<div class="cap"><span id="bar"></span> · ${study.bpm.toFixed(1)} BPM</div><div id="moves"></div><small>${esc(study.summary)}</small><div id="events"></div>
      <div class="legend"><b>Track A</b><b>Track B</b><b>Unmatched audio</b></div><small>Height shows level. Gray is unmatched.${study.tails?' Blue dots mark faint Track A. Hover for its source time.':''}${study.quiet?' Orange dots mark quiet Track B notes in the mids.':''}</small>`
    if(study.camera){
      const note=document.createElement('section')
      note.id='hands'
      note.innerHTML=`<button>▶ Watch hands · ${exact(study.anchor-6)}</button> <button id="zoom">Mixer zoom</button><div>${esc(study.camera)}</div>`
      const zoom=$('.camera-frame'),toggle=note.querySelector('#zoom')
      toggle.setAttribute('aria-pressed',zoom.classList.contains('closeup'))
      toggle.onclick=()=>{
        const active=zoom.classList.toggle('closeup')
        video.controls=!active
        toggle.setAttribute('aria-pressed',active)
      }
      note.querySelector('button').onclick=()=>{
        if(!zoom.classList.contains('closeup'))toggle.click()
        clearLoop();seek(study.anchor-6);startVideo()
      }
      $('#moves').after(note)
    }
    for(let k=1;k<study.count;k++){
      const delta=study.db[study.origin+k][0]-study.db[study.origin+k-1][0]
      if(Math.abs(delta)<8)continue
      const btn=document.createElement('button'),time=from+k*bar()
      btn.textContent=`${exact(time)} · Bass ${delta>0?'↑':'↓'} ${Math.abs(delta)} dB`
      btn.title=`Bar ${k+1} vs bar ${k} · set audio below 160 Hz`
      btn.onclick=()=>{bounds(time);seek(time)}
      $('#events').append(btn)
    }
    $('#phrases').innerHTML=`<div class="cap">${study.count}-bar study · est. grid</div>`
    $('#phrases').style.setProperty('--count',study.count)
    for(const [j,{at,text}] of study.parts.entries()){
      const end=study.parts[j+1]?.at??study.count,time=from+at*bar(),btn=document.createElement('button')
      btn.style.gridColumn=`span ${end-at}`;btn.title=`${exact(time)} · ${text}`
      btn.innerHTML=`<span data-first="${at+1}">${pad(at+1)}–${pad(end)}</span><small>${exact(time)}</small>`
      btn.setAttribute('aria-label',`Bars ${at+1} to ${end}, ${exact(time)}. ${text}`)
      btn.onclick=()=>{bounds(time);seek(time)}
      $('#phrases').append(btn)
    }
    bands();bounds(from);highlight(from)
  }
  function markers(){
    const tip=$('#overview [role=tooltip]'),rail=$('#markers')
    rail.replaceChildren();tip.hidden=true
    rail.classList.toggle('dense',marks.length>32)
    marks.forEach((time,j)=>{
      if(time==null)return
      const mark=document.createElement('button'),pct=100*time/data.duration
      mark.style.left=pct+'%';mark.textContent=pad(j+1);mark.dataset.index=j
      const names=set.tracks.slice(j,j+2).map(t=>t.title).join(' → ')
      mark.setAttribute('aria-label',`${clock(time)} ${names}`)
      mark.onmouseenter=mark.onfocus=()=>{
        tip.innerHTML=`<strong>${pad(j+1)} · ${esc(names)}</strong><small>${exact(time)} · ${data.phrases?data.phrases[j].count+' bars · '+data.phrases[j].bpm.toFixed(1)+' BPM':'Tracklist'}</small>`
        tip.hidden=false;tip.style.left=Math.max(0,Math.min(rail.clientWidth-tip.offsetWidth,rail.clientWidth*pct/100-tip.offsetWidth/2))+'px'
      }
      mark.onmouseleave=mark.onblur=()=>tip.hidden=true
      mark.onpointerdown=e=>e.stopPropagation()
      mark.onclick=()=>{tip.hidden=true;choose(j)}
      rail.append(mark)
    })
  }
  const seek=t=>{
    stopVoice()
    stopSolo()
    const target=Math.max(0,Math.min(t,video.duration||data?.duration||0))
    if(recovery)retry(target,recovery.resume)
    else if(Math.abs(video.currentTime-target)>.00001){
      // WebKit can reject a new seek after aborting a partially appended first
      // fragment. Discard only that cold decoder; keep warm buffers for scrubbing.
      const replace=video.src.startsWith('blob:')&&video.seeking&&video.readyState<3&&!video.played.length
      const resume=replace&&!video.paused
      if(replace)connect()
      video.currentTime=target
      if(resume)startVideo()
    }
    tick()
  }
  const fail=e=>{if(e?.name!=='AbortError')$('#notice').textContent='Playback unavailable. Check this source or try a different browser.'}
  let activeSolo
  function stopSolo(){
    if(!activeSolo)return
    const {button,deck,panel}=activeSolo
    activeSolo=null
    solo.pause()
    button.textContent='Solo '+deck
    button.classList.remove('solo-active')
    panel.remove()
  }
  function soloControl(row,deck,id,rate,position,wave){
    const button=document.createElement('button')
    button.textContent='Solo '+deck
    button.className='deck-'+deck.toLowerCase()
    row.firstChild.append(button)
    if(wave?.source==='full'){
      const strip=row.lastChild
      strip.style.cursor='pointer'
      strip.onclick=e=>{
        const {left,width}=strip.getBoundingClientRect()
        playSource((e.clientX-left)/width*wave.durationSec)
      }
    }
    button.onclick=()=>playSource()
    function playSource(offset){
      const stopping=activeSolo?.button===button&&offset==null
      stopSolo()
      if(stopping)return
      video.pause()
      $('#notice').textContent=''
      button.textContent='Stop Solo '+deck
      button.classList.add('solo-active')
      const panel=document.createElement('div')
      panel.className='solo-panel deck-'+deck.toLowerCase()
      const context=wave?.source==='drop'?'Preview':wave?'Original tempo':'Mix paused'
      panel.innerHTML=`<strong role="status">Loading Solo ${deck} · ${context}</strong><progress aria-label="Solo ${deck} track position"></progress><span></span>`
      row.lastChild.append(panel)
      const progress=panel.querySelector('progress')
      activeSolo={button,deck,panel,mixTime:video.currentTime}
      solo.src='/audio/'+id+'?mode='+(wave?.source||'full')
      solo.currentTime=Math.max(0,offset??position())
      solo.playbackRate=wave?1:rate*video.playbackRate
      solo.ontimeupdate=()=>{
        if(!activeSolo||!Number.isFinite(solo.duration))return
        progress.max=solo.duration;progress.value=solo.currentTime
        panel.lastChild.textContent=clock(solo.currentTime)+' / '+clock(solo.duration)
      }
      solo.onplaying=()=>{
        if(solo.paused||solo.readyState<3)return
        panel.firstChild.textContent=`Solo ${deck} playing · ${context}`
        solo.ontimeupdate()
      }
      solo.onwaiting=()=>{
        if(solo.readyState<3)panel.firstChild.textContent=`Loading Solo ${deck} · ${context}`
      }
      function unavailable(){
        if(activeSolo?.panel!==panel)return
        stopSolo()
        $('#notice').textContent=`Could not play Solo ${deck}.`
      }
      solo.onerror=()=>{if(solo.error)unavailable()}
      solo.play().catch(unavailable)
    }
  }
  solo.onpause=solo.onended=()=>{if(solo.paused&&!solo.error)stopSolo()}
  video.addEventListener('seeking',()=>{if(activeSolo&&video.currentTime!==activeSolo.mixTime)stopSolo()})
  function followRecord(t){
    const n=t<from?0:1,track=set.tracks[index+n],next=marks[index+n]
    const position=(t-from)/bar(),k=Math.floor(position)
    windowStart=t-8*bar();windowEnd=t+8*bar()
    if(liveBar!==k){
      liveBar=k
      const match=study.paths[study.origin+k]?.[n]
      $('#bar').textContent=`Following track ${n?'B':'A'} · Estimated grid`
      $('#moves').textContent=track.title
      $('#lesson>small').textContent=track.unidentified?'ID unconfirmed. The grid follows the recorded set.':match?'Source aligned to the recording.':`${track.tier==='excerpt'?'Only a set extract is available.':'No reliable source match here.'} The gray waveform follows the recording.`
      $('#events').replaceChildren()
      $('#phrases').innerHTML=`<div class="cap">8 bars back · 8 ahead</div><button>↶ Study ${pad(index+1)}</button><span>${next?`Next mix · ${exact(next)}`:'Closing'}</span>`
      $('#phrases button').onclick=()=>choose(index)
      bands(k-8,17);$('#columns').children[8].classList.add('current')
      if(deckViews.length){
        const start=from+(k-8)*bar(),end=start+17*bar()
        const view=deckViews[n],{row,wf}=view,rate=study.bpm/track.bpm
        const aligned=match&&wf
        row.querySelector('small').lastChild.textContent=aligned?'≈ '+exact(match[0]):'Set audio · unverified'
        const soloButton=row.querySelector('button')
        if(soloButton)soloButton.hidden=!aligned
        lanes[0][0].closest('.lane').querySelector('strong').textContent='SET　'+clock(Math.max(0,windowStart))+' – '+clock(Math.min(data.duration,windowEnd))
        lanes=[[lanes[0][0],data.wave,'#a1adb4',start,end,data.duration,[],[],115],
          aligned?[row.querySelector('canvas'),wf.bars,n?'#ff995d':'#58cce7',match[0]-8*bar()*rate,match[0]+9*bar()*rate,wf.durationSec,wf.downbeats,wf.cues]:
          [row.querySelector('canvas'),data.wave,'#81858e',start,end,data.duration,[],[],115]]
        paint()
      }
    }
    root.style.setProperty('--slide',`${-(position-k)*100/17}%`)
  }
  // With Web Audio attached, WebKit's currentTime can lead the displayed
  // picture by a second. Never correct the loop against that decoder lead.
  let picture
  function presented(now,frame){
    picture=frame
    video.requestVideoFrameCallback(presented)
  }
  video.requestVideoFrameCallback?.(presented)
  video.addEventListener('seeking',()=>{picture=null})
  function playbackTime(){
    if(!mixGain||!picture||video.paused||video.seeking)return video.currentTime
    const age=(performance.now()-picture.expectedDisplayTime)/1000
    const shown=picture.mediaTime+Math.max(0,age)*video.playbackRate
    // The first frame may begin just before the selected bar. Keep the exact
    // seek time unless there's a real decoder lead, or we'd select the prior pair.
    return age<.2&&video.currentTime-shown>.09?shown:video.currentTime
  }
  function activePair(t){return Math.max(0,marks.findLastIndex(x=>x<=t+.00001))}
  let dragging=false
  function tick(){
    if(dragging)return
    const t=playbackTime()
    if(loop&&!video.paused&&!video.seeking&&loopStart<loopEnd){
      const length=loopEnd-loopStart
      if(clip&&!voice&&video.playbackRate===1&&context.state==='running'&&video.readyState>=3&&t>=loopStart&&loopEnd-t>.06){
        voice=context.createBufferSource();voice.buffer=clip;voice.loop=true
        voice.playbackRate.value=clip.duration/length
        epoch=context.currentTime+loopEnd-t
        mixGain.gain.setValueAtTime(0,epoch)
        voice.connect(loopGain);voice.start(epoch)
      }
      const elapsed=voice?context.currentTime-epoch:t-loopEnd
      if(elapsed>=0){
        const target=loopStart+elapsed%length
        if(!voice||Math.abs(t-target)>.09){
          if(voice&&video.requestVideoFrameCallback&&!picture)return
          picture=null;wrapping=true;video.currentTime=target;return
        }
      }
    }
    if(study){
      const active=activePair(t)
      if(active!==index){choose(active,true);return}
      const outside=t<from-.00001||t>=to-.00001
      if(outside!==rolling){
        rolling=outside;liveBar=null
        root.classList.toggle('rolling',rolling);root.classList.toggle('opening',t<from)
        $('#span').hidden=rolling
        $('#loop').textContent=rolling?'↻ Loop 8 bars':'↻ Loop'
        if(!rolling){showStudy();restoreLanes()}
      }
      if(rolling)followRecord(t);else highlight(t)
    }
    playhead(t)
  }
  function playhead(t){
    $('output').textContent=clock(t)+' / '+clock(video.duration||data?.duration)
    $('#overview i').style.left=(100*t/(data?.duration||1))+'%'
    if(data?.chapters){
      $('#energy i').style.left=$('#overview i').style.left
      const j=data.chapters.findLastIndex(c=>c.start<=t)
      if(j!==chapter){
        chapter=j
        root.querySelectorAll('#chapters button').forEach((btn,n)=>btn.setAttribute('aria-current',n===j))
        if(previewChapter==null)describeChapter(j)
      }
    }
    const x=rolling?(t-windowStart)/(windowEnd-windowStart):(t-from)/(to-from)
    root.querySelectorAll('#lanes i').forEach(i=>{i.hidden=x<0||x>1;i.style.left=100*x+'%'})
  }
  video.ontimeupdate=tick
  let frame,selection,recovery,deadline,wholeGroups
  const state=$('#mediaState'),retryButton=state.querySelector('button')
  function ready(){
    clearTimeout(deadline);state.hidden=true;retryButton.hidden=true
    $('#play').textContent=video.paused?'▶ Play':'Ⅱ Pause'
  }
  function failed(){
    if(recovery||!data)return
    clearTimeout(deadline)
    recovery={time:video.currentTime,resume:!video.paused,direct:video.src.startsWith('blob:')&&video.played.length>0}
    selection.abort();video.pause();cancelAnimationFrame(frame)
    state.hidden=false;retryButton.hidden=false
    state.querySelector('span').textContent='Could not load the recording at '+clock(recovery.time)+'.'
    $('#play').textContent='Retry'
  }
  function waiting(){
    if(!data||recovery)return
    if(wrapping){
      clearTimeout(wrapTimer)
      // The decoder may already be playing while seeked/playing are still queued.
      // Don't cut the audio clock or flash a loader for a completed return.
      wrapTimer=setTimeout(()=>{
        wrapping=false
        if(video.seeking||video.readyState<3)showBuffering(voice&&context.currentTime>=epoch)
      },voice?400:150)
      return
    }
    showBuffering(false)
  }
  function showBuffering(audioContinues){
    if(!audioContinues)stopVoice()
    cancelAnimationFrame(frame);clearTimeout(deadline)
    state.hidden=false;retryButton.hidden=true
    state.querySelector('span').textContent=audioContinues?'Syncing video…':'Loading recording…'
    $('#play').textContent=video.paused?'▶ Play':'Cancel'
    deadline=setTimeout(()=>{if(!resumeIfReady())failed()},10000)
  }
  function startVideo(){
    const {signal}=selection
    video.play().catch(e=>{
      if(signal.aborted||e.name==='AbortError')return
      if(!data||e.name==='NotAllowedError'){ready();fail(e)}else failed()
    })
  }
  function retry(target,resume){
    // After an in-play stream failure, bypass the failed fragment on Retry.
    connect(recovery.direct);video.currentTime=target
    if(resume)startVideo()
  }
  retryButton.onclick=()=>retry(recovery.time,recovery.resume)
  function follow(){if(!video.seeking)tick();frame=requestAnimationFrame(follow)}
  video.onplay=()=>{
    if(video.paused)return
    if(recovery)return retry(recovery.time,true)
    stopSolo();if(video.readyState<3)waiting()
  }
  video.onwaiting=video.onseeking=()=>{
    if(video.seeking||video.readyState<3)waiting()
  }
  function resumeIfReady(){
    if(recovery||video.seeking||video.readyState<2)return
    if(!video.paused&&video.readyState<3)return
    clearTimeout(wrapTimer);wrapping=false
    ready();cancelAnimationFrame(frame);if(!video.paused)follow()
    return true
  }
  video.oncanplay=video.onloadeddata=video.onplaying=video.onseeked=resumeIfReady
  video.onpause=()=>{stopVoice();cancelAnimationFrame(frame);if(!recovery)$('#play').textContent='▶ Play'}
  video.onratechange=stopVoice
  video.onerror=e=>{
    if(!data)return fail(e)
    if(!video.error||recovery)return
    // WebKit can reject a fragmented append even after showing the first frame.
    // Retry once with a fresh decoder fed complete keyframe groups.
    if(video.error.code===3&&video.src.startsWith('blob:')&&!wholeGroups){
      const t=video.currentTime,resume=!video.paused
      wholeGroups=true;connect();video.currentTime=t
      if(resume)startVideo()
    }else failed()
  }
  $('#play').onclick=()=>{
    if(recovery)return retry(recovery.time,true)
    if(video.paused)return startVideo()
    video.pause()
    if(!state.hidden){
      // Keep a decoded picture paused at the buffer edge. Only a cold seek
      // needs to be retired and reconnected on the next Play.
      if(video.seeking||video.readyState<2){
        recovery={time:video.currentTime,resume:false,direct:false}
        selection.abort()
      }
      ready()
    }
  }
  $('#back').onclick=()=>seek(video.currentTime-5)
  $('#forward').onclick=()=>seek(video.currentTime+5)
  $('#speed').onchange=e=>video.playbackRate=parseFloat(e.target.value)
  $('#loop').insertAdjacentHTML('beforebegin','<select id="span" aria-label="Loop length"><option value="0">Full mix</option><option value="phrase">Phrase</option><option value="4">4 bars</option><option value="8">8 bars</option><option value="16">16 bars</option><option value="32">32 bars</option></select>')
  $('#span').onchange=()=>{bounds(video.currentTime);if(loop)seek(loopStart)}
  $('#loop').onclick=()=>{loop=!loop;$('#loop').setAttribute('aria-pressed',loop);bounds(video.currentTime);if(loop) seek(loopStart)}
  $('#prev').onclick=()=>choose(index-1)
  $('#next').onclick=()=>choose(index+1)
  function draw(canvas,values,color,begin,end,duration,grid=[],cues=[],scale=31,path){
    const w=canvas.width=Math.round(canvas.clientWidth*2),h=canvas.height=canvas.clientHeight*2
    const ctx=canvas.getContext('2d'), x=t=>w*(t-begin)/(end-begin)
    const span=path?(end-begin)/path.length:0
    for(let j=0;j<w;j+=3){
      const at=path?j/w*path.length:0,hit=path?.[Math.floor(at)]
      const time=hit?hit[0]+(at-Math.floor(at))*span:begin+j/w*(end-begin)
      const k=Math.floor(time*values.length/duration)
      if(!values[k]) continue
      const [l,m,r]=values[k]
      const size=Math.min(h,(l+m+r)*h/(2.6*scale))
      const weight=path?Math.min(1,.15+(hit?.[1]||0)*1.25):1
      ctx.fillStyle=color;ctx.globalAlpha=weight*(.55+.45*r/scale);ctx.fillRect(j,(h-size)/2,2.6,size)
      ctx.globalAlpha=.45*weight;ctx.fillStyle='#fff';ctx.fillRect(j,h/2-l*h/(4*scale),2.6,l*h/(2*scale))
    }
    if(path){
      // A returning source position must repeat its waveform, downbeats and cues together.
      path.forEach((hit,k)=>{
        if(!hit)return
        const left=hit[0],right=left+span
        ctx.globalAlpha=.55;ctx.fillStyle='#fff'
        for(const t of grid)if(t>=left&&t<right)ctx.fillRect(w*(k+(t-left)/span)/path.length,0,2,h)
        ctx.globalAlpha=1;ctx.fillStyle='#ffce66'
        for(const cue of cues){
          const t=cue.inMsec/1000
          if(t<left||t>=right)continue
          const pos=w*(k+(t-left)/span)/path.length
          ctx.fillRect(pos,0,3,h);ctx.fillRect(pos,0,13,9)
        }
      })
      return
    }
    grid.forEach((t,i)=>{ctx.globalAlpha=i%4?.24:.64;ctx.fillStyle='#fff';ctx.fillRect(x(t),0,2,h)})
    ctx.globalAlpha=1;ctx.fillStyle='#ffce66'
    for(const cue of cues){const pos=x(cue.inMsec/1000);ctx.fillRect(pos,0,3,h);ctx.fillRect(pos,0,13,9)}
  }
  function paint(){
    if(root.hidden)return
    if(data){
      const canvas=$('#overview canvas')
      draw(canvas,data.wave,'#8e989c',0,data.duration,data.duration,[],[],115)
      const ctx=canvas.getContext('2d'),unit=canvas.width/data.duration
      if(from!=null){ctx.fillStyle='#ffcf7666';ctx.fillRect(from*unit,0,(to-from)*unit,canvas.height)}
    }
    for(const lane of lanes){
      draw(...lane)
      const c=lane[0],ctx=c.getContext('2d')
      const length=rolling?17:study?.count
      if(study&&c.nextElementSibling)for(let j=1;j<length;j++){
        const edge=!rolling&&study.parts.some(x=>x.at===j)
        ctx.fillStyle=edge?'#ffcf76':'#ffffff1c';ctx.fillRect(j*c.width/length,0,edge?3:1,c.height)
      }
    }
  }
  new ResizeObserver(paint).observe($('article'))
  function scrub(strip,a,b){
    strip.onpointerdown=e=>{
      if(dragging||e.button!==0)return
      const {left,width}=strip.getBoundingClientRect()
      const [start,end]=rolling&&strip.id!=='overview'?[windowStart,windowEnd]:[a,b]
      function time(x){
        const fraction=Math.min(1,Math.max(0,(x-left)/width))
        return Math.max(0,Math.min(video.duration||data.duration,start+fraction*(end-start)))
      }
      // Preview the cursor without making the decoder chase every intermediate frame.
      dragging=true
      strip.setPointerCapture(e.pointerId)
      playhead(time(e.clientX))
      strip.onpointermove=ev=>{if(ev.pointerId===e.pointerId)playhead(time(ev.clientX))}
      strip.onlostpointercapture=strip.onpointerup=ev=>{
        if(ev.pointerId!==e.pointerId)return
        strip.onpointermove=strip.onlostpointercapture=strip.onpointerup=null
        dragging=false
        if(ev.type!=='pointerup'){tick();return}
        const t=time(ev.clientX)
        if(t<from||t>to)clearLoop()
        if(study)bounds(t)
        seek(t)
      }
    }
  }
  function connect(direct=false){
    selection?.abort();selection=new AbortController()
    recovery=null;waiting()
    const {signal}=selection
    if(direct)video.src='/practice-media/'+set.id
    else playRecording(video,set.id,data,signal,failed,wholeGroups)
    if(!data.detailed)video.addEventListener('canplay',async()=>{
      try{
        const res=await fetch('/wave/'+set.id,{signal,priority:'low'})
        if(!res.ok)return
        const rows=await res.json()
        if(signal.aborted)return
        // Lanes retain the array reference when the playhead starts rolling.
        rows.forEach((row,i)=>data.wave[i]=row);data.detailed=true;paint()
      }catch{/* The overview stays usable if the detail download is interrupted. */}
    },{signal,once:true})
  }
  // A pair number alone can refer to different tracks after a catalog update.
  function pairKey(i){
    return set.tracks.slice(i,i+2).map(t=>t.contentId??t.id??'').join(':')
  }
  function rememberStudy(){
    if(!set||!marks.length)return
    const sec=data&&!video.error?(recovery?.time??playbackTime()):null
    const pair=pairKey(index),mark=marks[index]
    const saved=history.state?.boothStudy
    if(saved?.id===set.id&&saved.index===index&&saved.sec===sec&&saved.pair===pair&&saved.mark===mark)return
    rememberBooth({boothStudy:{id:set.id,index,pair,mark,sec}})
  }
  video.addEventListener('pause',rememberStudy)
  video.addEventListener('seeked',()=>{if(video.paused)rememberStudy()})
  window.addEventListener('pagehide',rememberStudy)
  document.addEventListener('visibilitychange',()=>{if(document.hidden)rememberStudy()})
  function open(saved){
    const resume=!saved&&!video.paused&&!video.ended
    selection?.abort();recovery=null;wholeGroups=false
    cancelAnimationFrame(frame)
    dragging=false
    study=null;clearLoop();rolling=false;root.classList.remove('rolling','opening')
    video.pause();stopSolo();video.removeAttribute('src');video.load();$('#notice').textContent=''
    ready()
    if(local)URL.revokeObjectURL(local)
    local=null;set=sets.find(s=>s.id===picker.value)
    $('.camera-frame').classList.remove('closeup');video.controls=true
    $('article').hidden=false
    data=studies[set.id]
    if(data?.phrases)set={...set,tracks:(data.studyTracks??set.tracks).map((track,i)=>data.phrases[i-1]?.unidentifiedB?
      {title:'Unidentified track',artist:'Set recording · '+clock(data.phrases[i-1].anchor),unidentified:true}:track)}
    story()
    marks=set.tracks.slice(1).map((t,i)=>data?.phrases?.[i].start??data?.starts?.[i+1]??data?.matches[t.contentId]?.lines[0]?.[0]??null)
    $('#overview').hidden=!data;video.hidden=!data;$('#speed').selectedIndex=0
    $('#missing').innerHTML=data?'':`No recording analyzed. Browse the Rekordbox pairs or play a local recording here.<input aria-label="Choose set recording" type="file" accept="audio/*,video/*">`
    if(data){
      connect()
      scrub($('#overview'),0,data.duration);markers()
    }else{
      selection=new AbortController()
      $('#missing input').onchange=e=>{if(!e.target.files.length)return;local=URL.createObjectURL(e.target.files[0]);video.src=local;video.hidden=false;$('#missing').hidden=true}
    }
    $('#missing').hidden=!!data
    $('#count').textContent=`${marks.length} transitions · ${data?.phrases?'study starts':data?'first matches':'unmapped'}`
    list.innerHTML=marks.map((t,i)=>`<button><small>${pad(i+1)}　${clock(t)}</small><span>${esc(set.tracks[i].title)} → ${esc(set.tracks[i+1].title)}</span></button>`).join('')
    Array.from(list.children).forEach((b,i)=>b.onclick=()=>choose(i))
    const valid=saved?.id===set.id&&Number.isInteger(saved.index)&&saved.index>=0&&
      saved.index<marks.length&&pairKey(saved.index)===saved.pair
    const initial=set.id===radar&&marks.length>9?9:0
    const i=valid?saved.index:initial
    const restore=valid&&data&&saved.mark===marks[i]&&Number.isFinite(saved.sec)&&
      saved.sec>=0&&saved.sec<data.duration&&(!data.phrases||activePair(saved.sec)===i)
    if(marks.length)choose(i,false,restore?saved.sec:null)
    if(resume&&data)startVideo()
  }
  let savedLanes=[]
  function restoreLanes(){
    lanes=savedLanes.map(x=>x.slice())
    if(!lanes.length)return
    lanes[0][0].closest('.lane').querySelector('strong').textContent='SET　'+clock(from)+' – '+clock(to)
    for(const {row,status} of deckViews){
      row.querySelector('small').lastChild.textContent=status
      const btn=row.querySelector('button');if(btn)btn.hidden=false
      scrub(row.lastChild,from,to)
    }
    scrub(lanes[0][0].parentElement,from,to);paint()
  }
  const waveCache=new Map()
  function waveform({contentId:id,unidentified}){
    if(unidentified)return null
    if(!waveCache.has(id))waveCache.set(id,fetch('/api/waveform/'+id).then(r=>r.ok?r.json():null))
    return waveCache.get(id)
  }
  async function choose(i,follow=false,position=null){
    const token=++generation
    const previousTop=follow&&i===index+1&&!matchMedia('(prefers-reduced-motion: reduce)').matches?deckViews[1]?.row.getBoundingClientRect().top:null
    rolling=false;liveBar=null;root.classList.remove('rolling','opening');savedLanes=[];deckViews=[]
    index=i;clearLoop();stopSolo();$('#notice').textContent=''
    const t=marks[i],pair=set.tracks.slice(i,i+2)
    study=data?.phrases?.[i];part=-1;currentBar=-1;$('#bands').replaceChildren()
    $('#phrases').replaceChildren();$('#span').hidden=!study
    root.querySelectorAll('#markers button').forEach(b=>b.setAttribute('aria-current',+b.dataset.index===i))
    from=t==null?null:Math.max(0,t-20);to=t==null?null:Math.min(data.duration,t+20)
    if(study){from=study.start;to=from+study.count*bar()}
    $('#prev').disabled=!i;$('#next').disabled=i===marks.length-1
    $('#transport').hidden=t==null
    $('.foot').textContent=''
    Array.from(list.children).forEach((b,n)=>b.setAttribute('aria-current',n===i))
    const active=list.children[i];list.scrollTop=active.offsetTop-list.offsetTop-list.clientHeight/3
    list.scrollLeft=active.offsetLeft-list.offsetLeft
    $('#meta').textContent=`${set.dj}  /  ${pad(i+1)} of ${marks.length}  /  ${clock(t)}`
    $('h1').innerHTML=trackHeading(pair,esc)
    lanes=[];$('#lanes').replaceChildren();$('#lesson').textContent='Loading sources…'
    if(study)showStudy()
    if(t!=null){$('#loop').textContent=study?'↻ Loop':`↻ Loop ${Math.round(to-from)}s`;if(!follow)seek(position??from)}
    rememberStudy()
    const waves=await Promise.all(pair.map(waveform))
    if(token!==generation)return
    $('.foot').textContent='White ticks: Rekordbox bars · Gold flags: saved cues. '+(t!=null?
      'Brightness: audio similarity, not fader level. Drag the set to seek.':
      waves.some(w=>w?.source==='full')?'Select a point on a track or set extract to listen from there.':
      waves.some(w=>w?.source)?'Use Solo to hear the available preview.':'No source audio available.')
    if(study&&set.tracks[i+2])waveform(set.tracks[i+2])
    const notes=[],repeats=[]
    function lane(label,detail,color,canSeek){
      const row=document.createElement('div');row.className='lane'
      row.innerHTML=`<div><strong style="color:${color}">${label}</strong><small>${detail}</small></div><div class="strip"><canvas></canvas>${canSeek?'<i></i>':''}</div>`
      $('#lanes').append(row)
      if(canSeek)scrub(row.lastChild,from,to);else row.lastChild.style.cursor='default'
      return row
    }
    if(t!=null){
      const row=lane('SET　'+clock(from)+' – '+clock(to),'Recording · 3 bands','#eee',true)
      lanes.push([row.querySelector('canvas'),data.wave,'#a1adb4',from,to,data.duration,[],[],115])
    }
    pair.forEach((track,n)=>{
      const match=data?.matches[track.contentId],wf=waves[n],deck=n?'B':'A'
      if(study){
        const path=study.paths.slice(study.origin,study.origin+study.count).map(p=>p[n])
        const rate=study.bpm/track.bpm
        const hits=path.flatMap((p,k)=>p?[p[0]-k*bar()*rate]:[]).sort((a,b)=>a-b)
        const pos=hits[Math.floor(hits.length/2)],ok=wf&&hits.length>=3
        const [label,detail]=deckLabel({...track,hasWaveform:!!wf,setBpm:study.bpm},n,rate,ok,Math.max(0,pos),exact,esc)
        const row=lane(label,detail,n?'#ffad75':'#73d6eb',true)
        deckViews.push({row,wf,status:row.querySelector('small').lastChild.textContent})
        if(ok){
          lanes.push([row.querySelector('canvas'),wf.bars,n?'#ff995d':'#58cce7',pos,pos+(to-from)*rate,wf.durationSec,wf.downbeats,wf.cues,31,path])
          soloControl(row,deck,track.contentId,rate,()=>{
            const x=(video.currentTime-from)/bar(),k=Math.floor(x+.00001),hit=study.paths[study.origin+k]?.[n]
            return hit?hit[0]+(x-k)*bar()*rate:pos+x*bar()*rate
          })
        }else{
          if(!track.unidentified)row.querySelector('small').lastChild.textContent+=' · set audio'
          deckViews[n].status=row.querySelector('small').lastChild.textContent
          lanes.push([row.querySelector('canvas'),data.wave,'#81858e',from,to,data.duration,[],[],115])
        }
        return
      }
      const nearest=match?.lines.reduce((a,b)=>!a||Math.abs(b[0]-t)<Math.abs(a[0]-t)?b:a,null)
      const rate=nearest?.[2],pos=nearest?.[1]+(t-nearest?.[0])*rate
      const ok=t!=null&&wf&&nearest&&Math.abs(nearest[0]-t)<=20&&pos>=0&&pos<wf.durationSec
      const [label,detail]=deckLabel({...track,hasWaveform:!!wf},n,rate,ok,pos,exact,esc)
      const row=lane(label,detail,n?'#ffad75':'#73d6eb',ok)
      if(!wf)return
      lanes.push([row.querySelector('canvas'),wf.bars,n?'#ff995d':'#58cce7',ok?pos+(from-t)*rate:0,ok?pos+(to-t)*rate:wf.durationSec,wf.durationSec,wf.downbeats,wf.cues,31,ok?match.similarity?.[t]:null])
      if(ok){
        const sourceBar=wf.downbeats.findLastIndex(b=>b<=pos)+1
        notes.push(`${deck} at ${exact(pos)}${sourceBar?' (bar '+sourceBar+')':''}, ${rate>=1?'+':''}${((rate-1)*100).toFixed(1)}%.`)
        row.firstChild.querySelector('small').title=`Projected at tracklist time ${clock(t)}. Replays may shift the cue.`
        soloControl(row,deck,track.contentId,rate,()=>pos+((video.currentTime>=from&&video.currentTime<to?video.currentTime:t)-t)*rate)
      }else if(wf.source){
        const kind=track.tier==='excerpt'?'Set extract':'Full track'
        row.querySelector('small').lastChild.textContent=wf.source==='drop'?'Preview · unaligned':kind+' · unaligned'
        soloControl(row,deck,track.contentId,1,()=>0,wf)
      }else{
        row.querySelector('small').lastChild.textContent='Waveform only · no audio'
      }
      for(const [start,bars] of match?.repeats||[]) if(!n)repeats.push(`<button data-time="${start}">${clock(start)} · ${bars}-bar repeat?</button>`)
    })
    if(study){
      savedLanes=lanes.map(x=>x.slice());liveBar=null;paint();tick()
      if(previousTop!=null&&!rolling){
        const [a,b]=deckViews.map(d=>d.row),timing={duration:650,easing:'cubic-bezier(.2,.75,.25,1)'}
        a.animate([{transform:`translateY(${previousTop-a.getBoundingClientRect().top}px)`,filter:'hue-rotate(180deg)'},{transform:'none',filter:'none'}],timing)
        b.animate([{transform:'translateY(45%)',opacity:0},{transform:'none',opacity:1}],timing)
        $('h1').animate([{opacity:.35},{opacity:1}],timing)
      }
      return
    }
    if(t==null){
      $('#lesson').innerHTML='<div class="cap">Source comparison</div><p>These tracks are in playlist order. Their timing in the mix is unknown.</p>'+
        (waves.some(w=>w?.source)?'<p>Solo plays one source at its original tempo. It won’t move the set or change your cues.</p>':'')
      paint();return
    }
    $('#lesson').innerHTML=
      `<div class="cap">${notes.length===2?'Projected alignment':notes.length?'Partial match':'Source comparison'}</div><p>${notes.length?`At ${clock(t)}: ${notes.join(' ')}`:'No reliable source alignment at this marker. Use the track grids and cues independently.'}</p>
      <p>${notes.length===2?'Match the pitches, then check the downbeats by ear.':'Don’t assume the playlist boundary is the actual mix point.'} EQ and fader moves unverified.</p>
      ${repeats.length?`<small>Possible repeats in A, including earlier in the set</small><div>${repeats.join(' ')}</div>`:''}`
    $('#lesson').querySelectorAll('button').forEach(b=>b.onclick=()=>{clearLoop();seek(+b.dataset.time)})
    paint();tick()
  }
  picker.onchange=()=>open()
  const saved=history.state?.boothStudy
  if(sets.some(s=>s.id===saved?.id&&s.tracks.length>1)&&(saved.sec==null||studies[saved.id]))picker.value=saved.id
  else if(sets.some(s=>s.id===radar))picker.value=radar
  open(saved)
}
