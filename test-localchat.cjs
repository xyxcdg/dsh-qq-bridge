'use strict';
// test-localchat.cjs — 钉住「哪些话交给本地模型、哪些必须走 API」的判据。
const L = require('./localchat.cjs');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('[OK] ' + name + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('[FAIL] ' + name + (extra ? '  ' + extra : '')); }
}
const cfg = { maxChars: 80 };

// 该本地接的
// 【2026-10-24 检查修复】「今天好累啊」已改判 emotion（本地 7B 会回心理咨询腔），见下面的 API 用例。
for (const t of ['在吗', '你会不会想我', '晚安啦', '我刚刚去跑步了，跑完心情特别好', '晚上吃了火锅']) {
  const r = L.isCasual(t, { cfg: cfg });
  ok('本地闲聊: ' + t, r.ok, r.reason);
}
// 短句撒娇里的「怎么」不该被踢给 API
ok('短句怎么=闲聊', L.isCasual('你怎么这么可爱', { cfg: cfg }).ok);
ok('短句为什么=闲聊', L.isCasual('为什么呀', { cfg: cfg }).ok);

// 必须走 API 的
const apiCases = [
  ['帮我查一下明天的天气', 'task-word'],
  ['现在几点', 'fact-query'],
  ['余额还有多少', 'fact-query'],
  ['文艺部名单整理一下', 'task-word'],
  ['这个报错怎么修啊，我搞了一晚上了', 'howto'],
  ['大肥鱼 帮我看看电脑', 'cmd'],
  // 【2026-10-24 真实事故】本地 7B 对情绪/亲情话只会说客服腔，这类一律交给大模型。
  ['我的女儿，爸爸真的累了', 'emotion'],
  ['今天好累啊', 'emotion'],
  ['最近压力好大，睡不着', 'emotion'],
  ['我想哭了', 'emotion'],
];
for (const [t, why] of apiCases) {
  const r = L.isCasual(t, { cfg: cfg });
  ok('走API(' + why + '): ' + t, !r.ok, r.reason);
}
// 【2026-10-24 老爹改口径】所有闲聊都是本地：群里、带触发词的短句都接，只有内容像活儿才走 API
ok('群里闲聊也走本地', L.isCasual('在吗', { cfg: cfg, group: true }).ok);
// 【2026-10-24 线上实测】群里聊「模型/人格/部署」这类元话题时 7B 只会说废话，一律走 API
ok('元话题也交给她自己接（模型）', L.isCasual('你是什么模型的', { cfg: cfg, group: true }).ok);
ok('「部署」算活儿仍走 API', !L.isCasual('我给你部署一个人格吧', { cfg: cfg, group: true }).ok);
ok('喊名字仍是闲聊', L.isCasual('大肥鱼 晚安啦', { cfg: cfg }).ok);
ok('带触发词的闲聊也走本地', L.isCasual('你今天怎么这么可爱呀', { cfg: cfg, isCmd: true }).ok);
ok('带触发词的活儿仍走 API', !L.isCasual('帮我查一下明天的天气', { cfg: cfg, isCmd: true }).ok);
ok('带图不走本地', !L.isCasual('看看这个', { cfg: cfg, hasMedia: true }).ok);
ok('超长不走本地', !L.isCasual('我'.repeat(120), { cfg: cfg }).ok);
ok('空消息不走本地', !L.isCasual('  ', { cfg: cfg }).ok);

// 【2026-10-24 老爹明确「垃圾对话也是人的一种行为，不要干扰她自己」】
// 这里不再按内容丢弃她的话，只保留格式清洗。以下断言钉住"放行"这个行为。
ok('客服腔原样放行（不干扰她）', L.clean('作为一个AI，我无法回答这个问题').length > 0);
ok('自曝身份原样放行', /AI角色/.test(L.clean('抱歉，我并不是一个真实的人，只是一个AI角色')));
ok('提到实现细节原样放行', /DSH/.test(L.clean('我会通过DSH地址获取设置信息')));
ok('think 标签被剥掉', L.clean('<think>思考中</think>好呀，我在呢') === '好呀，我在呢');

console.log('---');
console.log(pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
