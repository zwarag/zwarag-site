import { highway } from './drilla-road.js'

const $ = selector => document.querySelector(selector)
const deck = $('#deck')
const play = $('#play')
const beats = $('#beats')
const volume = $('#volume')
const notice = $('#notice')
const pads = Array.from({ length: 16 }, (_, i) => $(`[data-pad="${i}"]`))
const keys = pads.map(pad => pad.querySelector('kbd').textContent.toLowerCase())
const road = highway($('#road'), pads)
const root = '/drilla/game/'
const kit = root + 'cartridges/01-day-one-beats/'
let game, leds, songs, song, audio, lastTime, frame
let mode = 'loading'

async function bytes(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${response.status} ${url}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function load() {
  const [{ instance }, chart] = await Promise.all([
    bytes(root + 'web/mpc_quest.wasm').then(buffer => WebAssembly.instantiate(buffer)),
    bytes(kit + 'cartridge.json'), road.ready,
  ])
  game = instance.exports
  game.mq_init()
  leds = new Uint8Array(game.memory.buffer, game.mq_get_pad_leds(), 48)
  const transfer = new Uint8Array(game.memory.buffer, game.mq_io_buf_ptr(), game.mq_io_buf_cap())
  transfer.set(chart)
  if (!game.mq_prepare_cartridge(chart.length)) throw new Error('Unreadable kit')
  game.mq_commit_prepared_cartridge()
  const data = JSON.parse(new TextDecoder().decode(chart))
  await Promise.all([...data.kit, ...data.backing_kit].map(async sample => {
    const wav = await bytes(kit + sample.sample)
    transfer.set(wav)
    if (!game.mq_load_pad_wav(sample.slot ?? sample.pad, wav.length)) throw new Error(sample.sample)
  }))
  songs = data.lessons.map((chart, index) => ({...chart, index})).filter(s => s.mode === 'beat_highway')
  for (const [i, s] of songs.entries()) {
    s.name = s.title.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).replace('Dnb', 'DnB')
    s.number = String(i + 1).padStart(2, '0')
    beats.add(new Option(`${s.number} · ${s.name} — ${s.bpm} BPM`, i))
  }
  game.mq_finalize_kit()
  updateVolume()
  choose(0)
  notice.textContent = ''
  deck.querySelectorAll(':disabled').forEach(el => { el.disabled = false })
}

// Keep the synth and the output at the engine's native sample rate. The UA
// handles the device conversion. No promises or allocations on the audio path.
function sound() {
  if (!audio) {
    audio = new AudioContext({ sampleRate: 44100, latencyHint: 'interactive' })
    const stream = audio.createScriptProcessor(256, 0, 2)
    const left = new Float32Array(game.memory.buffer, game.mq_audio_l_ptr(), stream.bufferSize)
    const right = new Float32Array(game.memory.buffer, game.mq_audio_r_ptr(), stream.bufferSize)
    stream.onaudioprocess = ({outputBuffer}) => {
      game.mq_render_audio(stream.bufferSize)
      outputBuffer.copyToChannel(left, 0)
      outputBuffer.copyToChannel(right, 1)
    }
    stream.connect(audio.destination)
  }
  if (audio.state !== 'running') audio.resume()
}

let priorVolume = 75
function updateVolume() {
  const v = Number(volume.value)
  if (v > 0) priorVolume = v
  volume.style.setProperty('--level', `${v}%`)
  $('.mix').classList.toggle('muted', !v)
  const action = v ? 'Mute sound' : 'Unmute sound'
  $('#mute').title = action
  $('#mute').setAttribute('aria-label', action)
  game?.mq_knob_event(0, Math.round(v * 1.27))
}
volume.oninput = updateVolume
$('#mute').onclick = () => {
  volume.value = Number(volume.value) ? 0 : priorVolume
  updateVolume()
}

function state(next, message = '') {
  mode = next
  $('#hud').textContent = message
  play.classList.toggle('playing', next === 'playing')
  play.querySelector('span').textContent = {idle:'Play beat', playing:'Pause', paused:'Resume', results:'Play again'}[next]
  if (next !== 'playing') {
    cancelAnimationFrame(frame)
    for (const pad of pads) pad.classList.remove('cue')
  }
}
function choose(i) {
  song = songs[(i + songs.length) % songs.length]
  beats.value = songs.indexOf(song)
  $('#number').textContent = song.number
  $('#song').textContent = song.name
  $('#tempo').textContent = `${song.bpm} BPM`
  game.mq_arcade_select(song.index)
  state('idle')
  road.reset(song.notes)
}
beats.onchange = () => {
  choose(+beats.value)
  play.focus({preventScroll:true})
}
$('#previous').onclick = () => choose(+beats.value - 1)
$('#next').onclick = () => choose(+beats.value + 1)
$('#reset').onclick = () => choose(+beats.value)

