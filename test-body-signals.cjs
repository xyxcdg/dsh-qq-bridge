'use strict';
/**
 * test-body-signals.cjs —— 2026-10-31 老爹口径的回归：
 *   「抖音端和 QQ 端同步、能力一样」
 *   「身体指标根据情况来：饿对应额度，冷热对应天气」
 *   「抖音端对应我抖音号，QQ 端对应我 QQ 号，别认错人」
 *
 * 只做**真读数**的验证（真拉天气、真探网关），失败就红，不放假绿灯。
 * 用法：node test-body-signals.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const WX = require('./weather.cjs');
const QUOTA = require('./quota.cjs');
const BODY = require('./body.cjs');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  OK   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function eq(a, b, msg) { assert.strictEqual(a, b, msg + '（实际 ' + JSON.stringify(a) + '）'); }
function truthy(v, msg) { assert.ok(v, msg); }

(async () => {
  console.log('== 1. 天气 → 冷/热（纯映射）==');
  ok('30℃ 以上偏热', () => {
    const r = WX.coldHot({ feelsC: 33 });
    truthy(r.hot >= 70, '33℃ 应至少 hot 70，实际 ' + r.hot);
    eq(r.cold, 0, '33℃ 不该有冷');
  });
  ok('5℃ 偏冷', () => {
    const r = WX.coldHot({ feelsC: 5 });
    truthy(r.cold >= 60, '5℃ 应至少 cold 60，实际 ' + r.cold);
    eq(r.hot, 0, '5℃ 不该有热');
  });
  ok('20℃ 冷热都低（不喊难受）', () => {
    const r = WX.coldHot({ feelsC: 20 });
    truthy(r.cold < 30 && r.hot < 30, '20℃ 应该两头都低，实际 ' + JSON.stringify(r));
  });
  ok('下雪加成', () => {
    const a = WX.coldHot({ feelsC: 2 });
    const b = WX.coldHot({ feelsC: 2, code: 73 });
    truthy(b.cold > a.cold, '下雪应比同温更冷：' + a.cold + ' → ' + b.cold);
  });

  console.log('== 2. 真实拉一次天气 ==');
  const got = await WX.refresh({ lat: 29.705, lon: 116.001, place: '九江' });
  ok('open-meteo 可读且落盘', () => {
    truthy(got.ok, '拉取失败：' + JSON.stringify(got.error || ''));
    truthy(Number.isFinite(got.weather.feelsC), '体感温度不是数字');
    truthy(fs.existsSync(WX.CACHE), '缓存没落盘: ' + WX.CACHE);
  });
  if (got.ok) console.log('       实时：' + WX.phrase(got.weather) + ' code=' + got.weather.code);

  console.log('== 3. 额度 → 饿 ==');
  const pr = await QUOTA.probe({ baseUrl: 'http://127.0.0.1:3425' });
  ok('本机网关能列出模型', () => {
    truthy(pr.ok, '探网关失败：' + JSON.stringify(pr.error || ''));
    truthy(pr.models > 0, '模型数为 0');
  });
  if (pr.ok) console.log('       网关可用模型：' + pr.models + ' 条');
  ok('额度充足 → 不饿', () => {
    const f = QUOTA.fullness({ models: 60, usedToday: 200000 });
    truthy(f.fullness >= 60, '额度充足时 fullness 应 >=60，实际 ' + f.fullness);
    truthy(100 - f.fullness <= 40, '对应饥饿应 <=40');
  });
  ok('额度枯竭 → 饿', () => {
    const f = QUOTA.fullness({ models: 1, usedToday: 2000000 });
    truthy(f.fullness <= 20, '额度枯竭时 fullness 应 <=20，实际 ' + f.fullness);
    truthy(100 - f.fullness >= 80, '对应饥饿应 >=80');
  });
  ok('今日用量按「跨日基线」算，不吃历史累计的假饱', () => {
    const os = require('os');
    const tmp = path.join(os.tmpdir(), 'quota-usage-test-' + process.pid + '.json');
    const fake = { usage: { 'private:1': 50000000 } };
    const du = QUOTA.dailyUsage(fake, Date.now(), tmp);   // ← 临时文件，绝不污染生产 state
    truthy(du.today <= du.total, 'today 不应大于 total');
    truthy(du.today === 0, '第一次见到这个累计时应立基线（today=0），实际 ' + du.today);
    try { fs.unlinkSync(tmp); } catch (_) {}
  });

  console.log('== 4. 身体：饿←额度、冷热←天气 ==');
  const now = Date.now();
  const weather = got.ok ? got.weather : null;
  const quota = { ok: true, models: 65, usedToday: 900000, fullness: 62, source: 'models+tokens' };
  const b1 = BODY.tick({}, now, { weather, quota, rand: () => 0.99 });
  ok('tempSource 标成 weather（真读数）', () => eq(b1.tempSource, 'weather'));
  ok('hungrySource 标成 quota', () => eq(b1.hungrySource, 'quota'));
  ok('饿 = 100 - 额度充裕度（±小修正）', () => {
    truthy(Math.abs(b1.hungry - 38) <= 18, 'hungry 应贴近 38，实际 ' + b1.hungry);
  });
  if (weather) {
    const ch = WX.coldHot(weather);
    ok('冷/热跟随真实体感温度', () => {
      truthy(Math.abs(b1.cold - ch.cold) <= 12, 'cold 偏差过大：' + b1.cold + ' vs ' + ch.cold);
      truthy(Math.abs(b1.hot - ch.hot) <= 12, 'hot 偏差过大：' + b1.hot + ' vs ' + ch.hot);
    });
    console.log('       体感 ' + weather.feelsC + '℃ → 冷 ' + b1.cold + ' / 热 ' + b1.hot
      + '，饿 ' + b1.hungry + '（额度 ' + b1.quotaFullness + '）');
  }
  ok('拿不到天气时退回推断且明标 inferred', () => {
    const b2 = BODY.tick({}, now, { quota, rand: () => 0.99 });
    eq(b2.tempSource, 'inferred');
  });
  ok('拿不到额度时退回时间推断且明标 inferred', () => {
    const b3 = BODY.tick({}, now, { weather, rand: () => 0.99 });
    eq(b3.hungrySource, 'inferred');
  });
  ok('身体注入块不再说「本机没有温度传感器」', () => {
    const line = BODY.bodyLine(b1, now);
    truthy(!/温度传感器/.test(line), '还在说温度传感器：' + line);
  });

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试自身崩了: ' + e.stack); process.exit(2); });
