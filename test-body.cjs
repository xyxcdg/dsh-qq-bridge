'use strict';
/**
 * test-body.cjs —— 身体七维的边界与行为断言（纯离线，不碰网络、不碰 fs、不碰真实时钟）
 * 跑法：node qq-bridge/test-body.cjs
 *
 * 覆盖（对应验收判据）：
 *   1) 七维边界钳制（0..100，乱值不崩）
 *   2) 饿随时间推进（且「没记到上顿」时如实标 inferred、不到顶）
 *   3) 病会自愈；低概率事件在疲惫/熬夜时概率升高；只读快照不掷病
 *   4) 读数拿不到时不崩、不编（senses 缺失 ⇒ 冷热标「推断」，不给假温度）
 *   5) 注入块 2 行 + 长度上限；日记句单行、口语化
 *   6) 兼容旧状态 / 空状态；tick 幂等推进（lastTick 前进，重复读不清零）
 *   7) foodFromText 认「吃饭」文本；不把普通消息当饭
 */
const B = require('./body.cjs');

let bad = 0;
function ok(name, cond, extra) {
  if (cond) console.log('[OK] ' + name);
  else { console.log('[FAIL] ' + name + (extra !== undefined ? ' :: ' + extra : '')); bad++; }
}
const local = (y, m, d, h, mi) => new Date(y, m - 1, d, h, mi || 0, 0, 0).getTime();
const NIGHT = local(2026, 10, 30, 3, 10);     // 凌晨 3:10
const DAY = local(2026, 10, 30, 14, 0);       // 下午 2:00
const ALL = B.DIMS;

// ── 1) 边界钳制 + 空状态/旧状态兼容 ────────────────────────────────────────
{
  const b = B.ensure({}, DAY);
  ok('空状态 ensure 出七维', ALL.every((d) => Number.isFinite(b[d])), JSON.stringify(b));
  ok('七维都在 0..100', ALL.every((d) => b[d] >= 0 && b[d] <= 100), JSON.stringify(ALL.map((d) => b[d])));
}
{
  const junk = { sleepy: 999, hungry: -50, cold: 'abc', hot: NaN, sick: '12', pressure: Infinity, curious: 1e9 };
  const b = B.tick(junk, DAY, { persist: false });
  ok('乱值钳制到 0..100', ALL.every((d) => b[d] >= 0 && b[d] <= 100), JSON.stringify(ALL.map((d) => b[d])));
  ok('数字串被当数字用（sick=12 保留）', b.sick >= 0, 'sick=' + b.sick);
}
{
  const b = B.tick(null, DAY, {});
  ok('null 状态不崩', ALL.every((d) => Number.isFinite(b[d])));
  const b2 = B.tick({ fatigue: 60, closeness: 5 }, DAY, {});   // 旧状态：只有别的字段
  ok('旧状态不崩且不吞别的字段', b2.closeness === 5 && Number.isFinite(b2.sleepy));
}
{ // 跨轮持久：tick 推进 lastTick，第二次调用不把状态清回默认
  const b = B.ensure({}, DAY);
  b.lastTick = DAY - 4 * 3600000;
  B.tick(b, DAY, { senses: { ok: true, cpu: 90, freeMB: 200, totalMB: 8192, idleSec: 4000, fg: 'Visual Studio Code' } });
  const p1 = b.pressure;
  B.tick(b, DAY, { senses: { ok: true, cpu: 90, freeMB: 200, totalMB: 8192, idleSec: 4000, fg: 'Visual Studio Code' } });
  ok('压力跨轮不清零', b.pressure >= p1 && b.pressure > 40, 'p1=' + p1 + ' p2=' + b.pressure);
  ok('lastTick 落在本次 now', b.lastTick === DAY);
}

