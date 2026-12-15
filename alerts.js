'use strict';
/* 測速提醒規則：只算位置與方向，不碰畫面，node 可以直接測 */
const rad = d => d * Math.PI / 180;
const angleDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
function distBear(la1, lo1, la2, lo2) {   // 幾公里內用平面近似就夠準
  const y = rad(la2 - la1) * 6371000, x = rad(lo2 - lo1) * 6371000 * Math.cos(rad((la1 + la2) / 2));
  return [Math.hypot(x, y), (Math.atan2(x, y) * 180 / Math.PI + 360) % 360];
}
class SpeedAlerts {
  constructor(say) { this.say = say; this.grid = new Map(); this.seen = new Map(); this.course = null; this.last = null; }
  load(cams) {
    this.grid.clear(); this.seen.clear();
    cams.forEach((c, i) => {
      const k = Math.floor(c[0] / .02) + ',' + Math.floor(c[1] / .02);
      (this.grid.get(k) || this.grid.set(k, []).get(k)).push([i, c]);
    });
  }
  *near(lat, lon) {
    const y = Math.floor(lat / .02), x = Math.floor(lon / .02);
    for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) yield* this.grid.get((y + i) + ',' + (x + j)) || [];
  }
  /* 回傳最近的前方測速點 {cam, dist, limit, over, warn}，沒有就 null */
  update({ lat, lon, acc, kmh, heading }, { range, tol }) {
    if (acc > 100) return null;
    // GPS 不一定給方向，就用前後兩個位置自己算
    if (!this.last) this.last = [lat, lon];
    const [moved, b] = distBear(...this.last, lat, lon);
    if (moved >= 8) { this.course = moved < 500 ? b : null; this.last = [lat, lon]; }
    const v = kmh ?? 0;
    const course = heading != null && !Number.isNaN(heading) && heading >= 0 && v >= 10 ? heading : this.course;
    const near = new Map();
    for (const [i, c] of this.near(lat, lon)) near.set(i, [c, ...distBear(lat, lon, c[0], c[1])]);
    for (const [i, s] of this.seen) {
      const n = near.get(i);
      if (!n || n[1] > range + 400) { this.seen.delete(i); continue; }   // 開遠了，下次再經過要重新提醒
      s.min = Math.min(s.min, n[1]);
      if (s.min < 200 && n[1] > s.min + 40) s.passed = true;
    }
    if (course == null || v < 10) return null;   // 停車、塞車不動時不提醒
    let best = null;
    for (const [i, [cam, dist, bear]] of near) {
      if (dist > range || this.seen.get(i)?.passed) continue;
      // 要在車頭前方；很近時 GPS 誤差大，放寬
      if (angleDiff(bear, course) > (dist < 60 ? 90 : 35)) continue;
      let limit = cam[2];
      if (cam[3]) {   // 對向車道的不提醒
        const d = cam[3].filter(([h]) => angleDiff(h, course) <= 60).sort((p, q) => angleDiff(p[0], course) - angleDiff(q[0], course))[0];
        if (!d) continue;
        limit = d[1] ?? limit;
      }
      if (!best || dist < best.dist) best = { i, cam, dist, limit };
    }
    if (!best) return null;
    let s = this.seen.get(best.i);
    if (!s) {
      this.seen.set(best.i, s = { min: best.dist });
      const m = best.dist >= 100 ? Math.round(best.dist / 100) * 100 : Math.max(10, Math.round(best.dist / 10) * 10);
      this.say(`前方${m}公尺，${cam4(best.cam)}` + (best.limit ? `，速限${best.limit}` : ''));
    }
    best.over = best.limit ? Math.max(0, v - best.limit) : 0;
    best.warn = best.limit != null && v > best.limit + tol;
    if (best.warn && best.dist < 300 && !s.warned) { s.warned = true; this.say('您已超速，請減速'); }
    return best;
  }
}
const cam4 = c => c[4] ? '區間測速' : '測速照相';
if (typeof module !== 'undefined') module.exports = { SpeedAlerts, distBear, angleDiff };
