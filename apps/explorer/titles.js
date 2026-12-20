function trackHeading(pair,esc){
  return pair.map((track,n)=>{
    const genre=track.tagCategories?.genre?.join(' / ')
    return `<span class="track-title deck-${n?'b':'a'}">${esc(track.title)}<span class="track-artist">${esc(track.artist)}${genre?` <span class="track-genre">· ${esc(genre)}</span>`:''}</span></span>`
  }).join('<span class="track-arrow">→</span>')
}

function deckLabel(track,n,rate,ok,pos,exact,esc){
  const deck=n?'B':'A',cls='deck-'+deck.toLowerCase()
  if(track.unidentified)return [`<span class="${cls}">Track ${deck}</span>`,`<span class="deck-tempo ${cls}"><span><b>${track.setBpm.toFixed(1)}</b>Set BPM</span></span>Set recording · ID unknown`]
  const status=ok?`≈ ${esc(exact(pos))}`:track.tier==='excerpt'?'Set extract':track.hasWaveform===false?'No waveform':'Full track · unaligned'
  const source=esc(track.bpm||'–')
  const set=ok&&track.bpm&&Number.isFinite(rate)?(track.bpm*rate).toFixed(1):'–'
  const tempo=`<span class="deck-tempo ${cls}"><span><b>${source}</b>Source BPM</span> → <span><b>${set}</b>Set BPM</span></span>`
  return [`<span class="${cls}">Track ${deck}</span>`,tempo+status]
}