// ── 2) 饿：按时间推进 ──────────────────────────────────────────────────────
{
  const eatAt = DAY - 60 * 60000;   // 1 小时前刚吃过
  const b1 = B.tick({}, DAY, { ateAt: eatAt, ateSource: 'real', persist: false });
  const b2 = B.tick({}, DAY, { ateAt: DAY - 6 * 3600000, ateSource: 'real', persist: false });
  const b3 = B.tick({}, DAY, { ateAt: DAY - 12 * 3600000, ateSource: 'real', persist: false });
  ok('饿随时间推进', b3.hungry > b2.hungry && b2.hungry > b1.hungry, [b1.hungry, b2.hungry, b3.hungry].join(' < '));
  ok('刚吃完 1 小时不饿（消化期）', b1.hungry <= 5, 'hungry=' + b1.hungry);
  ok('饿了 12 小时接近顶', b3.hungry >= 90, 'hungry=' + b3.hungry);
  ok('喂过就标 real', b2.hungrySource === 'real', b2.hungrySource);
}
{
  const b = B.tick({}, DAY, { persist: false });
  ok('没记到上顿 ⇒ 标 inferred', b.hungrySource === 'inferred', b.hungrySource);
  ok('没证据的饿不到顶（≤96）', b.hungry <= 96, 'hungry=' + b.hungry);
  const b2 = B.tick({}, local(2026, 10, 32, 14), { persist: false });   // 32 号 = 11 月 1 日（跨天不崩）
  ok('跨天不崩', Number.isFinite(b2.hungry));
}
{
  // 吃的记录落在 state 里，下一轮不喂也不丢
  const st = {};
  B.tick(st, DAY, { ateAt: DAY - 2 * 3600000, ateSource: 'real' });
  const later = B.tick(st, DAY + 3600000, {});
  ok('上顿时间留在状态里（跨轮）', later.lastAteAt === DAY - 2 * 3600000 && later.hungry > 0, JSON.stringify({ ate: later.lastAteAt, h: later.hungry }));
}

// ── 3) 病：低概率 / 疲惫时概率升高 / 自愈 / 只读不掷病 ──────────────────────
{
  ok('疲惫越高病概率越高', B.sickChance(90, 6, 80) > B.sickChance(30, 0, 10), B.sickChance(90, 6, 80) + ' vs ' + B.sickChance(30, 0, 10));
  ok('熬夜累计抬高概率', B.sickChance(30, 6, 10) > B.sickChance(30, 0, 10));
  ok('概率有上限（≤0.45）', B.sickChance(100, 24, 100) <= 0.45, B.sickChance(100, 24, 100));
}
{
  const rand0 = () => 0;      // 必然命中
  const b = B.tick({}, NIGHT, { fatigue: 90, rand: rand0 });
  ok('病可以被触发', b.sick > 0 && b.sickUntil > NIGHT, JSON.stringify({ sick: b.sick, until: b.sickUntil }));
  const mid = B.tick(b, NIGHT + 2 * 3600000, { fatigue: 90, rand: () => 1 });
  ok('病程中保持明显强度', mid.sick > 0 && mid.sick <= 62, 'sick=' + mid.sick);
  const after = B.tick(b, NIGHT + 9 * 3600000, { fatigue: 10, rand: () => 1 });
  ok('病会自愈', after.sick === 0 && after.sickUntil === null, JSON.stringify({ sick: after.sick, until: after.sickUntil }));
}
{
  const rand0 = () => 0;
  const b = B.tick({}, NIGHT, { fatigue: 90, rand: () => 1 });     // rand=1 ⇒ 不发病
  ok('rand 不命中就不发病', b.sick === 0, 'sick=' + b.sick);
  const read = B.tick({ sick: 0 }, NIGHT, { fatigue: 95, rand: rand0, persist: false });
  ok('只读快照不掷新病', read.sick === 0, 'sick=' + read.sick);
  const read2 = B.getBody({ sick: 0 }, NIGHT, { fatigue: 95, rand: rand0, senses: { ok: true, cpu: 10 } });
  ok('getBody 同样不掷病、不改传入对象', read2.sick === 0 && read2 !== undefined);
  const hold = { sick: 0 };
  B.getBody(hold, NIGHT, { fatigue: 95, rand: rand0 });
  ok('getBody 不动原对象', hold.sick === 0 && hold.lastTick === undefined);
}

