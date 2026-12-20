'use strict';
/**
 * test-body-wiring.cjs —— 身体七维「真实读数接线」的离线回归（不联网、不碰生产 state）
 * 跑法：node test-body-wiring.cjs
 *
 * 钉住 2026-12-21 修的三处：
 *   1) quota.fullness：models=null 不能当 0 条通道（会假饿 100），要回落到 token 兜底
 *   2) inner-life.tick(st, now, ext) 必须把 ext.weather / ext.quota 透传给 BODY.tick，
 *      否则每 20 分钟的内在时钟会把 bridge 写进去的真实读数冲回推断；不传 ext 时向后兼容
 *   3) bodyLine 在拿到真实天气后不再说「冷热没拿到天气」
 */
const B = require('./body.cjs');
const IL = require('./inner-life.cjs');
const QUOTA = require('./quota.cjs');

let bad = 0;
function ok(name, cond, extra) {
  if (cond) console.log('[OK] ' + name);
  else { console.log('[FAIL] ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); bad++; }
}

// 1) 额度充裕度
const fNull = QUOTA.fullness({ models: null, usedToday: 100000 });
ok('fullness(models:null) 不判成 0 条通道', fNull.fullness === null || fNull.fullness > 0, fNull);
const fTok = QUOTA.fullness({ usedToday: 100000, fullDayTokens: 2000000 });
ok('fullness 回落到 token 兜底', fTok.source === 'tokens' && fTok.fullness === 95, fTok);
const f51 = QUOTA.fullness({ models: 51 });
ok('fullness(models:51) = 100', f51.fullness === 100, f51);

// 2) inner-life.tick 的 ext 透传
const now = Date.now();
const st = { body: B.tick({}, now, { rand: () => 0.99 }), self: {}, perception: {} };
const ext = { weather: { ok: true, feelsC: -4.5, humidity: 82, code: 0, desc: '晴', place: '九江', at: now }, quota: { ok: true, fullness: 100, models: 51 } };
const out = IL.tick(st, now + 60000, ext);
ok('inner-life 传入 ext.weather ⇒ tempSource=weather', out.body.tempSource === 'weather', out.body.tempSource);
ok('inner-life 传入 ext.quota ⇒ hungrySource=quota', out.body.hungrySource === 'quota', out.body.hungrySource);
ok('inner-life 冷热来自体感 -4.5℃', out.body.cold >= 90 && out.body.hot === 0, { cold: out.body.cold, hot: out.body.hot });
ok('inner-life 饿来自额度 fullness=100', out.body.hungry <= 20, out.body.hungry);
ok('inner-life 不改调用方原对象', st.body.tempSource !== 'weather');
const out2 = IL.tick(st, now + 60000, {});
ok('inner-life 不带 ext 时向后兼容（不崩、仍有七维）', B.DIMS.every((d) => Number.isFinite(out2.body[d])), out2.body);

// 3) 注入块不再误报「按季节推的」
const line = B.bodyLine(out.body, now + 60000);
ok('bodyLine 不再说冷热是按季节推的', !line.includes('冷热没拿到天气'), line);

console.log(bad ? ('失败 ' + bad + ' 条') : '全部通过');
process.exit(bad ? 1 : 0);
