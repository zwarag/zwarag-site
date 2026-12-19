// Positions are in the game's beat clock. The browser never grades a strike.
const colors = ['#56f7ff', '#ffbc49', '#ff5fbd', '#a8fa73']
const judgments = ['', 'ON TIME', 'EARLY', 'LATE', 'MISS']
const inks = ['', '#64fc9e', '#599aff', '#ffe448', '#ff4f72']
const vanishing = 172
const target = 388
const center = 320
const lookahead = 3.25

// A straight final stretch keeps the opening over the dot through impact.
function pitch(y) {
  return Math.min(140, 39 + Math.max(0, y - vanishing) * 0.53)
}
function height(ahead) {
  const t = ahead / lookahead
  return target - (target - vanishing) * t * (1.65 - .65 * t)
}

export function highway(canvas, pads) {
  const ctx = canvas.getContext('2d')
  const horizon = new Image()
  horizon.src = '/drilla/sunset.png'
  const keys = pads.map(pad => pad.querySelector('kbd').textContent)
  const impacts = pads.map(() => ({grade: 0, until: 0}))
  let first = 0

  function line(x, y, x2, y2, color, width = 2) {
    ctx.strokeStyle = color
    ctx.lineWidth = width
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x2, y2)
    ctx.stroke()
  }
  function label(text, x, y, size, color) {
    ctx.fillStyle = color
    ctx.font = `bold ${size}px monospace`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(text, x, y)
  }

  // Cache the scenery and rails once. Only the beat grid, notes and results move.
  const backdrop = document.createElement('canvas')
  backdrop.width = canvas.width
  backdrop.height = canvas.height
  const ground = ctx.createLinearGradient(0, vanishing, 0, 448)
  ground.addColorStop(0, '#4d206a')
  ground.addColorStop(.24, '#22134b')
  ground.addColorStop(1, '#090b25')
  function buildRoad() {
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(horizon, 0, 0, 640, vanishing)
    ctx.fillStyle = ground
    ctx.fillRect(0, vanishing, 640, 448 - vanishing)
    for (let i = -10; i <= 10; i++) {
      line(center + i * 22, vanishing, center + i * 178, 448, '#8e36a1')
    }
    for (let y = vanishing + 4; y < 448; y += (y - vanishing) * .28 + 2) line(0, y, 640, y, '#9631ae')
    for (let i = 0; i < 4; ++i) {
      ctx.beginPath()
      ctx.moveTo(center + (i - 2) * 39, vanishing)
      ctx.lineTo(center + (i - 1) * 39, vanishing)
      ctx.lineTo(center + (i - 1) * 140, 363)
      ctx.lineTo(center + (i - 1) * 140, 448)
      ctx.lineTo(center + (i - 2) * 140, 448)
      ctx.lineTo(center + (i - 2) * 140, 363)
      ctx.fillStyle = i % 2 ? '#111535' : '#17193e'
      ctx.fill()
    }
    for (let i = -2; i <= 2; i++) {
      const rail = Math.abs(i) === 2
      for (const offset of rail ? [Math.sign(i) * 11, 0] : [0]) {
        const ink = !rail ? '#56528b' : offset ? '#ff4fbb' : '#6afaff'
        ctx.shadowBlur = rail ? 9 : 0
        ctx.shadowColor = ink
        const x = center + i * 140 + offset
        line(center + i * 39 + offset * .25, vanishing, x, 364, ink, rail ? 4 : 2)
        line(x, 363, x, 448, ink, rail ? 4 : 2)
      }
    }
    ctx.shadowBlur = 0
    backdrop.getContext('2d').drawImage(canvas, 0, 0)
  }

  function drawNote(pad, ahead) {
    const y = height(ahead)
    const width = pitch(y)
    const x = center + (pad % 4 - 1.5) * width
    const color = colors[pad >> 2]
    const half = width * .41
    const size = width * .15
    ctx.globalAlpha = Math.min(1, (lookahead - ahead) * 4)
    ctx.shadowColor = color
    ctx.shadowBlur = 15
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.moveTo(x - half + 6, y - size)
    ctx.lineTo(x + half - 6, y - size)
    ctx.lineTo(x + half, y + size)
    ctx.lineTo(x - half, y + size)
    ctx.closePath()
    ctx.moveTo(x + size * .5, y)
    ctx.arc(x, y, size * .5, 0, Math.PI * 2)
    ctx.fill('evenodd')
    ctx.shadowBlur = 0
    ctx.fillStyle = '#ffffff88'
    ctx.fillRect(x - half + 6, y - size, 2 * half - 12, 3)
    ctx.fillStyle = '#00003055'
    ctx.fillRect(x - half, y + size - 4, 2 * half, 5)
    label(keys[pad], x - half * .57, y + 1, Math.max(16, size * 1.5), '#071431')
    ctx.globalAlpha = 1
  }

  function draw(notes, beat, now, game) {
    ctx.drawImage(backdrop, 0, 0)
    for (let b = Math.ceil(beat * 2); b < (beat + lookahead) * 2; ++b) {
      const y = height(b / 2 - beat)
      const half = pitch(y) * 2 - 3
      if (y < target - 24) line(center - half, y, center + half, y, b % 2 ? '#302b5c' : '#494272', b % 8 ? 2 : 4)
    }
    if (game) {
      while (first < notes.length) {
        const grade = game.mq_arcade_judgment(first)
        if (!grade) break
        const impact = impacts[notes[first++].pad]
        impact.grade = grade
        impact.until = now + 430
      }
      // A chord's second pad may be hit while the first one is still pending.
      if (first < notes.length) {
        for (let i = first + 1; i < notes.length && notes[i].beat === notes[first].beat; ++i) {
          const grade = game.mq_arcade_judgment(i)
          if (grade) {
            impacts[notes[i].pad].grade = grade
            impacts[notes[i].pad].until = now + 430
          }
        }
      }
      if (beat < 0) label(Math.ceil(-beat), center, 60, 64, '#fff')
      else label(`${game.mq_arcade_hits()} / ${notes.length}`, center, 33, 25, '#fff')
    }
    for (let i = 0; i < 4; ++i) {
      const x = center + (i - 1.5) * 140
      ctx.lineWidth = 3
      ctx.strokeStyle = '#d7d9ff'
      ctx.strokeRect(x - 60, target - 24, 120, 48)
      for (let pad = i; pad < 16; pad += 4) {
        const {grade, until} = impacts[pad]
        if (now >= until) continue
        ctx.globalAlpha = Math.min(1, (until - now) / 160)
        ctx.fillStyle = inks[grade]
        if (grade === 2 || grade === 3) ctx.fillRect(x - 60, target + (grade === 2 ? -27 : 17), 120, 10)
        else ctx.fillRect(x - 60, target - 24, 120, 48)
        label(judgments[grade], x, 431, 21, inks[grade])
        ctx.globalAlpha = 1
      }
      ctx.fillStyle = '#fff'
      ctx.beginPath()
      ctx.arc(x, target, 6, 0, Math.PI * 2)
      ctx.fill()
    }
    let last = first
    while (last < notes.length && notes[last].beat - beat <= lookahead) ++last
    for (let i = last - 1; i >= first; --i) {
      if (!game || !game.mq_arcade_judgment(i)) drawNote(notes[i].pad, notes[i].beat - beat)
    }
  }
  return {
    ready: horizon.decode().then(buildRoad), draw,
    reset(notes) {
      first = 0
      for (const impact of impacts) impact.until = 0
      draw(notes, -.52, 0, null)
    },
  }
}