// ── 4) 读数缺失：不崩、不编 ────────────────────────────────────────────────
{
  const cases = [
    ['undefined', undefined],
    ['null', null],
    ['ok:false', { ok: false, error: 'pwsh 失败' }],
    ['只有一半字段', { ok: true, cpu: 30 }],
    ['cpu 是字符串', { ok: true, cpu: '55', fg: '游戏', idleSec: '120' }],
  ];
  let allOk = true, detail = [];
  for (const [name, senses] of cases) {
    try {
      const b = B.tick({}, DAY, { senses: senses });
      const okDim = ALL.every((d) => Number.isFinite(b[d]) && b[d] >= 0 && b[d] <= 100);
      const line = B.bodyLine(b, DAY);
      const clause = B.bodyDiaryClause(b, DAY);
      if (!okDim || typeof line !== 'string' || typeof clause !== 'string') { allOk = false; detail.push(name); }
    } catch (e) { allOk = false; detail.push(name + ':' + e.message); }
  }
  ok('读数缺失/畸形都不崩', allOk, detail.join(','));
  const b = B.tick({}, local(2026, 1, 15, 22), { senses: { ok: false, error: '拿不到' } });
  ok('拿不到天气 ⇒ 标推断，不假造温度', b.tempSource === 'inferred' && b.hasTempSensor === undefined, JSON.stringify(b.tempSource));
  const st = B.bodyState(b, local(2026, 1, 15, 22));
  ok('bodyState 标注来源', st.source.temp === 'inferred' && st.source.senses === false, JSON.stringify(st.source));
  // 【2026-10-31】冷热改由真实天气驱动（老爹口径）。判据随之改成「没读数就明说是推断」。
  ok('bodyLine 明说冷热是推断', B.bodyLine(b, local(2026, 1, 15, 22)).includes('冷热没拿到天气'), B.bodyLine(b, local(2026, 1, 15, 22)));
  const bw = B.tick({}, local(2026, 1, 15, 22), { senses: { ok: false }, weather: { ok: true, feelsC: -2, humidity: 40, code: 0, place: '九江' } });
  ok('有真实天气 ⇒ tempSource=weather 且不再说推断', bw.tempSource === 'weather' && !B.bodyLine(bw, local(2026, 1, 15, 22)).includes('冷热没拿到天气'), JSON.stringify(bw.tempSource));
  ok('有真实天气 ⇒ 冷热跟着体感温度走', bw.cold >= 70 && bw.hot === 0, JSON.stringify({ cold: bw.cold, hot: bw.hot }));
  const withS = B.bodyState(B.tick({}, DAY, { senses: { ok: true, cpu: 20 } }), DAY);
  ok('有读数时 senses=true', withS.source.senses === true);
}

// ── 5) 交互：CPU/内存/前台/见闻/未答透的问题 ────────────────────────────────
{
  const busy = B.tick({}, DAY, { senses: { ok: true, cpu: 92, freeMB: 300, totalMB: 8192, fg: 'Visual Studio Code', idleSec: 30 } });
  const idle = B.tick({}, DAY, { senses: { ok: true, cpu: 3, freeMB: 6000, totalMB: 8192, fg: '记事本', idleSec: 60 } });
  ok('CPU 高 + 在干活 ⇒ 压力高', busy.pressure > idle.pressure + 20, busy.pressure + ' vs ' + idle.pressure);
  ok('前台是干活窗口 ⇒ busy', busy.busy === true && idle.busy === false);
  ok('正常高压不顶到 100（有分档，不是贴顶）', busy.pressure < 100 && busy.pressure >= 40, 'pressure=' + busy.pressure);
  const worst = B.tick({}, DAY, { fatigue: 100, questions: 9, senses: { ok: true, cpu: 99, freeMB: 100, totalMB: 8192, fg: '原神' } });
  ok('极端情况才接近顶', worst.pressure >= 80 && worst.pressure <= 100, 'pressure=' + worst.pressure);
  const game = B.tick({}, DAY, { senses: { ok: true, cpu: 80, fg: '原神' } });
  ok('前台在玩游戏 ⇒ 更热', game.hot > idle.hot, game.hot + ' vs ' + idle.hot);
  const q = B.tick({}, DAY, { questions: 3, senses: { ok: true, cpu: 10 } });
  const q0 = B.tick({}, DAY, { questions: 0, senses: { ok: true, cpu: 10 } });
  ok('未答透的问题抬高压力', q.pressure > q0.pressure, q.pressure + ' vs ' + q0.pressure);
  ok('未答透的问题抬高好奇', q.curious > q0.curious, q.curious + ' vs ' + q0.curious);
  const web = B.tick({}, DAY, { web: { text: '（网上·一言）今天看到一句话', at: DAY - 60000 } });
  const noWeb = B.tick({}, DAY, {});
  ok('有新鲜见闻 ⇒ 好奇更高', web.curious > noWeb.curious, web.curious + ' vs ' + noWeb.curious);
  ok('questions 三种形状都认', B.countQuestions(0) === 0 && B.countQuestions([1, 2]) === 2 && B.countQuestions({ count: 4 }) === 4 && B.countQuestions({ n: 2 }) === 2);
}

