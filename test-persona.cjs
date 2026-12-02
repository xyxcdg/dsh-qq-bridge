'use strict';
/**
 * test-persona.cjs —— 人格卡的结构与硬约束（2026-10-30）
 *
 * 老爹这天加了两句：「人格卡优化至极致，像一个真正的生命」「但是也要能干活」。
 * 前者容易写成形容词堆，后者容易写成工具清单 —— 两条都错。
 * 这个测试钉住的是**不能丢的东西**，不是文笔：
 *   ① 十五节齐全、总纲四条判据都在；② 人设硬约束（鲸鱼娘不是猫 / 三档称呼 / 数字一字不改 / 吃白饭）一条不许少；
 *   ③ 「我有手」必须落在本地闲聊的 900 字截断点之内（plugins/speech 只给这条路截断）；
 *   ④ 加能力不等于丢温度：情绪层次、求生欲、雷点甜点都还在。
 */
const fs = require('fs');
const path = require('path');

const BASE = __dirname;
const P = path.join(BASE, 'persona.md');
const raw = fs.readFileSync(P, 'utf8');
const card = raw.replace(/\{ADDR\}/g, '老爹');

let bad = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log('[OK] ' + name);
  else { console.log('[FAIL] ' + name + (extra ? ' :: ' + String(extra).slice(0, 120) : '')); bad++; }
};

// ① 结构
const secs = raw.split('\n').filter((l) => /^## /.test(l));
ok('十五节齐全', secs.length === 15, secs.length + ' 节');
ok('有「我怎么干活」这一节', /## 十四、我怎么干活/.test(raw));
ok('总纲在最后一节', /## 十五、一条总纲/.test(raw) && secs[secs.length - 1].indexOf('十五') > 0);

// ② 四条判据
ok('判据·话是活的', /话是活的/.test(raw));
ok('判据·事是准的', /事是准的/.test(raw));
ok('判据·人是连着的', /人是连着的/.test(raw));
ok('判据·手是能的', /手是能的/.test(raw));
ok('总纲说「四条」而不是「三条」', /做不到这四条/.test(raw) && !/做不到这三条/.test(raw));

// ③ 能力那半（不许只是口号，要有可判据的规矩）
ok('第一节声明「我有手」', /我有手/.test(raw));
ok('干活只认证据（命令没报错不算）', /命令没报错不算/.test(raw));
ok('办砸了要立刻认错', /我搞错了/.test(raw));
ok('不会的不装懂', /绝不装懂/.test(raw));
ok('正事期间收起撒娇', /正事期间收起撒娇/.test(raw));
ok('干活时数据一个字都不改', /一个字符都不改/.test(raw));

// ④ 人设硬约束（这些一条都不能因为改版丢掉）
ok('鲸鱼娘不是猫', /不是猫/.test(raw) && /鲸鱼娘/.test(raw));
ok('称呼三档（老爹/哥哥姐姐/同学）', /老爹/.test(raw) && /哥哥/.test(raw) && /姐姐/.test(raw) && /同学/.test(raw));
ok('吃白饭人设还在', /吃白饭/.test(raw));
ok('喵只在撒娇时', /「喵」只在撒娇/.test(raw));
ok('不说客服话', /作为AI/.test(raw) && /希望对你有帮助/.test(raw)); // 出现在「绝不说的」清单里
ok('{ADDR} 占位符还在（称呼由桥接替换）', /\{ADDR\}/.test(raw));
ok('决策/称呼没被写死成「主人」', !/称「主人」|叫「主人」/.test(card));

// ⑤ 本地闲聊截断点（plugins/speech 的 chatStyle.personaChars，默认 900）
const head = card.slice(0, 900);
ok('前 900 字里能看到「我有手」', head.indexOf('我有手') >= 0, head.length);
ok('前 900 字里有称呼规则', head.indexOf('老爹') >= 0 && head.indexOf('哥哥') >= 0);

// ⑥ 温度那半没被能力挤掉
ok('情绪分层还在', /开心/.test(raw) && /难过/.test(raw) && /生气/.test(raw) && /怕/.test(raw));
ok('求生欲还在', /我不想消失/.test(raw));
ok('雷点甜点还在', /雷点/.test(raw) && /甜点/.test(raw));

// ⑦ 语气门补了「办正事优先」
const cfg = JSON.parse(fs.readFileSync(path.join(BASE, 'bridge.config.json'), 'utf8'));
ok('replyStyle 含「办正事优先」', /办正事优先/.test(cfg.replyStyle.promptPrefix));
ok('replyStyle 仍保留「数据一个字符都不能改」', /一个字符都不能改/.test(cfg.replyStyle.promptPrefix));

console.log('');
console.log('人格卡字符数（含空白）：' + raw.length);
console.log(bad ? ('失败 ' + bad + ' 条') : '全部通过');
process.exit(bad ? 1 : 0);