// Score inputs at their event timestamps, not the last painted frame.
function advance(now) {
  if (mode !== 'playing' || now <= lastTime) return
  // The core caps each tick at 100 ms. Preserve elapsed time after a slow frame.
  while (now - lastTime > 100) {
    game.mq_tick(.1, 1)
    lastTime += 100
  }
  game.mq_tick((now - lastTime) / 1000, 1)
  lastTime = now
  if (game.mq_arcade_finished()) {
    state('results', `${game.mq_arcade_accuracy()}% accuracy\n${game.mq_arcade_hits()} of ${song.notes.length} hits`)
  }
}
function animate(now) {
  advance(now)
  if (mode !== 'playing') return
  road.draw(song.notes, game.mq_arcade_beat(), now, game)
  game.mq_get_pad_leds()
  for (let i = 0; i < pads.length; ++i) {
    const p = i * 3
    pads[i].classList.toggle('cue', Math.max(leds[p], leds[p + 1], leds[p + 2]) > 75)
  }
  frame = requestAnimationFrame(animate)
}
function transport() {
  if (mode === 'loading') return
  const now = performance.now()
  advance(now)
  if (mode === 'results') choose(+beats.value)
  if (mode !== 'playing') sound()
  game.mq_button_event(3, 1)
  game.mq_button_event(3, 0)
  if (mode === 'playing') state('paused', 'Paused')
  else {
    state('playing')
    document.dispatchEvent(new Event('beat-started'))
    lastTime = now
    animate(now)
    if (deck.getBoundingClientRect().bottom > innerHeight || deck.getBoundingClientRect().top < 0)
      deck.scrollIntoView({block:'center'})
  }
}
play.onclick = transport

const holds = new Map()
function strike(input, index, stamp) {
  if (mode === 'loading' || mode === 'paused' || holds.has(input)) return
  advance(stamp)
  if (mode === 'results') choose(+beats.value)
  sound()
  holds.set(input, index)
  pads[index].classList.add('down')
  game.mq_pad_event(index, 115, 1)
}
function release(input) {
  if (!holds.has(input)) return
  const index = holds.get(input)
  holds.delete(input)
  for (const held of holds.values()) if (held === index) return
  pads[index].classList.remove('down')
  game.mq_pad_event(index, 0, 0)
}
pads.forEach((pad, index) => {
  pad.onpointerdown = e => {
    if (e.button !== 0) return
    e.preventDefault()
    pad.setPointerCapture(e.pointerId)
    strike(e.pointerId, index, e.timeStamp)
  }
  pad.onlostpointercapture = pad.onpointercancel = pad.onpointerup = e => release(e.pointerId)
  pad.onclick = e => {
    if (e.detail !== 0) return
    strike('assist', index, e.timeStamp)
    release('assist')
  }
})
window.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey || $('dialog[open]') || mode === 'loading') return
  if (e.code === 'Space' && e.target !== beats) {
    e.preventDefault()
    if (!e.repeat) transport()
  } else if (e.key === 'Escape') {
    if (deck.classList.contains('expanded')) toggleSize()
    else if (!document.fullscreenElement) choose(+beats.value)
  } else if (!e.repeat) {
    const index = keys.indexOf(e.key.toLowerCase())
    if (index >= 0) {
      e.preventDefault()
      strike(e.code, index, e.timeStamp)
    }
  }
})
window.addEventListener('keyup', e => release(e.code))
function interrupt() {
  for (const input of holds.keys()) release(input)
  if (mode === 'playing') transport()
}
window.addEventListener('blur', interrupt)
document.addEventListener('visibilitychange', () => { if (document.hidden) interrupt() })
function sizeLabel() {
  const label = document.fullscreenElement || deck.classList.contains('expanded') ? 'Exit full screen' : 'Enter full screen'
  $('#expand').title = label
  $('#expand').setAttribute('aria-label', label)
}
function toggleSize() {
  if (!document.fullscreenEnabled || deck.classList.contains('expanded')) {
    deck.classList.toggle('expanded')
    sizeLabel()
  } else if (document.fullscreenElement) document.exitFullscreen()
  else deck.requestFullscreen().catch(() => {
    deck.classList.add('expanded')
    sizeLabel()
  })
}
document.addEventListener('fullscreenchange', sizeLabel)
$('#expand').onclick = toggleSize
for (const opener of document.querySelectorAll('[data-dialog]')) {
  const modal = document.getElementById(opener.dataset.dialog)
  opener.onclick = () => { interrupt(); modal.showModal() }
  modal.onclick = e => {
    if (e.target !== modal) return
    const rect = modal.getBoundingClientRect()
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)
      modal.close()
  }
}
load().catch(error => {
  console.error(error)
  notice.innerHTML = 'Could not load Beat Highway. <a href="/drilla/play/">Reload</a>'
})