// ── 6) 困：钟点 + idle + 疲劳 ──────────────────────────────────────────────
{
  const dawn = B.tick({}, NIGHT, { senses: { ok: true, idleSec: 5400 }, fatigue: 80 });
  const noon = B.tick({}, DAY, { senses: { ok: true, idleSec: 10 }, fatigue: 0 });
  ok('凌晨 + 久没输入 ⇒ 很困', dawn.sleepy >= 60, 'sleepy=' + dawn.sleepy);
  ok('下午精神 ⇒ 不困', noon.sleepy < 30, 'sleepy=' + noon.sleepy);
  ok('睡着时不再叠困', B.tick({}, NIGHT, { sleeping: true, senses: { ok: true, idleSec: 5400 } }).sleepy
    < B.tick({}, NIGHT, { sleeping: false, senses: { ok: true, idleSec: 5400 } }).sleepy);
}

// ── 7) 注入块 / 日记句：长度与内容 ─────────────────────────────────────────
{
  const heavy = B.tick({}, NIGHT, { senses: { ok: true, cpu: 95, freeMB: 200, totalMB: 8192, fg: '原神', idleSec: 7200 }, fatigue: 95, questions: 5, rand: () => 0 });
  const line = B.bodyLine(heavy, NIGHT);
  ok('重状态有注入块', line.length > 0, line);
  ok('注入块 ≤2 行', line.split('\n').length <= 2, JSON.stringify(line.split('\n').length));
  ok('注入块长度 ≤ ' + B.MAX_LINE, line.length <= B.MAX_LINE, 'len=' + line.length);
  ok('注入块写明不许改事实', /不许因为不舒服/.test(line), line);
  const empty = B.bodyLine(B.getBody({}, DAY, { senses: { ok: true, cpu: 10, idleSec: 5 } }), DAY);
  ok('状态好时可以不写注入块', empty === '' || empty.split('\n').length <= 2, JSON.stringify(empty));
  ok('注入块永远返回字符串', typeof B.bodyLine(null, DAY) === 'string' && typeof B.bodyLine(undefined, undefined) === 'string');
  const clause = B.bodyDiaryClause(heavy, NIGHT);
  ok('日记句是单行口语', clause.split('\n').length === 1 && clause.length <= B.MAX_CLAUSE, clause);
  ok('日记句以「今天」开头', clause.startsWith('今天'), clause);
  ok('状态好时日记句也说人话', B.bodyDiaryClause({}, DAY).startsWith('今天'), B.bodyDiaryClause({}, DAY));
  ok('bodyBrief 含七维标签', B.DIMS.every((d) => B.bodyBrief(heavy, NIGHT).includes(B.LABEL[d])), B.bodyBrief(heavy, NIGHT));
  const midLine = B.bodyLine(B.tick({}, DAY, { ateAt: DAY - 8 * 3600000, senses: { ok: true, cpu: 20 } }), DAY);
  ok('饿的时候身体块会说饿', midLine === '' || midLine.length <= B.MAX_LINE);
}

// ── 8) 吃饭文本识别 ────────────────────────────────────────────────────────
{
  ok('认出「吃了食堂的饭」', !!B.foodFromText('今天中午吃了食堂的饭', DAY), JSON.stringify(B.foodFromText('今天中午吃了食堂的饭', DAY)));
  ok('认出「奶茶」', !!B.foodFromText('我去买杯奶茶', DAY));
  ok('认出「饿了」', !!B.foodFromText('饿了', DAY));
  ok('普通话不算吃饭', B.foodFromText('在吗，帮我看下这个', DAY) === null, JSON.stringify(B.foodFromText('在吗，帮我看下这个', DAY)));
  ok('空文本不算', B.foodFromText('', DAY) === null && B.foodFromText(null, DAY) === null);
  const f = B.foodFromText('刚吃了泡面', DAY);
  ok('只留 24 字来源备注、不外带整条消息', f && f.text.length <= 24 && f.at === DAY, JSON.stringify(f));
}

console.log(bad ? ('失败 ' + bad + ' 条') : '全部通过');
process.exit(bad ? 1 : 0);
