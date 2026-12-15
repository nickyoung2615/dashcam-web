'use strict';
const $ = id => document.getElementById(id);
const GB = 1e9;
const mb = n => (n / 1e6).toFixed(0) + ' MB';
const gb = n => (n / GB).toFixed(2) + ' GB';
const pad = n => String(n).padStart(2, '0');
const hms = s => [s / 3600, s / 60 % 60, s % 60].map(x => pad(Math.floor(x))).join(':');
const stamp = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/* ---------- 設定與紀錄（都只存在這支手機） ---------- */
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const store = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const opt = Object.assign({ burn: true, audio: false, talk: true, seg: 60, rate: 8, max: 4, g: 2.5 }, load('opt', {}));
for (const [id, key] of [['optBurn', 'burn'], ['optAudio', 'audio'], ['optTalk', 'talk'], ['optSeg', 'seg'], ['optRate', 'rate'], ['optMax', 'max'], ['optG', 'g']]) {
  const el = $(id), box = el.type === 'checkbox';
  box ? el.checked = opt[key] : el.value = String(opt[key]);
  el.onchange = () => { opt[key] = box ? el.checked : +el.value; store('opt', opt); };
}
let logs = load('log', []);
let runs = load('runs', []);
function log(msg) {
  logs.push(stamp() + ' ' + msg);
  logs = logs.slice(-400);
  store('log', logs);
  $('live').textContent = msg;
  if (!$('tab-check').hidden) renderReport();
}
addEventListener('error', e => log('程式錯誤：' + e.message));
addEventListener('unhandledrejection', e => log('程式錯誤：' + (e.reason?.message || e.reason)));

/* ---------- 影片庫：每 5 秒寫一塊，中途當掉最多少掉最後幾秒 ---------- */
let dbp;
function openDB() {
  return dbp ||= new Promise((ok, no) => {
    const r = indexedDB.open('dashcam', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('segs', { keyPath: 'id' });
      r.result.createObjectStore('chunks');
      r.result.createObjectStore('fill');
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function tx(stores, mode, fn) {
  const db = await openDB();
  return new Promise((ok, no) => {
    const t = db.transaction(stores, mode);
    const req = fn(t);
    t.oncomplete = () => ok(req?.result);
    t.onabort = t.onerror = () => no(t.error || new Error('寫入中斷'));
  });
}
const chunkRange = id => IDBKeyRange.bound([id, 0], [id, 1e9]);
const allSegs = () => tx('segs', 'readonly', t => t.objectStore('segs').getAll());
const delSeg = id => tx(['segs', 'chunks'], 'readwrite', t => { t.objectStore('segs').delete(id); t.objectStore('chunks').delete(chunkRange(id)); });
async function segBlob(s) {
  const parts = await tx('chunks', 'readonly', t => t.objectStore('chunks').getAll(chunkRange(s.id)));
  return new Blob(parts, { type: s.mime });
}
function putChunk(seg, i, blob) {
  return tx(['segs', 'chunks'], 'readwrite', t => {
    t.objectStore('chunks').put(blob, [seg.id, i]);
    t.objectStore('segs').put({ ...seg });
  });
}
const saveSeg = seg => tx('segs', 'readwrite', t => t.objectStore('segs').put({ ...seg }));
// 超過上限就刪最舊、沒鎖住的那段；正在錄的不刪
async function trim(limit) {
  const segs = await allSegs();
  let total = segs.reduce((a, s) => a + s.bytes, 0), n = 0;
  for (const s of segs) {
    if (total <= limit) break;
    if (s.locked || s.id === cur?.seg.id) continue;
    await delSeg(s.id); total -= s.bytes; n++;
  }
  if (n && run) run.deleted += n;
  return n;
}

/* ---------- 錄影 ---------- */
const cam = $('cam'), burn = $('burn'), ctx = burn.getContext('2d', { alpha: false });
const MIMES = ['video/mp4;codecs=avc1.640028', 'video/mp4', 'video/webm'];
let recording = false, busy = false, stream = null, out = null, cur = null, run = null;
let cfg = null, frames = 0, lastFrames = 0, stalled = 0, queue = Promise.resolve(), fails = 0;

async function openCamera() {
  stream?.getTracks().forEach(t => t.stop());
  stream = await navigator.mediaDevices.getUserMedia({
    audio: cfg.audio,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } },
  });
  const v = stream.getVideoTracks()[0];
  v.onmute = () => event('鏡頭被系統暫停');
  v.onunmute = () => log('鏡頭恢復');
  v.onended = () => event('鏡頭被系統關閉');
  cam.srcObject = stream;
  await cam.play();
  $('stageMsg').hidden = true;
  const s = v.getSettings();
  run.camera = `${s.width}x${s.height} ${Math.round(s.frameRate || 0)}fps`;
  if (cfg.burn) {
    burn.width = 1920; burn.height = 1080; draw();
    out = burn.captureStream(30);
    stream.getAudioTracks().forEach(t => out.addTrack(t));
  } else out = stream;
}
function draw() {
  const w = cam.videoWidth, h = cam.videoHeight;
  if (!w) return;
  const k = Math.min(1920 / w, 1080 / h), dw = w * k, dh = h * k;
  if (dw < 1919 || dh < 1079) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 1920, 1080); }
  ctx.drawImage(cam, (1920 - dw) / 2, (1080 - dh) / 2, dw, dh);
  const text = stamp() + '   ' + (kmh == null ? '-- km/h' : kmh + ' km/h');
  ctx.font = '600 40px -apple-system, sans-serif';
  ctx.lineWidth = 7; ctx.strokeStyle = '#000'; ctx.fillStyle = '#fff';
  ctx.strokeText(text, 36, 1044); ctx.fillText(text, 36, 1044);
}
function onFrame() {
  if (stream) { frames++; if (cfg?.burn && recording) draw(); }
  cam.requestVideoFrameCallback(onFrame);
}
if (cam.requestVideoFrameCallback) cam.requestVideoFrameCallback(onFrame);

