'use strict';
// classify.cjs —— 部门情况分级（纯函数，无 IO，可单测）
// 目标（老爹 2026-11-04 口径）：闲聊不推，只做简要汇报。
//   tier=key   -> 关键情况：落 signals + 推送给老爹
//   tier=watch -> 疑似有用：只落 signals，不推（备查）
//   tier=chat  -> 闲聊/表情/短确认：丢弃，不落不推（只计数，证明"抓到了但按规则静音"）
//   tier=drop  -> 自己发的 / 无法识别：丢弃
//
// 判据是"宽进信号、严出推送"：宁可漏推一条（备查里还有），也不拿闲聊烦老爹。

// 命中即 key（部门事务高频词）。宁可偶尔多推一条，也不漏事。
const KEY_WORDS = [
  '通知', '公告', '公示', '安排', '时间', '地点', '截止', 'deadline', 'DDL',
  '开会', '会议', '例会', '集合', '签到', '报名', '接龙', '统计', '汇总',
  '提交', '上交', '交表', '交材料', '材料', '文件', '表格', '名单', '汇总表',
  '任务', '分工', '分配', '负责', '值班', '彩排', '排练', '训练', '选拔', '面试',
  '活动', '比赛', '汇报', '总结', '加分', '志愿', '时长', '献血', '场地', '器材',
  '请假', '务必', '紧急', '抓紧', '尽快', '请各位', '收到请回复', '收到回复',
  '全体成员', '主席', '部长', '助教', '老师', '学院', '团委', '学生会',
  '重要', '注意', '确认', '要求', '必须', '截止时间', '开始', '改期', '延期'
];

// 事件类文本（入群/退群/设置管理员等系统通知）
const EVENT_RE = /(加入了群聊|加入群聊|加入群|退出了群聊|退出群聊|退出群|移出群聊|移出本群|被设为管理员|被取消管理员)/;

// segs 里出现这些类型 -> 视为"发了东西"（文件/卡片/视频/语音/合并转发），属要事
const STRONG_SEG_TYPES = new Set(['file', 'json', 'video', 'record', 'forward']);

function segList(rec) {
  return Array.isArray(rec && rec.segs) ? rec.segs : [];
}
function hasStrongSeg(segs) {
  for (const s of segs) if (s && STRONG_SEG_TYPES.has(String(s.type || ''))) return true;
  return false;
}
function hasAtAll(segs) {
  for (const s of segs) {
    if (!s || String(s.type || '') !== 'at') continue;
    const q = String(s.qq == null ? '' : s.qq);
    if (q === 'all' || q === '0' || q === 'everyone') return true;
  }
  return false;
}
function matchKeywords(text) {
  const hit = [];
  for (const w of KEY_WORDS) if (w && text.indexOf(w) >= 0) hit.push(w);
  return hit;
}
// 取一个干净的名字：优先 "A\d{4}姓名"，否则截断
function shortName(name) {
  const s = String(name || '').trim();
  const m = s.match(/A\d{4}[\u4e00-\u9fa5]{2,4}/);
  if (m) return m[0];
  return s.length > 14 ? s.slice(0, 14) : s;
}

// 主分级。selfQQ 传入用于过滤自己发的。
function classify(rec, selfQQ) {
  const out = { tier: 'chat', reasons: [] };
  if (!rec || typeof rec !== 'object') { out.tier = 'drop'; out.reasons.push('bad-rec'); return out; }

  const user = String(rec.user == null ? '' : rec.user);
  if (selfQQ && user && user === String(selfQQ)) { out.tier = 'drop'; out.reasons.push('self'); return out; }

  const text = String(rec.text == null ? '' : rec.text).trim();
  const segs = segList(rec);

  // 1) 事件通知
  if (EVENT_RE.test(text)) { out.tier = 'key'; out.reasons.push('event'); return out; }
  // 2) 发了文件/卡片等
  if (hasStrongSeg(segs)) { out.tier = 'key'; out.reasons.push('file/card'); return out; }
  // 3) @全体 / 文本里 @全体成员
  if (hasAtAll(segs) || text.indexOf('@全体成员') >= 0) { out.tier = 'key'; out.reasons.push('at-all'); return out; }
  // 4) 命中部门事务关键词
  const kw = matchKeywords(text);
  if (kw.length) { out.tier = 'key'; out.reasons = kw.slice(0, 5); return out; }

  // 5) 空文本（纯图片/表情）
  if (!text) {
    out.tier = 'chat'; out.reasons.push('empty'); return out;
  }
  // 6) 短句/确认（≤9 字且无关键词）-> 闲聊
  if (text.length <= 9) { out.tier = 'chat'; out.reasons.push('short'); return out; }
  // 7) 其余较长、无关键词 -> 疑似有用：只落 signals 不推
  out.tier = 'watch'; out.reasons.push('long-unmatched'); return out;
}

module.exports = { classify, shortName, matchKeywords, KEY_WORDS };
