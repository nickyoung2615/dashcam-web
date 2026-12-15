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
const DEF = { res: 1080, q: 2, audio: false, seg: 60, cam: 'environment', auto: true, stop: 5, dark: 0, hit: 1, cams: true, range: 500, tol: 5, time: true, speed: true, pos: false, max: 8 };
const opt = { ...DEF };
const saved = load('opt', {});
for (const key in DEF) {
  const el = $('opt' + key[0].toUpperCase() + key.slice(1)), box = el.type === 'checkbox';
  const read = () => box ? el.checked : typeof DEF[key] === 'number' ? +el.value : el.value;
  const ok = key in saved && (box ? typeof saved[key] === 'boolean' : [...el.options].some(o => o.value === String(saved[key])));
  if (ok) opt[key] = saved[key];
  box ? el.checked = opt[key] : el.value = String(opt[key]);
  el.onchange = () => {
    opt[key] = read(); store('opt', opt);
    if (key === 'cam' && stream && !recording) standby();
    if (key === 'max') trim(opt.max * GB).then(showUsed);
    if (key === 'auto') showArm();
  };
}
// 每秒幾百萬位元：解析度 × 畫質
const RATES = { 1080: [5, 8, 12], 720: [3, 5, 8] };
let logs = load('log', []);
let runs = load('runs', []);
let toastT;
function log(msg) {
  logs.push(stamp() + ' ' + msg);
  logs = logs.slice(-400);
  store('log', logs);
  $('toast').textContent = msg; $('toast').hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { $('toast').hidden = true; }, 5000);
  if (!$('pgCheck').hidden) renderReport();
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
    video: { facingMode: { ideal: cfg.cam }, width: { ideal: cfg.res * 16 / 9 }, height: { ideal: cfg.res }, frameRate: { ideal: 30, max: 30 } },
  });
  const v = stream.getVideoTracks()[0];
  v.onmute = () => event('鏡頭被系統暫停');
  v.onunmute = () => log('鏡頭恢復');
  v.onended = () => event('鏡頭被系統關閉');
  cam.srcObject = stream;
  await cam.play();
  showArm();
  if (!run) return;   // 待命時只看畫面
  const s = v.getSettings();
  run.camera = `${s.width}x${s.height} ${Math.round(s.frameRate || 0)}fps`;
  if (cfg.burn) {
    sizeBurn(); draw();
    out = burn.captureStream(30);
    stream.getAudioTracks().forEach(t => out.addTrack(t));
  } else out = stream;
}
// 直放就錄直的，橫放就錄橫的；只在換段時改，錄到一半改尺寸檔案會壞
const upright = () => cam.videoHeight > cam.videoWidth;
function sizeBurn() {
  const long = Math.round(cfg.res * 16 / 9), up = upright();
  burn.width = up ? cfg.res : long; burn.height = up ? long : cfg.res;
}
let posText = '';
function draw() {
  const w = cam.videoWidth, h = cam.videoHeight, W = burn.width, H = burn.height;
  if (!w) return;
  const k = Math.min(W / w, H / h), dw = w * k, dh = h * k;
  if (dw < W - 1 || dh < H - 1) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }
  ctx.drawImage(cam, (W - dw) / 2, (H - dh) / 2, dw, dh);
  const u = cfg.res / 1080;
  ctx.font = `600 ${40 * u}px -apple-system, sans-serif`;
  ctx.lineWidth = 7 * u; ctx.strokeStyle = '#000'; ctx.fillStyle = '#fff';
  const text = [cfg.time && stamp(), cfg.speed && (kmh ?? '--') + ' km/h', cfg.pos && posText].filter(Boolean);
  const lines = W < H ? text.reverse() : [text.join('   ')];   // 直放太窄，一項一行
  lines.forEach((t, i) => { const y = H - (36 + i * 52) * u; ctx.strokeText(t, 36 * u, y); ctx.fillText(t, 36 * u, y); });
}
function onFrame() {
  if (stream) { frames++; if (recording && cfg.burn) draw(); }
  cam.requestVideoFrameCallback(onFrame);
}
if (cam.requestVideoFrameCallback) cam.requestVideoFrameCallback(onFrame);

