import { groups, moves, dances, calmMoves, landing, summonDuration } from './motions.js'
import { Visit, towardsHand } from './visit.js'
import { Stage, avatarPoint, follow, outfits } from './stage.js'
import { focalPixels, solveCard, cardPlacement, project } from './spatial.js'
import { Effects } from './effects.js'
import { Camera, drawVideo } from './camera.js'
import { SignLatch } from './gestures.js'
import { CardLock, nearAvatar } from './tracking.js'
import { CardMotion } from './card-motion.js'
import { PreviewQuality, RenderClock } from './render-area.js'

const $ = (id) => document.getElementById(id)
const body = document.body,
  view = $('view')
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const seconds = () => performance.now() / 1000
const clamp = (v, min, max) => Math.max(min, Math.min(max, v))
let w, h, portrait, stage, toastId, speechId, animation
const findCard = '名刺の手前から斜めに、黒枠と白い余白を映してね'
const lock = new CardLock()
const motion = new CardMotion()
const renderClock = new RenderClock()
const signs = new SignLatch()
let mode = 'preview',
  marker = null,
  lostAt = -Infinity
let hands = false,
  tip = null,
  lastPoke = 0,
  hover = null,
  touch = null
let zoom = 1,
  free = null,
  loading = false,
  paused = false
let last = seconds()
let quality
const showRates = new URLSearchParams(location.search).get('fps') === '1'
const meter = showRates && document.createElement('div')
if (meter) {
  meter.id = 'rates'
  view.append(meter)
}
let windowStart = 0,
  videoStart = null,
  draws = 0,
  scans = 0,
  inferences = 0,
  replies = 0,
  waitingMs = 0,
  scanMs = 0,
  lastDraw = null,
  longestDrawGap = 0,
  longestScan = 0
const pos = { x: 0, y: 0, size: 0, card: null }
const effects = new Effects($('floor'), $('effects'))

function toast(message) {
  clearTimeout(toastId)
  $('notice').textContent = message
  $('notice').hidden = !message
  toastId = setTimeout(() => ($('notice').hidden = true), 4500)
}

function resetRates() {
  windowStart = performance.now()
  videoStart = camera.presented
  draws = scans = inferences = 0
  replies = waitingMs = scanMs = 0
  lastDraw = null
  longestDrawGap = longestScan = 0
  quality.reset()
}

function resolution() {
  const live = mode !== 'preview'
  stage.resize(w, h, live ? quality.still : quality.max, live)
  // Sparkles and fingertip feedback don't need the density of the face.
  effects.resize(w, h, Math.min(quality.max, live ? 1.5 : 2.25), mode === 'marker')
  renderClock.reset()
  resetRates()
  if (meter) meter.hidden = mode === 'preview' || mode === 'waiting'
}

function sampleRates(now) {
  const elapsed = (now - windowStart) / 1000
  if (elapsed < 1) return
  const fps = draws / elapsed
  if (meter) {
    const rate = (n) => Math.round(n / elapsed)
    const video = videoStart == null ? '—' : rate(camera.presented - videoStart)
    videoStart = camera.presented
    meter.textContent = `映像 ${video} fps　描画 ${rate(draws)} fps　名刺 ${rate(scans)}/秒　手 ${rate(inferences)}/秒`
    if (replies) {
      meter.textContent += `\n送信待ち ${Math.round(waitingMs / replies)} ms　名刺の処理 ${Math.round(scanMs / replies)} ms`
    }
    if (longestDrawGap && replies) {
      meter.textContent += `\n最長　描画間隔 ${Math.round(longestDrawGap)} ms　名刺の処理 ${Math.round(longestScan)} ms`
    }
    longestDrawGap = longestScan = 0
    replies = waitingMs = scanMs = 0
  }
  // Don't resize during acquisition, dialogs or when a background tab wakes.
  if (draws && elapsed < 2 && canInteract()) quality.sample(fps, reduced.matches)
  windowStart = now
  draws = scans = inferences = 0
}

