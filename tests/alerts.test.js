const assert = require('node:assert'), test = require('node:test'), fs = require('fs'), path = require('path');
const { SpeedAlerts } = require('../alerts.js');
const O = { range: 500, tol: 5 }, M = 1 / 111195;   // 一公尺的緯度
const drive = (a, from, to, kmh, dir = 0, lonOff = 0, opt = O) => {   // dir 0＝往北 180＝往南
  const hits = []; const st = kmh / 3.6 * (to > from ? 1 : -1);
  for (let y = from; to > from ? y <= to : y >= to; y += st) hits.push(a.update({ lat: 25 + y * M, lon: 121.5 + lonOff, acc: 5, kmh, heading: dir }, opt));
  return hits;
};
const make = cams => { const said = []; const a = new SpeedAlerts(t => said.push(t)); a.load(cams); return [a, said]; };
test('同向提醒一次，過了就不再講；對向不提醒', () => {
  const [a, said] = make([[25, 121.5, 60, [[0, 60]], 0, 'x']]);
  drive(a, -1000, 1500, 50); assert.deepEqual(said, ['前方500公尺，測速照相，速限60']);
  drive(a, 1500, -1500, 50, 180); assert.equal(said.length, 1);
  drive(a, -1500, 1500, 50); assert.equal(said.length, 2, '繞回來要重新提醒');
});
test('超速警告看容許值，只講一次', () => {
  const [a, said] = make([[25, 121.5, 60, null, 1, 'x']]);
  drive(a, -1000, 300, 64); assert.equal(said.filter(x => x.includes('超速')).length, 0);
  const [b, s2] = make([[25, 121.5, 60, null, 1, 'x']]);
  drive(b, -1000, 300, 70); assert.deepEqual(s2, ['前方500公尺，區間測速，速限60', '您已超速，請減速']);
});
test('兩個方向速限不同，用行進方向那個', () => {
  const [a] = make([[25, 121.5, 60, [[0, 70], [180, 60]], 0, 'x']]);
  assert.equal(drive(a, -300, -200, 50).at(-1).limit, 70);
  const [b] = make([[25, 121.5, 60, [[0, 70], [180, 60]], 0, 'x']]);
  assert.equal(drive(b, 300, 200, 50, 180).at(-1).limit, 60);
});
test('過彎時車頭暫時偏開，不可以當成已通過', () => {
  const [a, said] = make([[25, 121.5, 60, null, 0, 'x']]);
  drive(a, -480, -400, 50); drive(a, -390, -360, 50, 60);
  assert.ok(drive(a, -350, -100, 50).at(-1)); assert.equal(said.length, 1);
});
test('停著不提醒；沒給方向時自己算', () => {
  const [a, said] = make([[25, 121.5, 60, [[0, 60]], 0, 'x']]);
  for (let i = 0; i < 9; i++) a.update({ lat: 25 - 100 * M, lon: 121.5, acc: 5, kmh: 0, heading: null }, O);
  assert.equal(said.length, 0);
  drive(a, -400, -100, 50, null); assert.equal(said.length, 1);
});
test('真實資料：每一處都照它的方向開過去，都要提醒得到', () => {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '../cameras.json')));
  let miss = 0;
  for (const c of d.cams) {
    const said = [], a = new SpeedAlerts(t => said.push(t)); a.load([c]);
    const h = (c[3]?.[0][0] ?? 0) * Math.PI / 180;
    for (let y = 600; y > 0; y -= 14) a.update({ lat: c[0] - Math.cos(h) * y * M, lon: c[1] - Math.sin(h) * y * M / Math.cos(c[0] * Math.PI / 180), acc: 8, kmh: 50, heading: null }, O);
    if (said.filter(t => t.startsWith('前方')).length !== 1) miss++;
  }
  assert.equal(miss, 0);
});