const tc = document.createElement('canvas');
function thumb() {
  const w = cam.videoWidth, h = cam.videoHeight, k = Math.min(192 / w, 192 / h);
  if (!w) return '';
  tc.width = w * k; tc.height = h * k;
  tc.getContext('2d').drawImage(cam, 0, 0, tc.width, tc.height);
  return tc.toDataURL('image/jpeg', .6);
}
function startSegment() {
  const mime = MIMES.find(m => MediaRecorder.isTypeSupported(m)) || '';
  const rec = new MediaRecorder(out, { ...(mime && { mimeType: mime }), videoBitsPerSecond: cfg.rate * 1e6 });
  const seg = { id: Date.now(), end: 0, bytes: 0, locked: false, mime: (rec.mimeType || mime).split(';')[0], run: run.id, thumb: thumb() };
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
// 手機橫直轉了：舊的那段完整收尾之後才能改尺寸，不然檔案會壞
async function turn() {
  busy = true;
  const c = cur;
  if (c.rec.state !== 'inactive') c.rec.stop();
  await Promise.race([c.done, new Promise(r => setTimeout(r, 4000))]);
  out.getVideoTracks().forEach(t => t.stop());
  sizeBurn(); draw();
  out = burn.captureStream(30);
  stream.getAudioTracks().forEach(t => out.addTrack(t));
  cur = startSegment();
  busy = false;
}
function event(msg) { if (run && recording) run.events++; log(msg); }

async function startRec(auto) {
  if (busy || recording || filling) return;
  busy = true; $('btnRec').disabled = true; clearTimeout(standbyT);
  // 動作感測 iOS 規定要在點擊當下要求，不能先 await 別的
  const motion = askMotion();
  say(auto ? '開始自動錄影' : '開始錄影');
  navigator.storage?.persist?.().then(renderCaps).catch(() => {});
  cfg = { ...opt, rate: RATES[opt.res][opt.q - 1], burn: opt.time || opt.speed || opt.pos };
  run = { id: Date.now(), start: stamp(), auto: !!auto, sec: 0, segs: 0, bytes: 0, minFps: 999, maxGap: 0, deleted: 0, events: 0, impacts: 0, maxG: 0, onSec: 0, onFrames: 0, darkSec: 0, darkFrames: 0, spoken: 0, alerts: 0, camera: '', cfg };
  try {
    await motion; watchGPS();
    await openCamera();
    cur = startSegment();
    recording = true; moved = !!auto; stillAt = Date.now(); touchedAt = Date.now(); stalled = 0; lastFrames = frames; t0 = lastTick = performance.now(); fails = 0;
    document.body.classList.add('recording');
    recBtn();
    await keepAwake();
    log((auto ? '自動開始錄影 ' : '開始錄影 ') + run.camera);
  } catch (e) {
    closeCamera(); run = null; cur = null;
    log(e.name === 'NotAllowedError' ? '沒有鏡頭權限，請到「設定」允許這個網頁使用相機' : '無法開始錄影：' + (e.message || e.name));
  }
  busy = false; $('btnRec').disabled = false; showArm();
}
async function stopRec(auto) {
  if (busy || !recording) return;
  busy = true; recording = false;
  // 自己按停止的，3 分鐘內不要又自動錄起來
  if (!auto) holdUntil = Date.now() + 180000;
  const c = cur;
  if (c.rec.state !== 'inactive') c.rec.stop();
  await Promise.race([c.done, new Promise(r => setTimeout(r, 8000))]);
  closeCamera();
  saveRun(); cur = null;
  document.body.classList.remove('recording');
  recBtn(); $('recTime').textContent = '未錄影';
  log((auto ? '停車，自動停止錄影，共 ' : '停止錄影，共 ') + hms(run.sec)); run = null; busy = false; showArm();
}
function closeCamera() {
  stream?.getTracks().forEach(t => { t.onended = t.onmute = null; t.stop(); });
  stream = out = null; cam.srcObject = null;
}
function recBtn() {
  $('btnRec').replaceChildren($(recording ? 'icSquare' : 'icCircle').content.cloneNode(true), Object.assign(document.createElement('span'), { textContent: recording ? '停止' : '錄影' }));
}

/* ---------- 待命與自動錄影 ----------
   iOS 的鏡頭、動作感測、語音都要先有一次點擊。待命那一下把授權全部要完，
   開車時自動開始就不會跳出詢問視窗。鏡頭亮 1 分鐘讓人對好角度，之後關掉省電。 */
let armed = false, holdUntil = 0, fastN = 0, moved = false, stillAt = 0, touchedAt = 0, standbyT;
function showArm() {
  $('arm').hidden = recording || !!stream;
  $('arm').textContent = armed && opt.auto ? '待命中，車速超過 10 km/h 自動錄影。點一下看鏡頭畫面' : opt.auto ? '點一下畫面，開始待命' : '點一下看鏡頭畫面';
}
async function standby() {
  if (busy || recording) return;
  busy = true;
  const motion = askMotion();
  if (!armed && voiced) say(opt.auto ? '開始待命' : '準備好了');
  watchGPS();
  cfg = { ...opt, audio: opt.audio, burn: false };
  try { await motion; await openCamera(); armed = true; keepAwake(); }
  catch (e) { closeCamera(); log(e.name === 'NotAllowedError' ? '沒有鏡頭權限，請到「設定」允許這個網頁使用相機' : '鏡頭打不開：' + (e.message || e.name)); }
  busy = false; showArm();
  clearTimeout(standbyT);
  standbyT = setTimeout(() => { if (!recording && !busy) { closeCamera(); showArm(); } }, 60000);
}
$('arm').onclick = standby;
function autoTick() {
  document.body.classList.toggle('quiet', recording && Date.now() - touchedAt > 5000);
  if (document.hidden || busy) return;
  fastN = kmh != null && kmh > 10 ? fastN + 1 : 0;
  if (!recording) {
    if (armed && opt.auto && fastN >= 3 && Date.now() > holdUntil && $('pgSet').hidden && $('pgPlay').hidden) startRec(true);
    return;
  }
  if (kmh != null && kmh > 10) moved = true;
  // 隧道裡收不到定位不算停車；連續 20 分鐘沒訊號才算
  if (kmh == null ? Date.now() - gpsAt < 1200000 : kmh > 3) stillAt = Date.now();
  if (opt.stop && moved && Date.now() - stillAt > opt.stop * 60000) stopRec(true);
  if (opt.dark && $('dark').hidden && Date.now() - touchedAt > opt.dark * 1000 && !document.querySelector('.pg:not([hidden])')) goDark();
}
setInterval(autoTick, 1000);
addEventListener('pointerdown', () => { touchedAt = Date.now(); document.body.classList.remove('quiet'); }, true);
// iOS 要點過一次畫面才肯出聲、才肯讓螢幕常亮。自動待命時還沒點過，所以每次點都補要一次常亮
// 一定要連 touchend 一起聽：iOS 上點鏡頭畫面不會產生 click（模擬器實測），只聽 click 等於沒作用
let voiced = false;
function touched() {
  if (!voiced) { voiced = true; $('tapVoice').hidden = true; if (armed || stream) say('語音已開啟'); }
  if (armed || recording) keepAwake();
}
addEventListener('touchend', touched, true);
addEventListener('click', touched, true);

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

let t0 = 0, lastTick = 0;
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
  else if (!busy && cfg.burn && now - cur.t0 > 3000 && cam.videoWidth && upright() !== burn.height > burn.width) turn();
  else if (!busy && now - cur.t0 >= cfg.seg * 1000) rotate();
  if (run.sec % 10 === 0) saveRun();
}, 1000);