function resize() {
  w = view.clientWidth
  h = view.clientHeight
  portrait = !(h <= 540 && w > h)
  quality = new PreviewQuality(w, h, devicePixelRatio)
  resolution()
  free = null
  tip = null
  lock.reset()
  signs.reset()
  if (mode === 'marker') {
    if (marker) lostAt = seconds()
    // A crop or result from the old viewport belongs to another projection.
    camera.track('marker', true)
    marker = null
    resetPlay()
    updateBar()
    $('snap').disabled = true
    $('finder').hidden = false
    body.dataset.tracked = 'false'
  }
}

function placement(now = performance.now()) {
  if (mode === 'marker' && marker) {
    return cardPlacement(motion.at(camera.frameAt ?? now), w, h, motion.latest.focal, zoom)
  }
  const top = document.querySelector('header').getBoundingClientRect().bottom
  const bottom =
    mode === 'preview'
      ? document.querySelector('.preview-controls').getBoundingClientRect().top
      : $('live').getBoundingClientRect().top
  const surface = portrait ? bottom - top : h - top
  const size = Math.min(surface * 0.795, w * 0.99, h * 0.74) * zoom * (mode === 'free' ? 0.6 : 1)
  const x = portrait ? w / 2 : (w - 140) / 2
  return {
    card: null,
    x: free?.x ?? x,
    y: free?.y ?? top + surface / 2 + size * 0.455,
    size,
  }
}

function appear(kind = 'change') {
  resetPlay()
  updateBar()
  const time = seconds()
  Object.assign(pos, placement())
  effects.bursts.length = 0
  if (!stage.actor) return
  stage.actor.resetGaze()
  stage.actor.spawn = kind === 'change' ? time : -Infinity
  if (kind === 'summon') {
    $('snap').disabled = true
    stage.actor.react('summon', time)
    body.dataset.action = 'summon'
  } else if (kind === 'change') {
    const center = project(pos, 0, 0.35)
    effects.burst(time, center.x, center.y, true)
  }
}

const visit = new Visit()
let avatar = pos
let medley = false,
  manualUntil = 0,
  nextIdle = 0,
  idleIndex = 0,
  arrival = 0