function startSegment() {
  const mime = MIMES.find(m => MediaRecorder.isTypeSupported(m)) || '';
  const rec = new MediaRecorder(out, { ...(mime && { mimeType: mime }), videoBitsPerSecond: cfg.rate * 1e6 });
  const seg = { id: Date.now(), end: 0, bytes: 0, locked: false, mime: (rec.mimeType || mime).split(';')[0], run: run.id };
  const me = { rec, seg, f0: frames, t0: performance.now() };
  let i = 0;
  rec.ondataavailable = e => {
    if (!e.data.size) return;
    const n = i++;
    seg.bytes += e.data.size; me.run.bytes += e.data.size;
    queue = queue.then(() => putChunk(seg, n, e.data)).then(() => { fails = 0; }, async err => {
      event('影片寫入失敗：' + (err?.name || err));
      const freed = await trim(Math.max(0, (await allSegs()).reduce((a, s) => a + s.bytes, 0) - 3e8));
      if (freed) await putChunk(seg, n, e.data).catch(() => fails++); else fails++;
      if (fails >= 3 && recording) { log('連續寫不進去，停止錄影'); stopRec(); }
    });
  };
  me.run = run;
  rec.onerror = e => event('錄影元件錯誤：' + (e.error?.name || '不明'));
  me.done = new Promise(ok => {
    rec.onstop = () => {
      const sec = (performance.now() - me.t0) / 1000, fps = (frames - me.f0) / sec;
      seg.end = Date.now(); seg.fps = +fps.toFixed(1);
      me.run.segs++;
      if (sec > 10) me.run.minFps = Math.min(me.run.minFps, seg.fps);
      queue = queue.then(() => saveSeg(seg)).then(() => trim(cfg.max * GB)).catch(e => event('整理影片失敗：' + (e?.name || e)));
      queue.then(ok);
    };
  });
  rec.start(5000);
  return me;
}
// 換段：同一刻停舊的、開新的，量中間空了多久
function rotate() {
  const old = cur, t = performance.now();
  if (old.rec.state !== 'inactive') old.rec.stop();
  cur = startSegment();
  cur.rec.onstart = () => { run.maxGap = Math.max(run.maxGap, Math.round(performance.now() - t)); };
}
function event(msg) { if (run && recording) run.events++; log(msg); }