/* ---------- 螢幕常亮、關螢幕 ---------- */
let wake = null, waking = false;
async function keepAwake() {
  if (!('wakeLock' in navigator)) return log('這支手機不支援螢幕常亮，請把自動鎖定設成「永不」');
  if (waking || (wake && !wake.released)) return;
  waking = true;
  try {
    wake = await navigator.wakeLock.request('screen');
    $('tapVoice').hidden = voiced;
    wake.onrelease = () => { if (recording) event('螢幕常亮被系統取消'); };
  } catch (e) { $('tapVoice').hidden = false; log('螢幕常亮還沒開：' + e.name); }
  waking = false;
}
document.addEventListener('visibilitychange', () => {
  if (!recording) { if (!document.hidden && armed) keepAwake(); return; }
  if (document.hidden) { event('離開畫面（切換 App 或鎖屏）'); saveRun(); return; }
  log('回到畫面'); keepAwake();
  const v = stream?.getVideoTracks()[0];
  setTimeout(() => { if (recording && (!v || v.readyState === 'ended' || v.muted)) recover(); }, 2000);
});
function lightUp() { $('dark').hidden = true; touchedAt = Date.now(); }
function goDark() { $('dark').hidden = false; }
$('btnDark').onclick = goDark;
$('dark').onclick = lightUp;