const canInteract = () => !paused && !document.querySelector('dialog[open]')
function setDance(on) {
  medley = on
  $('dance').setAttribute('aria-pressed', String(on))
  $('dance').querySelector('span').textContent = on ? 'おわる' : 'ダンス'
  $('dance')
    .querySelector('use')
    .setAttribute('href', on ? '#x' : '#dance-icon')
}
function resetPlay() {
  setDance(false)
  visit.reset()
  avatar = pos
  nextIdle = seconds() + 8
  manualUntil = 0
  $('say').hidden = true
  if (stage.actor) stage.actor.action = ''
  body.dataset.action = ''
  body.dataset.visiting = 'false'
}
function play(action, side = 1, source = 'button') {
  if (!stage.actor || mode === 'waiting' || (mode === 'marker' && !marker)) return
  const t = seconds()
  const hand = source === 'hand'
  if (hand && (medley || t < manualUntil || !canInteract())) return
  if (source === 'button') {
    setDance(false)
    manualUntil = t + moves[action].duration
  }
  if (source !== 'idle' && source !== 'cycle') lastPoke = t
  nextIdle = t + moves[action].duration + 7 + Math.random() * 5
  stage.actor.react(action, t, side)
  body.dataset.action = action
  if (source === 'idle' || source === 'cycle') return
  const burst = project(avatar, 0.21 * side, 0.63)
  effects.burst(t, burst.x, burst.y)
  const head = project(avatar, 0.29, 0.77)
  const say = $('say')
  say.textContent = moves[action].line
  say.style.left = clamp(head.x, 60, w - 60) + 'px'
  say.style.top = clamp(head.y, 105, h - 100) + 'px'
  say.hidden = false
  clearTimeout(speechId)
  speechId = setTimeout(() => (say.hidden = true), 1140)
}
function updatePlay(t, dt) {
  const actor = stage.actor
  const age = t - actor.start
  if (actor.action === 'summon' && age >= summonDuration(reduced.matches)) {
    actor.action = body.dataset.action = ''
  }
  if (medley && age >= moves[actor.action].duration) {
    play(dances[(dances.indexOf(actor.action) + 1) % dances.length], 1, 'cycle')
  }
  if (hover && t > hover.until) hover = null
  const interactive = canInteract()
  if (tip || touch || hover || medley || !interactive) nextIdle = Math.max(nextIdle, t + 7)
  if (t > nextIdle && !reduced.matches) {
    play(calmMoves[idleIndex++ % calmMoves.length], 1, 'idle')
  }
  const requested = actor.action === 'come' && age < 2.36
  const inFlight = actor.action === 'summon' && !reduced.matches && age < landing
  const available = !inFlight && !medley && t >= manualUntil && interactive && !touch
  const point = available ? towardsHand(pos, tip, w, h) : null
  const reached = visit.update(t, dt, pos, point, requested, reduced.matches)
  avatar = visit.placement(pos, w)
  const visiting = String(visit.offset.length() > 0.018)
  if (body.dataset.visiting !== visiting) body.dataset.visiting = visiting
  const focus = interactive && !inFlight && (touch || hover || (tip?.sign === 'point' ? tip : point))
  const local = focus ? avatarPoint(focus.x, focus.y, avatar, stage.angle + visit.heading) : null
  if (reached && tip?.sign !== 'point') {
    play(['hug', 'five', 'clap'][arrival++ % 3], Math.sign(local.x) || 1, 'hand')
  }
  if (local && focus === point && tip.sign !== 'point') local.palm = true
  if (
    available &&
    local &&
    tip?.sign === 'point' &&
    t - lastPoke >= 1.25 &&
    !(actor.action === 'poke' && actor.nearCheek) &&
    (local.distance ?? Math.abs(local.x)) < 0.44 &&
    local.y > 0.27 &&
    local.y < 1.02
  ) {
    play(local.y > 0.79 ? 'pet' : 'poke', Math.sign(local.x) || 1, 'hand')
  }
  return local
}
function updateBar() {
  const preview = mode === 'preview'
  const parent = preview ? document.querySelector('.preview-controls') : $('live')
  const bar = $('playbar')
  if (bar.parentNode !== parent) parent.prepend(bar)
  bar.hidden = !stage.actor || !(preview || mode === 'free' || marker)
  $('summon').disabled = bar.hidden
}
function setupMoves() {
  $('summon').onclick = () => {
    $('moves').close()
    if (mode === 'marker' && !marker) return
    appear('summon')
  }
  $('dance').onclick = () => {
    if (medley) {
      resetPlay()
      return
    }
    play(dances[0])
    setDance(true)
  }
  $('show-moves').onclick = () => {
    for (const button of $('move-list').querySelectorAll('button')) {
      button.setAttribute(
        'aria-pressed',
        String(
          stage.actor.action === button.dataset.move &&
            seconds() - stage.actor.start < moves[button.dataset.move].duration,
        ),
      )
    }
    $('moves').showModal()
  }
  for (const [label, list] of groups) {
    const title = document.createElement('h3')
    title.textContent = label
    const group = document.createElement('section')
    group.setAttribute('aria-label', label)
    for (const [action, name] of list) {
      const button = document.createElement('button')
      const img = document.createElement('img')
      img.loading = 'lazy'
      img.alt = ''
      img.src = './moves/' + action + '.webp'
      button.append(img, name)
      button.dataset.move = action
      button.onclick = () => {
        $('moves').close()
        play(action)
      }
      group.append(button)
    }
    $('move-list').append(title, group)
  }
}