async function startRec() {
  if (busy || recording || filling || dualing) return;
  busy = true; $('btnRec').disabled = true;
  // 這幾個授權 iOS 規定要在點擊當下要求，不能先 await 別的
  const motion = askMotion();
  say('開始錄影');
  navigator.storage?.persist?.().then(renderCaps).catch(() => {});
  cfg = { ...opt };
  run = { id: Date.now(), start: stamp(), sec: 0, segs: 0, bytes: 0, minFps: 999, maxGap: 0, deleted: 0, events: 0, impacts: 0, maxG: 0, onSec: 0, onFrames: 0, darkSec: 0, darkFrames: 0, spoken: 0, camera: '', cfg };
  try {
    await motion; watchGPS();
    await openCamera();
    cur = startSegment();
    recording = true; stalled = 0; lastFrames = frames; t0 = lastTick = performance.now(); fails = 0;
    document.body.classList.add('recording');
    $('btnRec').textContent = '停止錄影';
    await keepAwake();
    log('開始錄影 ' + run.camera);
  } catch (e) {
    closeCamera(); run = null; cur = null;
    log(e.name === 'NotAllowedError' ? '沒有鏡頭權限，請到「設定」允許這個網頁使用相機' : '無法開始錄影：' + (e.message || e.name));
  }
  busy = false; $('btnRec').disabled = false;
}
async function stopRec() {
  if (busy || !recording) return;
  busy = true; recording = false; lightUp();
  const c = cur;
  if (c.rec.state !== 'inactive') c.rec.stop();
  await Promise.race([c.done, new Promise(r => setTimeout(r, 8000))]);
  closeCamera();
  wake?.release().catch(() => {}); wake = null;
  saveRun(); cur = null;
  document.body.classList.remove('recording');
  $('btnRec').textContent = '開始錄影'; $('recTime').textContent = '未錄影';
  log('停止錄影，共 ' + hms(run.sec)); run = null; busy = false;
}
function closeCamera() {
  stream?.getTracks().forEach(t => { t.onended = t.onmute = null; t.stop(); });
  stream = out = null; cam.srcObject = null;
  $('stageMsg').hidden = false;
}
function saveRun() { runs = runs.filter(r => r.id !== run.id).concat(run).slice(-20); store('runs', runs); }

// 鏡頭被系統收走之後重新打開
async function recover() {
  if (!recording || busy || document.hidden) return;
  busy = true;
  try {
    if (cur.rec.state !== 'inactive') cur.rec.stop();
    await openCamera();
    cur = startSegment(); stalled = 0;
    log('已重新接上鏡頭');
  } catch (e) { log('重新接鏡頭失敗：' + (e.name || e)); }
  busy = false;
}

let t0 = 0, lastTick = 0, lastTalk = 0;
setInterval(() => {
  if (!recording) return;
  const now = performance.now(), dt = (now - lastTick) / 1000, df = frames - lastFrames;
  lastTick = now; lastFrames = frames;
  if (dt > 5) event(`網頁被系統停了 ${Math.round(dt)} 秒`);
  run.sec = Math.round((now - t0) / 1000);
  const k = $('dark').hidden ? 'on' : 'dark';
  run[k + 'Sec'] += dt; run[k + 'Frames'] += df;
  $('recTime').textContent = hms(run.sec);
  stalled = df ? 0 : stalled + 1;
  if (stalled === 5) event('畫面停住 5 秒');
  if (stalled >= 5 && stalled % 10 === 5) recover();
  if (!busy && cur.rec.state === 'inactive') recover();
  else if (!busy && now - cur.t0 >= cfg.seg * 1000) rotate();
  if (cfg.talk && run.sec - lastTalk >= 120) { lastTalk = run.sec; say('測試，前方五百公尺有測速照相'); }
  if (run.sec < lastTalk) lastTalk = 0;
  if (run.sec % 10 === 0) saveRun();
}, 1000);