/* ---------- GPS、碰撞、語音 ---------- */
let kmh = null, gpsOn = false, gpsAt = 0, gpsAcc = null, track = [];
function watchGPS() {
  if (gpsOn || !navigator.geolocation) return;
  gpsOn = true;
  navigator.geolocation.watchPosition(p => onFix(p.coords), e => {
    log('定位失敗：' + ['', '沒有權限', '收不到訊號', '逾時'][e.code]);
    if (e.code === 1) { gpsOn = false; $('alT').textContent = '沒有定位權限'; $('alS').textContent = '車速與測速提醒不會作用'; }
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}
function onFix(c) {
  const now = Date.now();
  gpsAt = now; gpsAcc = Math.round(c.accuracy);
  track = track.filter(t => now - t[0] < 12000).concat([[now, c.latitude, c.longitude]]);
  let v = c.speed == null || c.speed < 0 ? null : c.speed * 3.6;
  if (v != null && c.accuracy < 30) brakeCheck(v, now);
  if (v == null && now - track[0][0] >= 5000 && c.accuracy < 50) {   // 停著時 iPhone 常常不給車速，用位移推算
    const [d] = distBear(track[0][1], track[0][2], c.latitude, c.longitude);
    v = d < Math.max(15, c.accuracy) ? 0 : d / (now - track[0][0]) * 3600;
  }
  kmh = v == null ? null : Math.round(v);
  posText = c.latitude.toFixed(5) + ', ' + c.longitude.toFixed(5);
  $('speed').textContent = kmh ?? '--';
  const hit = camData && opt.cams ? alerts.update({ lat: c.latitude, lon: c.longitude, acc: c.accuracy, kmh, heading: c.heading }, opt) : null;
  showAlert(hit);
}
function showAlert(h) {
  $('al').classList.toggle('warn', !!h?.warn);
  $('al').classList.toggle('hit', !!h);
  $('lim').hidden = !h?.limit;
  if (!h) {
    $('alT').textContent = !gpsAt ? '等待定位' : kmh == null ? '定位訊號弱' : !opt.cams ? '' : camData ? '' : '測速資料還沒下載';
    $('alS').textContent = ''; return;
  }
  $('lim').textContent = h.limit;
  const m = Math.max(0, Math.round(h.dist / 10) * 10);
  $('alT').textContent = `${m} 公尺後${cam4(h.cam)}`;
  $('alS').textContent = h.over ? `目前超速 ${h.over} km/h` : h.cam[5];
}
setInterval(() => { if (gpsAt && Date.now() - gpsAt > 10000 && kmh != null) { kmh = null; $('speed').textContent = '--'; posText = ''; showAlert(null); } }, 2000);

/* 測速資料：每天由 GitHub 轉存一次，離線時用上次那份 */
let camData = null;
const alerts = new SpeedAlerts(t => { if (run) run.alerts++; say(t); });
async function loadCams() {
  try {
    const d = await (await fetch('cameras.json')).json();
    if (!camData || d.date !== camData.date) { camData = d; alerts.load(d.cams); }
  } catch { if (!camData) log('測速資料下載失敗，連上網路後會再試'); }
  const old = camData && (Date.now() - new Date(camData.date)) / 864e5 > 14;
  $('camInfo').textContent = camData ? `資料日期 ${camData.date}，共 ${camData.cams.length.toLocaleString()} 處固定測速。${old ? '已經超過 14 天沒更新，請讓手機連上網路。' : ''}來源：${camData.source}。只供提醒，請以現場標誌為準。` : '還沒有測速資料，請連上網路。';
}
loadCams(); addEventListener('online', loadCams); setInterval(loadCams, 6 * 3600e3);

let motionOn = false, lastHit = 0;
async function askMotion() {
  if (motionOn || opt.hit <= 1 || !window.DeviceMotionEvent) return;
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
  if (cfg.hit > 1 && g >= cfg.hit && Date.now() - lastHit > 10000) {
    lastHit = Date.now(); run.impacts++;
    lockCurrent(`碰撞 ${g.toFixed(1)} G，已鎖住這段`); say('偵測到碰撞，影片已鎖住');
  }
}
// 免授權的替代：GPS 車速 2.5 秒內掉 30 km/h 以上（約 0.4 G 以上的急煞）
let speeds = [];
function brakeCheck(v, now) {
  speeds = speeds.filter(x => now - x[0] <= 2500);
  const drop = Math.max(0, ...speeds.map(x => x[1])) - v;
  speeds.push([now, v]);
  if (recording && cfg.hit === 1 && drop >= 30 && now - lastHit > 10000) {
    lastHit = now; run.impacts++;
    lockCurrent(`急煞，車速瞬間少了 ${Math.round(drop)} km/h，已鎖住這段`); say('偵測到急煞，影片已鎖住');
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
const picked = new Map();   // id -> { s, file }，勾選時就把檔案準備好，iOS 要在點擊當下叫分享
const segName = s => `行車_${stamp(new Date(s.id)).replace(/[: ]/g, '-')}.${s.mime.includes('mp4') ? 'mp4' : 'webm'}`;
const segFile = async s => new File([await segBlob(s)], segName(s), { type: s.mime });
function clipBtns() {
  const all = [...picked.values()], files = all.map(p => p.file).filter(Boolean);
  $('cSave').disabled = !all.length || files.length < all.length || !navigator.canShare?.({ files });
  $('cLock').disabled = $('cDel').disabled = !all.length;
  $('cLock').lastElementChild.textContent = all.length && all.every(p => p.s.locked) ? '解鎖' : '鎖住';
  $('cLock').setAttribute('aria-label', $('cLock').lastElementChild.textContent);
}
async function renderClips() {
  const segs = (await allSegs()).reverse();
  for (const id of picked.keys()) if (!segs.some(s => s.id === id)) picked.delete(id);
  $('clipSum').textContent = segs.length ? `${segs.length} 段，共 ${gb(segs.reduce((a, s) => a + s.bytes, 0))}。點畫面播放，勾選後可以存到照片、鎖住或刪除。` : '還沒有影片。';
  $('clips').replaceChildren(...segs.map(s => {
    const li = document.createElement('li'), live = s.id === cur?.seg.id;
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', disabled: live, checked: picked.has(s.id) });
    box.setAttribute('aria-label', '選取 ' + stamp(new Date(s.id)));
    box.onchange = async () => {
      if (!box.checked) { picked.delete(s.id); return clipBtns(); }
      const p = { s }; picked.set(s.id, p); clipBtns();
      p.file = await segFile(s); clipBtns();
    };
    const b = document.createElement('button'), d = document.createElement('div'), sm = document.createElement('small');
    b.className = 'play'; b.disabled = live;
    if (s.thumb) { const im = new Image(); im.src = s.thumb; im.alt = ''; b.append(im); }
    d.append(stamp(new Date(s.id)).slice(5), sm); b.append(d);
    sm.textContent = live ? '錄影中' : `${s.cut || !s.end ? '沒有正常結束' : hms((s.end - s.id) / 1000).replace(/^00:/, '')}，${mb(s.bytes)}`;
    if (s.locked) b.append($('icLock').content.cloneNode(true));
    b.onclick = () => play(s);
    li.append(box, b); return li;
  }));
  clipBtns();
}
let playURL = null;
async function play(s) {
  const f = await segFile(s);
  if (playURL) URL.revokeObjectURL(playURL);
  playURL = URL.createObjectURL(f);
  $('playT').textContent = stamp(new Date(s.id)).slice(5);
  $('player').src = playURL; openPage('pgPlay');
  $('player').onerror = () => log('這段影片播不出來');
  $('player').play().catch(() => {});
}
$('cSave').onclick = () => navigator.share({ files: [...picked.values()].map(p => p.file) }).then(() => { log('影片已分享'); picked.clear(); renderClips(); }, e => { if (e.name !== 'AbortError') log('存檔失敗：' + e.name); });
$('cLock').onclick = async () => {
  const all = [...picked.values()], to = !all.every(p => p.s.locked);
  for (const p of all) { p.s.locked = to; await saveSeg(p.s); }
  picked.clear(); renderClips();
};
$('cDel').onclick = async () => {
  const all = [...picked.values()], n = all.filter(p => p.s.locked).length;
  if (!confirm(`刪除選取的 ${all.length} 段影片？${n ? `其中 ${n} 段是鎖住的。` : ''}刪掉就救不回來。`)) return;
  for (const p of all) await delSeg(p.s.id);
  picked.clear(); renderClips();
};
async function showUsed() { $('used').textContent = '已用 ' + gb((await allSegs()).reduce((a, s) => a + s.bytes, 0)); }
$('btnWipe').onclick = async () => {
  const del = (await allSegs()).filter(s => !s.locked && s.id !== cur?.seg.id);
  if (!del.length) return log('沒有可以刪除的影片');
  if (!confirm(`刪除 ${del.length} 段沒鎖住的影片？刪掉就救不回來。`)) return;
  for (const s of del) await delSeg(s.id);
  showUsed(); log(`已刪除 ${del.length} 段影片`);
};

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
    '空間測試：' + load('fillResult', '還沒測'), '測速資料：' + (camData ? camData.date + '，' + camData.cams.length + ' 筆' : '沒有'), '定位誤差：' + (gpsAcc == null ? '沒有資料' : gpsAcc + ' 公尺'), '',
    ...ASKS.map(([k, q]) => q + '：' + (ans[k] || '還沒填')), '',
    ...runs.slice(-8).map(r => `[${r.start}] 錄 ${hms(r.sec)}，${r.segs} 段，${gb(r.bytes)}，${r.camera}\n  設定：${r.auto ? '自動開始、' : ''}${r.cfg.res || 1080}p、燒字 ${r.cfg.burn ? '開' : '關'}、聲音 ${r.cfg.audio ? '開' : '關'}、${r.cfg.rate} Mbps\n  每秒張數：亮 ${f(r.onFrames, r.onSec)}、關螢幕 ${f(r.darkFrames, r.darkSec)}、最差一段 ${r.minFps === 999 ? '無' : r.minFps}\n  關螢幕 ${hms(r.darkSec)}，換段最長空 ${r.maxGap} 毫秒，循環刪除 ${r.deleted} 段\n  中斷 ${r.events} 次，碰撞 ${r.impacts} 次，最大 ${r.maxG} G，語音播完 ${r.spoken} 次，測速語音 ${r.alerts ?? 0} 次`),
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
  if (recording || busy) { $('fillMsg').textContent = '請先停止錄影。'; return; }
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

/* ---------- 開機 ---------- */
$('btnRec').onclick = () => recording ? stopRec() : startRec();
$('btnLock').onclick = () => lockCurrent('已鎖住這段');
const ON = { pgClips: renderClips, pgSet: showUsed, pgCheck: () => { renderCaps(); renderAsks(); renderReport(); } };
function openPage(id) { $(id).hidden = false; $(id).scrollTop = 0; ON[id]?.(); }
$('btnClips').onclick = () => openPage('pgClips');
$('btnSet').onclick = () => openPage('pgSet');
$('btnCheck').onclick = () => openPage('pgCheck');
document.querySelectorAll('.close').forEach(b => b.onclick = () => {
  b.closest('.pg').hidden = true;
  if (b.id === 'pClose') { $('player').pause(); $('player').removeAttribute('src'); $('player').load(); }
});
showArm();
// 不必問動作授權時，打開就直接待命，不用先點
if (opt.auto && opt.hit <= 1) standby();
(async () => {
  window.speechSynthesis?.getVoices();
  tx('fill', 'readwrite', t => t.objectStore('fill').clear()).catch(() => {});
  const broken = (await allSegs()).filter(s => !s.end);
  if (broken.length) log(`上次沒有正常結束，有 ${broken.length} 段影片保留到中斷前`);
  for (const s of broken) if (s.id !== cur?.seg.id) { s.end = s.id + 1; s.cut = true; await saveSeg(s); }
})();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => log('離線功能失敗：' + e.name));
