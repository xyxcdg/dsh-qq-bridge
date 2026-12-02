'use strict';
/**
 * test-life.cjs —— 「完整生命」三件套的回归（2026-10-23）
 * ①处境感：提示词里能说出几点、第几天、住在电脑里；
 * ②偏好演化：被夸进 likes、被凶进 dislikes，同句不重复；
 * ③生平：appendLife 落盘、recentLife 能读回、并进提示词。
 * 用 QQ_SELF_LIFE 指到沙箱，绝不碰真实 memory/life.md。
 */
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, 'tmp', 'life-test');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
process.env.QQ_SELF_LIFE = path.join(DIR, 'life.md');
process.env.QQ_SELF_DIARY = path.join(DIR, 'diary.txt');
const SELF = require('./self.cjs');

const now = Date.now();
let bad = 0;
const ok = (name, cond, extra) => { if (cond) console.log('[OK] ' + name); else { console.log('[FAIL] ' + name + (extra ? ' :: ' + extra : '')); bad++; } };

const s = SELF.ensure({}, now);
SELF.observe(s, { chKey: 'private:1001', name: '甲', text: '你好可爱呀', now: now });
SELF.observe(s, { chKey: 'private:1001', name: '甲', text: '你好可爱呀', now: now + 1000 });
SELF.observe(s, { chKey: 'private:1001', name: '甲', text: '滚开别烦我', now: now + 2000 });

ok('被夸进 likes', (s.likes || []).some((x) => x.includes('可爱')), JSON.stringify(s.likes));
ok('同句不重复记 likes', (s.likes || []).length === 1, JSON.stringify(s.likes));
ok('被凶进 dislikes', (s.dislikes || []).some((x) => x.includes('滚开')), JSON.stringify(s.dislikes));

const saved = SELF.appendLife('第 1 天：今天第一次被人夸可爱。', now);
ok('生平写入成功', !!saved && fs.existsSync(process.env.QQ_SELF_LIFE));
const recent = SELF.recentLife(4);
ok('生平能读回', recent.length === 1 && recent[0].includes('第一次被人夸可爱'), JSON.stringify(recent));

const block = String(SELF.selfBlock(s, 'private:1001', now + 5000));
ok('提示词含处境', /你的处境/.test(block) && /第 1 天/.test(block), block.slice(0, 120));
ok('提示词含时钟', /\d{2}:\d{2}/.test(block));
ok('提示词含喜欢', /开始喜欢/.test(block));
ok('提示词含生平', /你自己的生平/.test(block) && /第一次被人夸可爱/.test(block));
ok('不宣称事实来源', /不是事实来源|以工具为准/.test(block), block.slice(-160));

// 桌面日记 txt：writeDiary 应同时落一份
const line = SELF.writeDiary(SELF.ensure({}, now), now, 'calm');
const txtPath = process.env.QQ_SELF_DIARY;
ok('日记写进 txt', !!line && fs.existsSync(txtPath), String(line));
const txtBody = fs.existsSync(txtPath) ? fs.readFileSync(txtPath, 'utf8') : '';
ok('txt 里有那句日记', txtBody.includes(String(line || '').slice(0, 12)), txtBody.slice(0, 120));
ok('txt 带 BOM 头（记事本不乱码）', txtBody.charCodeAt(0) === 0xFEFF);
SELF.appendDiaryTxt('补一条测试', now + 1000);
ok('追加后仍是两行以上', fs.readFileSync(txtPath, 'utf8').split(/\r?\n/).filter((x) => x.startsWith('- ')).length >= 2);

// 【睡着规则】3 小时无人 → 恢复更快；首次入眠补算，地板 25；睡着不叠深夜疲惫
const now2 = Date.now();
const awake = SELF.ensure({}, now2 - 2 * 3600000);
awake.fatigue = 60; awake.lastSeen = now2 - 10000; // 10 秒前说过话
SELF.tick(awake, now2, {});
ok('醒着时按 12/h 恢复（10 秒变化很小）', awake.fatigue > 59.5, String(awake.fatigue));

const sleepy = SELF.ensure({}, now2 - 20 * 3600000);
sleepy.fatigue = 66; sleepy.lastSeen = now2 - 10 * 3600000; // 10 小时没人说话
SELF.tick(sleepy, now2, {});
ok('睡着：首次入眠补算到底', sleepy.fatigue === 25, String(sleepy.fatigue));
ok('睡着标志置位', sleepy.sleeping === true);

const woke = SELF.ensure({}, now2 - 20 * 3600000);
woke.fatigue = 40; woke.lastSeen = now2 - 5 * 3600000;
SELF.tick(woke, now2 - 19 * 3600000, {});
const before = woke.fatigue;
SELF.tick(woke, now2, {});
ok('睡着后再过一小时恢复 20/h', before - woke.fatigue >= 11, String(before) + '->' + String(woke.fatigue));

const back = SELF.ensure({}, now2 - 20 * 3600000);
back.fatigue = 30; back.lastSeen = now2 - 60000; back.sleeping = true;
SELF.tick(back, now2, {});
ok('有人说话后退出睡着', back.sleeping === false);