/* ---------- 螢幕常亮、關螢幕 ---------- */
let wake = null;
async function keepAwake() {
  if (!('wakeLock' in navigator)) return log('這支手機不支援螢幕常亮，請把自動鎖定設成「永不」');
  if (wake && !wake.released) return;
  try {
    wake = await navigator.wakeLock.request('screen');
    wake.onrelease = () => { if (recording) event('螢幕常亮被系統取消'); };
  } catch (e) { event('螢幕常亮失敗：' + e.name); }
}
document.addEventListener('visibilitychange', () => {
  if (!recording) return;
  if (document.hidden) { event('離開畫面（切換 App 或鎖屏）'); saveRun(); return; }
  log('回到畫面'); keepAwake();
  const v = stream?.getVideoTracks()[0];
  setTimeout(() => { if (recording && (!v || v.readyState === 'ended' || v.muted)) recover(); }, 2000);
});
function lightUp() { $('dark').hidden = true; }
$('btnDark').onclick = () => { $('dark').hidden = false; };
$('dark').onclick = lightUp;

/* ---------- GPS、碰撞、語音 ---------- */
let kmh = null, gpsOn = false, gpsAt = 0, gpsAcc = null;
function watchGPS() {
  if (gpsOn || !navigator.geolocation) return;
  gpsOn = true;
  navigator.geolocation.watchPosition(p => {
    const s = p.coords.speed;
    kmh = s == null || s < 0 ? null : Math.round(s * 3.6);
    gpsAt = Date.now(); gpsAcc = Math.round(p.coords.accuracy);
    $('speed').textContent = kmh ?? '--';
  }, e => { log('定位失敗：' + ['', '沒有權限', '收不到訊號', '逾時'][e.code]); if (e.code === 1) gpsOn = false; },
  { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}
setInterval(() => { if (gpsAt && Date.now() - gpsAt > 10000) { kmh = null; $('speed').textContent = '--'; } }, 2000);

let motionOn = false, lastHit = 0;
async function askMotion() {
  if (motionOn || !window.DeviceMotionEvent) return;
  try {
    const p = DeviceMotionEvent.requestPermission ? await DeviceMotionEvent.requestPermission() : 'granted';
    if (p !== 'granted') return log('沒有動作感測權限，碰撞鎖檔不會作用');
    motionOn = true; addEventListener('devicemotion', onMotion);
  } catch (e) { log('動作感測失敗：' + e.name); }
}
function onMotion(e) {
  const a = e.acceleration;
  if (!recording || !run || !a || a.x == null) return;
  const g = Math.hypot(a.x, a.y, a.z) / 9.81;
  if (g > run.maxG) run.maxG = +g.toFixed(2);
  if (g >= cfg.g && Date.now() - lastHit > 10000) {
    lastHit = Date.now(); run.impacts++;
    lockCurrent(`碰撞 ${g.toFixed(1)} G，已鎖住這段`); say('偵測到碰撞，影片已鎖住');
  }
}
function lockCurrent(msg) {
  if (!cur || !recording) return log('沒有在錄影');
  const seg = cur.seg;
  seg.locked = true;
  queue = queue.then(() => saveSeg(seg)).catch(() => event('鎖住失敗'));
  log(msg);
}
function say(text) {
  if (!window.speechSynthesis) return log('這支手機不支援語音');
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'zh-TW';
  const v = speechSynthesis.getVoices().find(v => v.lang.replace('_', '-') === 'zh-TW');
  if (v) u.voice = v;
  u.onend = () => { if (run) run.spoken++; };
  u.onerror = e => log('語音失敗：' + e.error);
  speechSynthesis.speak(u);
}

/* ---------- 影片頁 ---------- */
let playURL = null, saveFile = null;
async function renderClips() {
  const segs = (await allSegs()).reverse();
  $('clipSum').textContent = segs.length ? `${segs.length} 段，共 ${gb(segs.reduce((a, s) => a + s.bytes, 0))}。鎖住的不會被自動刪除。` : '還沒有影片。';
  $('clips').replaceChildren(...segs.map(s => {
    const li = document.createElement('li'), d = document.createElement('div'), sm = document.createElement('small');
    const live = s.id === cur?.seg.id;
    d.textContent = (s.locked ? '🔒 ' : '') + stamp(new Date(s.id));
    sm.textContent = live ? '錄影中' : `${s.cut || !s.end ? '沒有正常結束' : hms((s.end - s.id) / 1000)}，${mb(s.bytes)}` + (s.fps ? `，每秒 ${s.fps} 張` : '');
    d.append(sm); li.append(d);
    if (!live) for (const [t, fn] of [['播放', () => play(s)], [s.locked ? '解鎖' : '鎖住', async () => { s.locked = !s.locked; await saveSeg(s); renderClips(); }],
      ['刪除', async () => { if (confirm('刪除這段影片？刪掉就救不回來。')) { await delSeg(s.id); renderClips(); } }]]) {
      const b = document.createElement('button'); b.textContent = t; b.onclick = fn; li.append(b);
    }
    return li;
  }));
}
async function play(s) {
  const blob = await segBlob(s);
  if (playURL) URL.revokeObjectURL(playURL);
  playURL = URL.createObjectURL(blob);
  const ext = s.mime.includes('mp4') ? 'mp4' : 'webm';
  saveFile = new File([blob], `行車_${stamp(new Date(s.id)).replace(/[: ]/g, '-')}.${ext}`, { type: s.mime });
  $('player').src = playURL; $('player').hidden = false;
  $('player').onerror = () => log('這段影片播不出來');
  $('btnSave').hidden = !navigator.canShare?.({ files: [saveFile] });
  $('player').scrollIntoView({ block: 'nearest' });
  $('player').play().catch(() => {});
}
$('btnSave').onclick = () => navigator.share({ files: [saveFile] }).then(() => log('影片已分享'), e => { if (e.name !== 'AbortError') log('存檔失敗：' + e.name); });

/* ---------- 檢查頁 ---------- */
const standalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
async function capList() {
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const persisted = await navigator.storage?.persisted?.().catch(() => null);
  const yes = b => b ? '可以' : '不支援';
  return [
    ['從主畫面打開', standalone() ? '是' : '否，請先加入主畫面'],
    ['錄影格式', window.MediaRecorder ? MIMES.find(m => MediaRecorder.isTypeSupported(m)) || '不支援' : '不支援'],
    ['燒字到畫面', yes(burn.captureStream && cam.requestVideoFrameCallback)],
    ['螢幕常亮', yes('wakeLock' in navigator)],
    ['碰撞感測', yes('DeviceMotionEvent' in window)],
    ['語音', yes('speechSynthesis' in window)],
    ['系統給的空間', est ? gb(est.quota) : '查不到'],
    ['已經用掉', est ? gb(est.usage) : '查不到'],
    ['影片不會被系統清掉', persisted == null ? '查不到' : persisted ? '已取得保證' : '還沒有保證'],
  ];
}
async function renderCaps() {
  const list = await capList();
  $('caps').replaceChildren(...list.flatMap(([k, v]) => {
    const a = document.createElement('dt'), b = document.createElement('dd');
    a.textContent = k; b.textContent = v; return [a, b];
  }));
}
const ASKS = [['voice', '錄影中的語音', ['聽得清楚', '太小聲', '沒聲音']], ['heat', '手機溫度', ['正常', '溫熱', '很燙', '跳出過熱警告']], ['dark', '關螢幕後', ['全黑', '有漏光', '自己亮了']], ['power', '插車充時電量', ['會增加', '持平', '往下掉']]];
const ans = load('ans', {});
function renderAsks() {
  $('asks').replaceChildren(...ASKS.map(([k, q, os]) => {
    const d = document.createElement('div'), p = document.createElement('div'), r = document.createElement('div');
    p.textContent = q; r.className = 'row';
    r.append(...os.map(o => {
      const b = document.createElement('button'); b.textContent = o; b.setAttribute('aria-pressed', ans[k] === o);
      b.onclick = () => { ans[k] = o; store('ans', ans); renderAsks(); renderReport(); }; return b;
    }));
    d.append(p, r); return d;
  }));
}
async function reportText() {
  const f = (n, s) => s > 1 ? (n / s).toFixed(1) : '無';
  return ['行車記錄器測試報告 ' + stamp(), navigator.userAgent, '',
    ...(await capList()).map(([k, v]) => k + '：' + v),
    '空間測試：' + load('fillResult', '還沒測'), '前後鏡頭同時開：' + load('dualResult', '還沒測'), '定位誤差：' + (gpsAcc == null ? '沒有資料' : gpsAcc + ' 公尺'), '',
    ...ASKS.map(([k, q]) => q + '：' + (ans[k] || '還沒填')), '',
    ...runs.slice(-8).map(r => `[${r.start}] 錄 ${hms(r.sec)}，${r.segs} 段，${gb(r.bytes)}，${r.camera}\n  設定：燒字 ${r.cfg.burn ? '開' : '關'}、聲音 ${r.cfg.audio ? '開' : '關'}、${r.cfg.rate} Mbps\n  每秒張數：亮 ${f(r.onFrames, r.onSec)}、關螢幕 ${f(r.darkFrames, r.darkSec)}、最差一段 ${r.minFps === 999 ? '無' : r.minFps}\n  關螢幕 ${hms(r.darkSec)}，換段最長空 ${r.maxGap} 毫秒，循環刪除 ${r.deleted} 段\n  中斷 ${r.events} 次，碰撞 ${r.impacts} 次，最大 ${r.maxG} G，語音播完 ${r.spoken} 次`),
    '', ...logs.slice(-120)].join('\n');
}
async function renderReport() { $('report').textContent = await reportText(); }
$('btnShare').onclick = () => {
  const text = $('report').textContent;   // 先算好，iOS 要在點擊當下就叫分享
  if (navigator.share) navigator.share({ title: '行車記錄器測試報告', text }).catch(() => {});
  else navigator.clipboard.writeText(text).then(() => log('報告已複製'));
};
$('btnClearLog').onclick = () => { if (!recording && confirm('清除測試紀錄？影片不會刪。')) { logs = []; runs = []; store('log', logs); store('runs', runs); renderReport(); } };
$('btnVoice').onclick = () => say('前方五百公尺有測速照相，速限六十');

let filling = false;
$('btnFill').onclick = async () => {
  if (filling) { filling = false; return; }
  if (recording || busy || dualing) { $('fillMsg').textContent = '請先停止錄影。'; return; }
  filling = true; $('btnFill').textContent = '停止測試';
  navigator.storage?.persist?.().catch(() => {});
  const size = 64e6, buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 65536) crypto.getRandomValues(buf.subarray(i, Math.min(i + 65536, size)));
  let total = 0, why = '到 8 GB 都寫得進去';
  try {
    for (let i = 0; total < 8 * GB; i++) {
      if (!filling) { why = '手動停止'; break; }
      buf[i] ^= 255;
      await tx('fill', 'readwrite', t => t.objectStore('fill').put(new Blob([buf]), i));
      total += size; $('fillMsg').textContent = '已寫入 ' + gb(total);
    }
  } catch (e) { why = '寫不進去（' + (e?.name || e) + '）'; }
  const res = `${gb(total)}，${why}`;
  store('fillResult', res); $('fillMsg').textContent = '清除測試資料中';
  await tx('fill', 'readwrite', t => t.objectStore('fill').clear()).catch(() => {});
  filling = false; $('btnFill').textContent = '測儲存空間上限'; $('fillMsg').textContent = '結果：' + res;
  log('空間測試：' + res); renderCaps(); renderReport();
};

/* 前後鏡頭同時開：先開後鏡頭、再開前鏡頭，數 6 秒內兩邊各收到幾張。
   開得起來不算數，iOS 可能只是把第一顆靜音，所以一定要數張數 */
let dualing = false;
$('btnDual').onclick = async () => {
  if (recording || busy || filling || dualing) { $('dualMsg').textContent = '請先停止錄影或其他測試。'; return; }
  dualing = true; $('btnDual').disabled = true; $('dual').hidden = false;
  $('dualMsg').textContent = '測試中，請等 10 秒';
  const open = [], sleep = ms => new Promise(r => setTimeout(r, ms));
  const start = async (facing, el) => {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { exact: facing }, width: { ideal: 1280 }, height: { ideal: 720 } } });
    const c = { s, el, n: 0, track: s.getVideoTracks()[0] };
    open.push(c); el.srcObject = s;
    const tick = () => { c.n++; if (dualing) el.requestVideoFrameCallback(tick); };
    el.requestVideoFrameCallback(tick);
    await Promise.race([el.play(), sleep(3000)]);
    return c;
  };
  let res, step = '後鏡頭';
  try {
    const back = await start('environment', $('dualBack')); await sleep(1000);
    step = '前鏡頭';
    const front = await start('user', $('dualFront')); await sleep(1000);
    const b0 = back.n, f0 = front.n; await sleep(6000);
    const b = (back.n - b0) / 6, f = (front.n - f0) / 6;
    const st = c => c.track.readyState === 'ended' ? '被關掉' : c.track.muted ? '被暫停' : '開著';
    res = (b >= 10 && f >= 10 ? '可以' : '不行') + `（後鏡頭每秒 ${b.toFixed(1)} 張、${st(back)}；前鏡頭每秒 ${f.toFixed(1)} 張、${st(front)}）`;
  } catch (e) { res = `測不出來，${step}打不開（${e.name || e}）`; }
  dualing = false;
  open.forEach(c => { c.track.stop(); c.el.srcObject = null; });
  $('dual').hidden = true; $('btnDual').disabled = false;
  store('dualResult', res); $('dualMsg').textContent = '結果：' + res;
  log('前後鏡頭同時開：' + res); renderReport();
};

/* ---------- 開機 ---------- */
$('btnRec').onclick = () => recording ? stopRec() : startRec();
$('btnLock').onclick = () => lockCurrent('已鎖住這段');
document.querySelectorAll('nav button').forEach(b => b.onclick = () => {
  document.querySelectorAll('nav button').forEach(x => x === b ? x.setAttribute('aria-current', 'page') : x.removeAttribute('aria-current'));
  document.querySelectorAll('.tab').forEach(t => t.hidden = t.id !== 'tab-' + b.dataset.tab);
  if (b.dataset.tab !== 'clips') $('player').pause();
  if (b.dataset.tab === 'clips') renderClips();
  if (b.dataset.tab === 'check') { renderCaps(); renderAsks(); renderReport(); }
});
(async () => {
  window.speechSynthesis?.getVoices();
  tx('fill', 'readwrite', t => t.objectStore('fill').clear()).catch(() => {});
  const broken = (await allSegs()).filter(s => !s.end);
  if (broken.length) log(`上次沒有正常結束，有 ${broken.length} 段影片保留到中斷前`);
  for (const s of broken) if (s.id !== cur?.seg.id) { s.end = s.id + 1; s.cut = true; await saveSeg(s); }
})();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => log('離線功能失敗：' + e.name));