function setMode(next) {
  const previous = mode
  mode = body.dataset.mode = next
  if (previous !== mode) resolution()
  $('live').hidden = next === 'preview'
  $('floor').hidden = next === 'marker'
  $('mode').hidden = next === 'waiting'
  $('mode').textContent = next === 'free' ? 'マーカーを探す' : 'マーカーなしで置く'
  $('snap').hidden = $('hand').hidden = next === 'waiting'
  $('snap').disabled = next !== 'free'
  $('finder').hidden = next !== 'marker'
  $('status').textContent =
    next === 'marker' ? findCard : next === 'waiting' ? 'カメラを許可してね。映像は端末内で処理するよ。' : ''
  $('say').hidden = true
  marker = free = tip = touch = hover = null
  lostAt = -Infinity
  resetPlay()
  updateBar()
  lock.reset()
  signs.reset()
  body.dataset.tracked = 'false'
  zoom = 1
  stage.angle = 0
  camera.track('marker', next === 'marker')
  if (next === 'free' || next === 'preview') appear()
}

function handEnabled(on) {
  hands = on
  signs.reset()
  tip = null
  $('hand').setAttribute('aria-pressed', String(on))
  $('hand').classList.toggle('busy', on)
  $('hand').setAttribute('aria-busy', String(on))
  camera.track('hand', on)
}

function exit() {
  camera.stop()
  handEnabled(false)
  setMode('preview')
  toast('')
}

const camera = new Camera($('feed'), {
  paused: () => paused,
  marker({ marker: target, ready, time }, frameAt, wait) {
    if (mode !== 'marker' || ready) return
    if (meter) {
      replies++
      waitingMs += wait
      const duration = performance.now() - time
      scanMs += duration
      longestScan = Math.max(longestScan, duration)
    }
    if (target) scans++
    const wasVisible = !!marker
    const video = $('feed')
    const focal = focalPixels(w, h, video.videoWidth, video.videoHeight)
    const pose =
      target &&
      solveCard(target.corners, w, h, focal, target.fromCode && marker ? motion.latest.rotation : null)
    const head = project(avatar, 0, 0.78)
    marker = lock.sample(
      pose ? target : null,
      performance.now(),
      nearAvatar(tip, avatar, head) || nearAvatar(tip?.palm, avatar, head) || nearAvatar(touch, avatar, head),
    )
    if (marker && marker === target) {
      if (!wasVisible || marker.reacquired) motion.hold()
      motion.sample({ ...pose, focal }, frameAt, marker.kind === 'frame' && !marker.fromCode)
      quality.track(marker, performance.now())
    } else motion.hold(camera.frameAt)
    const kind = marker?.kind || 'false'
    if (body.dataset.tracked !== kind) body.dataset.tracked = kind
    if (!marker) {
      const hint = target?.fromCode
        ? '黒い枠全体を映してね'
        : target?.printed
          ? '向きを確認中。少し近づいてQRを映してね'
          : findCard
      if ($('status').textContent !== hint) $('status').textContent = hint
    }
    if (wasVisible === !!marker) return lock.anchor
    if (marker) $('status').textContent = ''
    $('finder').hidden = !!marker
    if (!marker) $('snap').disabled = true
    signs.reset()
    // CardLock already absorbs momentary occlusion. If it actually released,
    // give the user a few seconds to reframe without starting a second show.
    if (marker) {
      // Exclude time spent looking for the card from the rendering budget.
      resetRates()
      appear(seconds() - lostAt < 4 ? 'resume' : 'summon')
    } else {
      lostAt = seconds()
      resetPlay()
      updateBar()
    }
    return lock.anchor
  },
  hand(data) {
    if (!data.ready) inferences++
    if (data.ready) {
      $('hand').classList.remove('busy')
      $('hand').setAttribute('aria-busy', 'false')
    } else if (data.tip) {
      const x = data.tip.x * w,
        y = data.tip.y * h
      tip = {
        x: tip ? 0.22 * tip.x + 0.78 * x : x,
        y: tip ? 0.22 * tip.y + 0.78 * y : y,
        palm: data.tip.palm && {
          x: tip?.palm ? 0.55 * tip.palm.x + 0.45 * data.tip.palm.x * w : data.tip.palm.x * w,
          y: tip?.palm ? 0.55 * tip.palm.y + 0.45 * data.tip.palm.y * h : data.tip.palm.y * h,
        },
        time: performance.now(),
        sign: data.tip.sign,
        misses: 0,
      }
      const action = signs.sample(tip.sign, tip.time)
      if (action) play(action, 1, 'hand')
    } else if (tip && ++tip.misses >= 2 && performance.now() - tip.time > 220) {
      tip = null
      signs.reset()
    }
  },
  error(message) {
    exit()
    toast(message)
  },
  markerError() {
    setMode('free')
    toast('マーカーを認識できないため、画面をタップして置けるモードにしたよ。')
  },
  handError() {
    handEnabled(false)
    toast('指先を検出できません。画面をタップして遊んでね。')
  },
})