// 【2026-10-23 修】语义误判：句子里出现情感词 ≠ 冲她说的
const s2 = SELF.ensure({}, now);
SELF.observe(s2, { chKey: 'private:1002', name: '老爹', text: '设定里面你还是喜欢吃白饭的', now: now });
ok('提一句「喜欢」不算被夸（不记 likes）', !(s2.likes || []).length, JSON.stringify(s2.likes));
ok('提一句「喜欢」不进情绪事件', !(s2.events || []).some((e) => e.kind === 'praise'), JSON.stringify(s2.events));
SELF.observe(s2, { chKey: 'private:1002', name: '老爹', text: '大肥鱼你真可爱', now: now + 1000 });
ok('冲她说的夸才算被夸', (s2.likes || []).some((x) => x.includes('可爱')), JSON.stringify(s2.likes));
SELF.observe(s2, { chKey: 'private:1003', text: '烦死了今天作业好多', now: now + 2000 });
ok('抱怨作业不算凶她', !(s2.dislikes || []).some((x) => x.includes('烦')), JSON.stringify(s2.dislikes));

// 垃圾文本不进印象/注意力
const s3 = SELF.ensure({}, now);
SELF.observe(s3, { chKey: 'private:1004', text: '?', now: now });
SELF.observe(s3, { chKey: 'private:1004', text: '[图片] C:\\Users\\a\\b.png', now: now + 1000 });
ok('纯符号/图片路径不进印象', !/^[?？1]$/.test(String(s3.relations['private:1004'].impression || '')), JSON.stringify(s3.relations['private:1004']));
ok('图片路径不进注意力', !/C:/.test(String(s3.attention.focus || '')), String(s3.attention.focus));

// 念头：纯「?」不产生好奇；同类只挂一条
const st4 = SELF.ensure({}, now); st4.attention = { focus: '?', at: now };
// 【2026-10-30 修】原断言写成「think 返回 falsy」，但 think 里还有「23 点后想到提醒他早睡」这条独立分支
// ——白天跑绿、深夜跑红（时间耦合的假红）。改成只针对「好奇」，另用固定深夜时刻正面钉住提醒分支。
SELF.think(st4, now, { rand: () => 0 });
ok('注意力是「?」时不做好奇', !(st4.thoughts || []).some((t) => t.kind === 'curiosity'), JSON.stringify(st4.thoughts));
const st4b = SELF.ensure({}, now);
const lateNight = new Date(now); lateNight.setHours(23, 30, 0, 0);
SELF.think(st4b, lateNight.getTime(), { rand: () => 0 });
ok('深夜会想到提醒他早睡', (st4b.thoughts || []).some((t) => t.kind === 'plan'), JSON.stringify(st4b.thoughts));
const st5 = SELF.ensure({}, now);
st5.attention = { focus: '话说你的主动搭话功能呢？', at: now };
SELF.think(st5, now, { rand: () => 0 });
const extraTh = SELF.think(st5, now + 1000, { rand: () => 0 });
ok('同类念头不重复挂', !extraTh && st5.thoughts.filter((t) => !t.spoken).length === 1, JSON.stringify(st5.thoughts));

// 老状态自愈：垃圾念头与垃圾印象在 tick 里被清理
const st6 = SELF.ensure({}, now);
st6.thoughts = [{ at: now, kind: 'curiosity', text: '刚才那个问题（?）好像还能再讲深一点', spoken: false }];
st6.relations['private:1005'] = { closeness: 31, impression: '1', lastAt: now, msgs: 1 };
SELF.tick(st6, now + 1000, {});
ok('垃圾念头被清理', st6.thoughts.length === 0, JSON.stringify(st6.thoughts));
ok('垃圾印象被修成一句人话', st6.relations['private:1005'].impression !== '1', st6.relations['private:1005'].impression);


// 【2026-10-30 老爹要求「让她体会长大」】日记必须记事，不能只记次数；里程碑只留真事。
const di = SELF.ensure({}, now);
SELF.observe(di, { chKey: 'private:1001', name: '甲', text: '大肥鱼你真可爱', now: now });
const dnow = now + 26 * 3600000;
const dline = String(SELF.writeDiary(di, dnow, 'happy') || '');
ok('日记记事（含当天真事），不是只记次数', /被人夸了一句|心里冒出|听到一句话|跟 \d+ 说了|很安静/.test(dline), dline);
ok('日记仍带可查的回话总数', /回过 \d+ 次话/.test(dline), dline);
ok('日记不是旧的「到昨天为止」打卡格式', !/到昨天为止回过/.test(dline), dline);

SELF.appendLife('第 9 天：到昨天为止回过 999 次话。此刻心情 calm。', now);
SELF.appendLife('2026-10-22 — 第一次有了自己。', now);
const ms = SELF.milestones(4);
ok('里程碑能取到真事', ms.length >= 1, JSON.stringify(ms));
ok('里程碑踢掉次数统计行', !ms.some((x) => /回过\s*\d+\s*次话/.test(x)), JSON.stringify(ms));

console.log(bad ? ('失败 ' + bad + ' 条') : '全部通过');
process.exit(bad ? 1 : 0);
