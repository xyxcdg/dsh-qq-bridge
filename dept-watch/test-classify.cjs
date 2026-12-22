'use strict';
// test-classify.cjs —— 分级器正反断言（隔离单元测试，不碰生产、不连 ws）
// 用法：node test-classify.cjs
// 判据来自 background-worker-liveness / silent-failure-forensics：
//   每个"丢/推"分支都要有正反两条，证明"该推的推、该丢的丢"，而不是"没报错"。
const { classify, shortName } = require('./classify.cjs');

const SELF = '2659580483';
let pass = 0, fail = 0;
function eq(name, got, want) {
  const ok = got === want;
  if (ok) { pass++; } else { fail++; console.log('FAIL: ' + name + '  got=' + got + ' want=' + want); }
}

// 真实样本形状（录自 activity/raw 的真实行）
const S = (o) => Object.assign({ t: '2026-11-04T12:42:20.067Z', group: '1129208356', user: '3384853894', name: 'A2521谢衍鑫15970807424', role: 'owner', msgId: '238951589', text: '', segs: [] }, o);

// ---- 该推（key） ----
eq('部长安排-汇报', classify(S({ text: '注意下星期部门汇报' }), SELF).tier, 'key');
eq('@全体+交表', classify(S({ text: '明天交表', segs: [{ type: 'at', qq: 'all' }, { type: 'text', text: ' 明天交表' }] }), SELF).tier, 'key');
eq('文件上传', classify(S({ text: '', segs: [{ type: 'file', file: 'x.docx' }] }), SELF).tier, 'key');
eq('入群通知', classify(S({ text: 'A2621张三加入了群聊', segs: [] }), SELF).tier, 'key');
eq('献血名单', classify(S({ text: '献血已有两位部员，刘子恒和谢衍鑫' }), SELF).tier, 'key');
eq('截止时间', classify(S({ text: '报名截止时间是周五晚上' }), SELF).tier, 'key');
eq('开会', classify(S({ text: '明晚七点在学院楼开会' }), SELF).tier, 'key');

// ---- 不推：闲聊/确认（chat） ----
eq('哈哈', classify(S({ text: '哈哈哈哈' }), SELF).tier, 'chat');
eq('收到', classify(S({ text: '收到' }), SELF).tier, 'chat');
eq('ok', classify(S({ text: 'ok' }), SELF).tier, 'chat');
eq('纯表情图', classify(S({ text: '', segs: [{ type: 'face', id: '1' }] }), SELF).tier, 'chat');
eq('短问句', classify(S({ text: '吃了吗' }), SELF).tier, 'chat');
eq('好的收到谢谢', classify(S({ text: '好的收到谢谢' }), SELF).tier, 'chat');

// ---- 疑似有用（watch）：长、无关键词 -> 只落不推 ----
const w = classify(S({ text: '今天中午食堂的饭感觉比以前好吃了一点哈哈哈' }), SELF);
eq('长闲聊->watch', w.tier, 'watch');

// ---- 自己发的 -> drop ----
eq('自己发', classify(S({ user: SELF, text: '通知大家开会' }), SELF).tier, 'drop');
eq('非自己(同text)->key', classify(S({ user: '123', text: '通知大家开会' }), SELF).tier, 'key');

// ---- 反断言：空/坏输入不崩 ----
eq('null', classify(null, SELF).tier, 'drop');
eq('空对象', classify({}, SELF).tier, 'chat');

// ---- 名字归一 ----
eq('名字归一', shortName('A2521谢衍鑫15970807424'), 'A2521谢衍鑫');
const longName = '很长很长很长很长的昵称啊啊啊啊啊啊';   // >14 字
eq('名字兜底截断<=14', shortName(longName).length <= 14, true);
eq('名字兜底不截断短名', shortName('小谢'), '小谢');

console.log((fail === 0 ? 'PASS' : 'FAIL') + ' ' + pass + '/' + (pass + fail));
process.exit(fail === 0 ? 0 : 1);