function draw(now) {
  const t = now / 1000,
    dt = Math.min(0.1, Math.max(0.001, t - last))
  last = t
  if (tip && now - tip.time > 1500) tip = null
  const visible = mode === 'preview' || mode === 'free' || !!marker
  if (!visible && !pos.size) return
  if (visible) draws++
  if (meter && visible) {
    if (lastDraw != null) longestDrawGap = Math.max(longestDrawGap, now - lastDraw)
    lastDraw = now
  }
  if (!visible) {
    pos.size = 0
    pos.card = null
  } else follow(pos, placement(now), dt)
  if (!visible) avatar = pos
  const local = visible && stage.actor ? updatePlay(t, dt) : null
  const age = t - (stage.actor?.spawn ?? -1)
  const scale = reduced.matches || age >= 0.44 ? 1 : Math.max(0.02, 1 - Math.pow(1 - age / 0.44, 3))
  const base = { ...pos, size: pos.size * scale }
  const actual = { ...avatar, size: avatar.size * scale }
  if (visible && camera.active) {
    const ratio = quality.ratio(now)
    if (stage.pixelRatio !== ratio) stage.resize(w, h, ratio, true)
  }
  const cue = stage.draw(t, dt, actual, local, reduced.matches, visit, base)
  // Only enable the shutter after drawing a visible model, also on replay.
  if (visible && mode !== 'preview' && $('snap').disabled && (!cue || cue.scale >= 0.6)) {
    $('snap').disabled = false
  }
  effects.draw(
    t,
    base,
    visible ? touch || (tip?.sign === 'point' ? tip : null) : null,
    mode === 'preview',
    reduced.matches,
    actual,
    stage.actor,
    cue,
  )
}

// Animate the character at display cadence, but keep her feet on the
// video frame being shown, including on 60/120 Hz screens with 30 Hz video.
function frame(now) {
  if (!paused) {
    const time = performance.now()
    if (camera.active) {
      camera.tick(time, w / h)
      sampleRates(time)
    }
    if (renderClock.due(now, camera.active && !reduced.matches, marker && camera.presented)) draw(time)
  }
  animation = requestAnimationFrame(frame)
}

async function dress(index) {
  const { id, name } = outfits[index]
  if (loading || id === stage.id) return
  const first = !stage.actor
  loading = true
  $('dress').disabled = true
  try {
    await stage.load(id)
    $('dress').querySelector('span').textContent = name
    $('dress').setAttribute('aria-label', 'お着替え　' + name)
    document
      .querySelectorAll('#outfits button')
      .forEach((b, i) => b.setAttribute('aria-pressed', String(index === i)))
    body.dataset.outfit = id
    if (mode === 'preview') $('status').textContent = ''
    if (mode !== 'waiting' && (mode !== 'marker' || marker)) {
      appear(first && mode === 'preview' ? 'summon' : 'change')
    }
    $('start').disabled = false
  } catch (err) {
    console.error(err)
    if (!stage.actor) {
      if (mode === 'waiting') setMode('preview')
      $('status').textContent = 'お着替えボタンからもう一度試してね'
    }
    toast('衣装の読み込みに失敗しました')
  } finally {
    loading = false
    $('dress').disabled = false
  }
}

async function startCamera() {
  toast('')
  setMode('waiting')
  if (await camera.start()) {
    setMode('marker')
    handEnabled(true)
  }
}

