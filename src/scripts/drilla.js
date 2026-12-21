import { highway } from './drilla-road.js'

const $ = selector => document.querySelector(selector)
const deck = $('#deck')
const play = $('#play')
const beats = $('#beats')
const listen = $('#listen')
const cue = $('#cue')
const progress = $('#progress')
const speeds = [...document.querySelectorAll('[data-speed]')]
const volume = $('#volume')
const notice = $('#notice')
const pads = Array.from({ length: 16 }, (_, i) => $(`[data-pad="${i}"]`))
const keys = pads.map(pad => pad.querySelector('kbd').textContent.toLowerCase())
const road = highway($('#road'), pads)
const root = '/drilla/game/'
const kit = root + 'cartridges/01-day-one-beats/'
let game, songs, song, audio, lastTime, frame
let speed = speeds.findIndex(button => button.getAttribute('aria-pressed') === 'true')
let lastCount, lastHits
let mode = 'loading'

async function bytes(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${response.status} ${url}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function load() {
  const [{ instance }, chart] = await Promise.all([
    bytes(root + 'web/mpc_quest.wasm?v=drilla-practice').then(buffer => WebAssembly.instantiate(buffer)),
    bytes(kit + 'cartridge.json'), road.ready,
  ])
  game = instance.exports
  game.mq_init()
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
  songs = []
  for (const [index, lesson] of data.lessons.entries()) {
    if (lesson.mode !== 'beat_highway') continue
    lesson.index = index
    songs.push(lesson)
  }
  let group
  for (const [i, s] of songs.entries()) {
    s.name = s.title.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).replace('Dnb', 'DnB')
    s.number = String(i + 1).padStart(2, '0')
    if (!group || s.tier !== songs[i - 1].tier) {
      group = document.createElement('optgroup')
      group.label = `Level ${s.tier}`
      beats.append(group)
    }
    group.append(new Option(`${s.number} · ${s.name} — ${s.bpm} BPM`, i))
  }
  game.mq_finalize_kit()
  updateVolume()
  let lastBeat, lastSpeed
  try {
    lastBeat = localStorage.getItem('drilla.play.beat')
    lastSpeed = localStorage.getItem('drilla.play.speed')
  } catch { /* Storage is optional in private browsing. */ }
  choose(Math.max(0, songs.findIndex(s => s.id === lastBeat)))
  const preset = speeds.findIndex(button => button.dataset.speed === lastSpeed)
  if (preset >= 0) setSpeed(preset)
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

// Button IDs from the MPC bridge. Demo and Play start separate runs.
const DEMO = 1, PLAY = 2, PAUSE = 3, SLOWER = 6, FASTER = 7
function press(button) {
  game.mq_button_event(button, 1)
  game.mq_button_event(button, 0)
}
function tempo() {
  $('#tempo').textContent = `${Math.round(song.bpm * speeds[speed].dataset.speed / 100)} BPM`
}
function setSpeed(index) {
  if (speed === index) return
  advance(performance.now())
  speeds[speed].setAttribute('aria-pressed', 'false')
  while (speed !== index) {
    press(index < speed ? SLOWER : FASTER)
    speed += Math.sign(index - speed)
  }
  speeds[speed].setAttribute('aria-pressed', 'true')
  tempo()
}
speeds.forEach((button, index) => {
  button.onclick = () => setSpeed(index)
})

function state(next) {
  mode = next
  deck.dataset.mode = mode
  const taking = mode === 'playing' || mode === 'paused'
  const results = mode === 'results'
  play.querySelector('span').textContent = {idle:'Play beat', demo:'Play beat', playing:'Pause', paused:'Resume', results:'Try again'}[mode]
  listen.querySelector('span').textContent = taking ? 'Restart' : mode === 'demo' ? 'Stop' : 'Listen'
  $('#grades').hidden = $('#continue').hidden = !results
  if (mode === 'paused') {
    $('#headline').textContent = 'Paused'
    $('#detail').textContent = song.subtitle
  }
  if (mode !== 'playing' && mode !== 'demo') {
    cancelAnimationFrame(frame)
    road.clearPads()
  }
}
function reset() {
  for (const input of holds.keys()) release(input)
  game.mq_arcade_select(song.index)
  state('idle')
  cue.textContent = song.subtitle
  progress.textContent = ''
  road.reset(song.notes)
}
function choose(i) {
  const index = (i + songs.length) % songs.length
  song = songs[index]
  beats.value = index
  $('#number').textContent = `${song.number}/${songs.length}`
  $('#song').textContent = song.name
  tempo()
  reset()
}
beats.onchange = () => {
  choose(+beats.value)
  play.focus({preventScroll:true})
}
$('#previous').onclick = () => choose(+beats.value - 1)
$('#next').onclick = () => choose(+beats.value + 1)
$('#continue').onclick = () => {
  choose(+beats.value + 1)
  play.focus({preventScroll:true})
}

function results() {
  const counts = [0, 0, 0, 0, 0]
  for (let i = 0; i < song.notes.length; ++i) ++counts[game.mq_arcade_judgment(i)]
  $('#early').textContent = counts[2]
  $('#exact').textContent = counts[1]
  $('#late').textContent = counts[3]
  $('#miss').textContent = counts[4]
  $('#headline').textContent = `${game.mq_arcade_accuracy()}% accuracy`
  $('#detail').textContent = `${game.mq_arcade_hits()} of ${song.notes.length} hits · ${$('#tempo').textContent}`
  state('results')
  // Keep the summary visible while players try the pads before their next take.
  game.mq_arcade_select(song.index)
}

// Score inputs at their event timestamps, not the last painted frame.
function advance(now) {
  if ((mode !== 'playing' && mode !== 'demo') || now <= lastTime) return
  // The core caps each tick at 100 ms. Preserve elapsed time after a slow frame.
  while (now - lastTime > 100) {
    game.mq_tick(.1, 1)
    lastTime += 100
  }
  game.mq_tick((now - lastTime) / 1000, 1)
  lastTime = now
  // Watch mode returns to the lesson intro, not the results screen.
  if (mode === 'demo') {
    if (!game.mq_arcade_demo_active()) reset()
  } else if (game.mq_arcade_finished()) results()
}
function animate(now) {
  advance(now)
  const demo = mode === 'demo'
  if (mode !== 'playing' && !demo) return
  const beat = game.mq_arcade_beat()
  const count = beat < 0 ? Math.floor(beat) : Math.min(song.bars, Math.floor(beat / 4) + 1)
  if (count !== lastCount) {
    cue.textContent = count < 0 ? `Count in · ${-count}` : `Bar ${count}/${song.bars}`
    lastCount = count
  }
  const hits = demo || beat < 0 ? -1 : game.mq_arcade_hits()
  if (hits !== lastHits) {
    progress.textContent = demo ? 'Listening' : hits < 0 ? 'Hit on the dots' : `${hits}/${song.notes.length} hits`
    lastHits = hits
  }
  road.draw(song.notes, beat, now, game, demo)
  frame = requestAnimationFrame(animate)
}
function start(demo = false) {
  const resume = mode === 'paused'
  sound()
  press(resume ? PAUSE : demo ? DEMO : PLAY)
  state(demo ? 'demo' : 'playing')
  if (!resume && !demo) {
    try {
      localStorage.setItem('drilla.play.beat', song.id)
      localStorage.setItem('drilla.play.speed', speeds[speed].dataset.speed)
    } catch { /* Play even if the browser blocks storage. */ }
    document.dispatchEvent(new Event('beat-started'))
  }
  lastCount = lastHits = null
  lastTime = performance.now()
  animate(lastTime)
  const rect = deck.getBoundingClientRect()
  if (rect.bottom > innerHeight || rect.top < 0) deck.scrollIntoView({block:'center'})
}
function pause() {
  advance(performance.now())
  if (mode !== 'playing') return
  press(PAUSE)
  state('paused')
}
function transport() {
  if (mode === 'playing') return pause()
  if (mode === 'results' || mode === 'demo') reset()
  start()
}
play.onclick = transport
listen.onclick = () => {
  const previous = mode
  if (previous !== 'idle') reset()
  if (previous !== 'demo') start(previous === 'idle' || previous === 'results')
}

const holds = new Map()
function strike(input, index, stamp) {
  if (mode === 'loading' || mode === 'paused' || holds.has(input)) return
  advance(stamp)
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
  if (e.metaKey || e.ctrlKey || e.altKey || $('dialog[open]') || mode === 'loading' || e.target === beats) return
  if (e.code === 'Space') {
    e.preventDefault()
    if (!e.repeat) transport()
  } else if (e.key === 'Escape') {
    if (deck.classList.contains('expanded')) toggleSize()
    else if (!document.fullscreenElement) reset()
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
  if (mode === 'playing') pause()
  else if (mode === 'demo') reset()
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
const guide = $('#guide')
$('#help').onclick = () => { interrupt(); guide.showModal() }
guide.onclick = e => {
  if (e.target !== guide) return
  const rect = guide.getBoundingClientRect()
  if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)
    guide.close()
}
load().catch(error => {
  console.error(error)
  notice.innerHTML = 'Could not load Beat Highway. <a href="/drilla/play/">Reload</a>'
})
