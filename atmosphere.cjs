'use strict';
/**
 * atmosphere.cjs —— 「看气氛」的纯函数（无 IO、可单测）
 *
 * 起因（老爹 2026-10-24 原话）：「把 qq 机器人主动搭话的权重放高一点，但是要看氛围，
 * 如果群比较冷就少说话或者不说，好养成她的性格。」
 *
 * 两类气氛的判据**完全不同**，混在一起就会写错：
 *   1) 群（groupHeat）：「冷」= 现在没人在说话 / 别人之间在对接事情 / 她刚说完没人接。
 *      冷就一个字不说（连模型都不叫，省 token）；热才按热度把 chance 放大。
 *   2) 私聊（dmHeat）：「冷」**不等于**安静 —— 安静恰恰是主动搭话的时机（这个功能存在的理由）。
 *      所以这里绝不按安静时长降权。真正该降权的是「她连着主动、他都没回」
 *      （被无视 → 收着点，这是性格，不是记仇：他回一次就归零），
 *      以及「最近一天他基本没说话」（略降，别在他忙的时候刷存在感）。
 *
 * 纪律：只吃时间戳与配置，不读文件、不碰网络 —— 这样「她昨天在群里为什么没说话」
 * 可以用一条单测钉死，而不是靠翻日志猜。
 */

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function ratio(v, target) { return target <= 0 ? 0 : Math.min(1, v / target); }

/**
 * 群气氛。
 * @param {object} o
 * @param {number} o.now
 * @param {object} o.cfg 整个 bridge.config.json（读 groupChime.atmosphere）
 * @param {Array<{at:number, uid:string}>} o.msgs 最近**别人**发的消息样本（机器人自己的看 selfLastAt）
 * @param {number} o.selfLastAt 她上一次在群里说话的时间戳
 * @returns {{level:string, factor:number, reason:string, stats:object}} factor=0 表示这次别开口
 */
function groupHeat(o) {
  const now = num(o && o.now, Date.now());
  const G = (o && o.cfg && o.cfg.groupChime) || {};
  const A = G.atmosphere || {};
  const windowMs = num(A.windowMs, 60 * 60000);
  const coldAfterMs = num(A.coldAfterMs, 45 * 60000);
  const targetMsgs30 = num(A.targetMsgs30, 6);
  const targetUsers = num(A.targetUsers, 3);
  const coldFloor = clamp(num(A.coldFloor, 0.3), 0, 1);
  const selfQuietMs = num(A.selfQuietMs, 10 * 60000);
  const selfLastAt = num(o && o.selfLastAt, 0);

  const msgs = (Array.isArray(o && o.msgs) ? o.msgs : [])
    .map((m) => ({ at: num(m && m.at, 0), uid: String((m && m.uid) || '') }))
    // 未来时间戳（时钟漂移/脏数据）不算样本：age 必须是 [0, windowMs]
    .filter((m) => m.at > 0 && now - m.at >= 0 && now - m.at <= windowMs)
    .sort((a, b) => a.at - b.at);

  const lastOtherAt = msgs.length ? msgs[msgs.length - 1].at : 0;
  const gapMs = lastOtherAt ? now - lastOtherAt : null;
  const in30 = msgs.filter((m) => now - m.at <= 30 * 60000);
  const in10 = msgs.filter((m) => now - m.at <= 10 * 60000);
  const users30 = new Set(in30.map((m) => m.uid).filter(Boolean)).size;
  const users10 = new Set(in10.map((m) => m.uid).filter(Boolean)).size;
  const msgs10 = in10.length;
  const stats = {
    sample: msgs.length,
    msgs30: in30.length,
    msgs10,
    users30,
    gapMin: gapMs == null ? null : Math.round(gapMs / 60000),
  };

  // 样本为空 = 刚重启、或这个群今天没人说话：没有证据就当冷（不说比乱说安全）。
  if (!msgs.length) return { level: 'cold', factor: 0, reason: 'no-sample', stats };
  if (gapMs > coldAfterMs) return { level: 'cold', factor: 0, reason: 'silent-' + stats.gapMin + 'm', stats };
  // 【2026-10-24 实测修正】原来这里写的是「她说完 selfQuietMs 后仍没人接」——那是**永不触发**的判据：
  // 触发 maybeChime 必须有新消息，而新消息必然让 lastOtherAt 超过 selfLastAt，条件当场失效。
  // 换成两条在真实群里会发生的：
  // ① 她刚说完（selfQuietMs 内）就别再插 —— 防连发（minGapMs 是配置层的门，这条是气氛层的）。
  if (selfLastAt > 0 && now - selfLastAt < selfQuietMs) {
    return { level: 'cold', factor: 0, reason: 'just-talked', stats };
  }
  // ② 同一个人 10 分钟内连着说 ≥3 条、没有别人插话 = 独白 / 在跟不在场的人说话，别插嘴。
  if (msgs10 >= 3 && users10 <= 1) {
    return { level: 'cold', factor: 0, reason: 'monologue-' + msgs10, stats };
  }

  const heat = 0.55 * ratio(in30.length, targetMsgs30)
    + 0.30 * ratio(users30, targetUsers)
    + 0.15 * (msgs10 > 0 ? 1 : 0);
  const factor = clamp(coldFloor + (1 - coldFloor) * heat, 0, 1);
  return {
    level: heat >= 0.7 ? 'hot' : heat >= 0.4 ? 'warm' : 'quiet',
    factor: Number(factor.toFixed(3)),
    reason: 'heat-' + heat.toFixed(2),
    stats,
  };
}

/**
 * 私聊气氛。只看「他回不回她」与「最近一天他热不热」——**不看安静时长**。
 * @param {object} o
 * @param {number} o.now
 * @param {object} o.cfg
 * @param {number} o.ignoredStreak 她连续主动、他都没回的次数
 * @param {number[]} o.activeAt 最近他主动说话的时间戳（只要 24 小时内的）
 * @returns {{level:string, factor:number, reason:string, stats:object}}
 */
function dmHeat(o) {
  const now = num(o && o.now, Date.now());
  const P = (o && o.cfg && o.cfg.proactive) || {};
  const A = P.atmosphere || {};
  const ignoredStreak = Math.max(0, num(o && o.ignoredStreak, 0));
  const stopAfter = Math.max(1, num(A.stopAfterIgnored, 3));
  const activeAt = (Array.isArray(o && o.activeAt) ? o.activeAt : [])
    .map(Number)
    .filter((t) => t > 0 && now - t <= 24 * 3600000);

  const stats = { active24: activeAt.length, ignoredStreak };
  if (ignoredStreak >= stopAfter) return { level: 'cold', factor: 0, reason: 'ignored-' + ignoredStreak, stats };

  let factor = 1;
  let level = 'normal';
  if (ignoredStreak === 1) { factor = 0.6; level = 'shy'; }
  else if (ignoredStreak === 2) { factor = 0.35; level = 'shy'; }
  if (activeAt.length >= 3) { factor = factor * 1.25; if (level !== 'shy') level = 'warm'; }
  else if (!activeAt.length) { factor = factor * 0.85; if (level !== 'shy') level = 'quiet'; }

  return {
    level,
    factor: Number(clamp(factor, 0, 1.3).toFixed(3)),
    reason: 'active24=' + stats.active24 + (ignoredStreak ? ',ignored=' + ignoredStreak : ''),
    stats,
  };
}

module.exports = { groupHeat, dmHeat };