function consumeCardLink() {
  if (location.hash !== '#card' || window.top !== window) return false
  // Consume the card link once. A reload or a history restore must not
  // reopen a camera that the visitor has already closed.
  try {
    history.replaceState(history.state, '', location.pathname + location.search)
    return true
  } catch {
    // In restricted webviews the normal start button is still available.
    return false
  }
}

async function launch() {
  if (!consumeCardLink()) {
    body.dataset.mode = mode
    return dress(0)
  }
  setMode('waiting')
  $('status').textContent = '名刺ARを準備中…'
  await dress(0)
  if (mode !== 'waiting') return
  function openCard() {
    // Closing the view or hiding it during the model download cancels launch.
    if (mode !== 'waiting') return
    if (document.hidden || !canInteract()) return setMode('preview')
    startCamera()
  }
  if (document.hidden) document.addEventListener('visibilitychange', openCard, { once: true })
  else openCard()
}

function wireControls() {
  setupMoves()
  $('start').onclick = startCamera
  $('hand').onclick = () => {
    handEnabled(!hands)
    toast(hands ? '指先を探しています' : '指先トラッキングをオフにしたよ')
  }
  $('exit').onclick = exit
  $('mode').onclick = () => {
    setMode(mode === 'free' ? 'marker' : 'free')
    if (mode === 'free') toast('置きたい場所をタップしてね')
  }
  for (const button of document.querySelectorAll('[data-action]')) {
    button.onclick = () => play(button.dataset.action)
  }
  $('guide').onclick = () => $('help-sheet').showModal()
  $('dress').onclick = () => $('closet').showModal()
  for (const button of document.querySelectorAll('[aria-controls="credits"]')) {
    button.onclick = () => $('credits').showModal()
  }
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.querySelector('.close').onclick = () => dialog.close()
    dialog.onclick = (e) => {
      if (e.target !== dialog) return
      const r = dialog.getBoundingClientRect()
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
        dialog.close()
    }
  }
  outfits.forEach(({ id, name, product, creator, booth }, i) => {
    const button = document.createElement('button')
    const img = document.createElement('img')
    img.src = './looks/' + id + '.png'
    img.loading = 'lazy'
    img.alt = ''
    button.append(img, name)
    button.onclick = () => {
      $('closet').close()
      dress(i)
    }
    $('outfits').append(button)

    const item = document.createElement('li')
    const title = document.createElement(booth ? 'a' : 'span')
    title.textContent = product
    if (booth) {
      title.href = 'https://booth.pm/ja/items/' + booth
      title.target = '_blank'
      title.rel = 'noopener noreferrer'
    }
    const author = document.createElement('small')
    author.textContent = creator
    item.append(img.cloneNode(), title, author)
    $('outfit-credits').append(item)
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && mode !== 'preview') exit()
  })
  window.addEventListener('pagehide', () => {
    exit()
    cancelAnimationFrame(animation)
  })
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) animation = requestAnimationFrame(frame)
  })
}

function wireGestures() {
  const points = new Map()
  let drag, baseDistance, initialZoom, hold
  function distance() {
    const [a, b] = [...points.values()]
    return Math.hypot(a.x - b.x, a.y - b.y)
  }
  view.oncontextmenu = (e) => e.preventDefault()
  view.onpointerleave = () => (hover = null)
  view.onpointerdown = (e) => {
    if (!pos.size) return
    clearTimeout(hold)
    hover = null
    view.setPointerCapture(e.pointerId)
    points.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (points.size === 1) {
      drag = { x: e.clientX, y: e.clientY, start: stage.angle, moved: false }
      // A drag rotates as before. Hold still first to guide her gaze.
      hold = setTimeout(() => {
        if (canInteract()) touch = points.get(e.pointerId)
      }, 260)
    } else {
      drag = touch = null
      baseDistance = Math.max(10, distance())
      initialZoom = zoom
    }
  }
  view.onpointermove = (e) => {
    const p = { x: e.clientX, y: e.clientY }
    if (!points.has(e.pointerId)) {
      if (!points.size && mode === 'preview' && e.pointerType === 'mouse' && !e.buttons)
        hover = { ...p, until: seconds() + 2.5 }
      return
    }
    points.set(e.pointerId, p)
    if (points.size === 2) {
      zoom = clamp((initialZoom * distance()) / baseDistance, 0.45, mode === 'preview' ? 1.25 : 1.7)
    } else if (touch) {
      touch = p
    } else if (drag) {
      const dx = p.x - drag.x
      if (Math.hypot(dx, p.y - drag.y) > 6) {
        clearTimeout(hold)
        drag.moved = true
      }
      if (drag.moved) stage.angle = drag.start + dx * 0.014
    }
  }
  view.onpointerup = (e) => {
    if (drag && !drag.moved && !touch && pos.size) {
      const p = avatarPoint(e.clientX, e.clientY, avatar, stage.angle + visit.heading)
      const halfWidth = p.y > 0.55 ? 0.25 : p.y > 0.28 ? 0.27 : 0.14
      if (mode === 'free' && (Math.abs(p.x) > halfWidth || p.y < 0 || p.y > 1)) {
        free = { x: clamp(e.clientX, 0.2 * pos.size, w - 0.2 * pos.size), y: Math.max(pos.size, e.clientY) }
        appear()
      } else {
        play(p.y > 0.8 ? 'pet' : p.y > 0.62 ? 'wink' : p.y < 0.28 ? 'jump' : 'poke', p.x >= 0 ? 1 : -1)
      }
    }
    end(e)
  }
  function end(e) {
    if (!points.delete(e.pointerId)) return
    clearTimeout(hold)
    touch = drag = null
  }
  view.onpointercancel = view.onlostpointercapture = end
}

function wirePhoto() {
  const dialog = $('photo')
  let file, url
  dialog.onclose = () => {
    if (url) URL.revokeObjectURL(url)
    $('shot').removeAttribute('src')
    $('download').removeAttribute('href')
    file = url = null
    paused = false
  }
  $('share').onclick = async () => {
    try {
      await navigator.share({ files: [file] })
    } catch (error) {
      if (error.name !== 'AbortError') $('share').hidden = true
    }
  }
  $('snap').onclick = () => {
    if (!camera.active || !stage.actor || !pos.size || paused) return
    const ticket = camera.ticket
    const image = document.createElement('canvas')
    image.width = Math.round(w * quality.photo)
    image.height = Math.round(h * quality.photo)
    const ctx = image.getContext('2d')
    try {
      paused = true
      lastDraw = null
      drawVideo(ctx, $('feed'))
      // Read WebGL in the render task, before the default framebuffer is cleared.
      if (mode !== 'marker') ctx.drawImage($('floor'), 0, 0, image.width, image.height)
      stage.photo(ctx)
      image.toBlob((blob) => {
        if (!blob || camera.ticket !== ticket) {
          paused = false
          if (!blob) toast('撮影できませんでした')
          return
        }
        url = URL.createObjectURL(blob)
        $('shot').src = $('download').href = url
        file = new File([blob], 'mini-chiffon.png', { type: blob.type })
        // File sharing is optional. A browser may expose canShare but reject
        // file queries. Keep the photo and download usable in that case.
        let share = false
        try {
          share = Boolean(navigator.share && navigator.canShare?.({ files: [file] }))
        } catch {}
        $('share').hidden = !share
        $('share').classList.toggle('main', share)
        $('download').classList.toggle('main', !share)
        $('download').classList.toggle('secondary', share)
        dialog.showModal()
      }, 'image/png')
    } catch {
      paused = false
      toast('撮影できませんでした。もう一度試してね。')
    }
  }
}

try {
  stage = new Stage($('model'))
  wireControls()
  wireGestures()
  wirePhoto()
  window.addEventListener('resize', resize)
  resize()
  launch()
  animation = requestAnimationFrame(frame)
} catch (error) {
  console.error(error)
  body.dataset.mode = 'preview'
  $('status').textContent = '3D表示を開始できません。WebGL 2対応のブラウザで開いてね。'
}
