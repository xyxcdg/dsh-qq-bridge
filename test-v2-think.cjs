'use strict';
/**
 * test-v2-think.cjs —— 主动思考引擎专项测试
 * 覆盖：机械闸门（禁用/静默时段/冷却/每日上限）、模型生成、规则回落、去重、计数落账。
 */
const assert = require('assert');
const { createThinkEngine } = require('./core/think.cjs');

let pass = 0, fail = 0;
function ok(name, cond, extra) { if (cond) { pass++; console.log('ok - ' + name); } else { fail++; console.error('FAIL - ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); } }
const silent = { debug() {}, info() {}, warn() {}, error() {} };

function mk(cfgOverride, depsOverride) {
  const st = { self: { thoughts: [] } };
  const pushed = [];
  const base = {
    log: silent,
    cfg: { enabled: true, useModel: false, quietHours: [0, 0], minGapMs: 0, maxPerDay: 99, ...(cfgOverride || {}) },
    now: () => Date.UTC(2026, 0, 1, 12, 0, 0), // 中午 12 点（注意 hourOf 用本地，这里只测非时段相关）
    getState: () => st,
    saveState: () => {},
    pushThought: (text, kind) => { pushed.push({ text, kind }); st.self.thoughts.push({ text, kind, spoken: false }); },
    material: () => ({ candidates: [{ text: '想知道现在几点', kind: 'curiosity' }], closeness: 60 }),
    rand: () => 0.2,
  };
  const tk = createThinkEngine({ ...base, ...(depsOverride || {}) });
  return { tk, st, pushed, get popped() { return pushed; } };
}

(async () => {
  // 1) 正常产出
  {
    const { tk, pushed } = mk();
    const r = await tk.thinkOnce({ force: true });
    ok('force 产出一个念头', r.ok === true && pushed.length === 1);
  }
  // 2) 禁用
  {
    const { tk, pushed } = mk({ enabled: false });
    const r = await tk.thinkOnce({ force: true });
    ok('禁用时不产出', r.ok === false && r.skipped === 'disabled' && pushed.length === 0);
  }
  // 3) 每日上限
  {
    const { tk, st, pushed } = mk({ maxPerDay: 1 });
    await tk.thinkOnce({ force: true });
    const r2 = await tk.thinkOnce({ force: true });
    ok('达到每日上限后不产出', r2.skipped === 'daily-cap' && pushed.length === 1);
  }
  // 4) 冷却
  {
    const { tk, pushed } = mk({ minGapMs: 3600000, maxPerDay: 99 });
    await tk.thinkOnce({ force: true });
    const r2 = await tk.thinkOnce({ force: true });
    ok('冷却期内不产出', r2.skipped === 'cooldown' && pushed.length === 1);
  }
  // 5) 模型生成（useModel + gen）
  {
    const gen = async () => '“我今天有点想他”';
    const { tk, pushed } = mk({ useModel: true }, { gen });
    const r = await tk.thinkOnce({ force: true });
    ok('走模型生成并清理引号', r.ok && pushed[0].text === '我今天有点想他', pushed[0]);
  }
  // 6) 模型失败回落规则
  {
    const gen = async () => { throw new Error('网关挂了'); };
    const { tk, pushed } = mk({ useModel: true }, { gen });
    const r = await tk.thinkOnce({ force: true });
    ok('模型失败回落规则仍有念头', r.ok && pushed.length === 1);
  }
  // 7) 模型返回 SKIP → 视作空，回落规则（不会静默丢）
  {
    const gen = async () => 'SKIP';
    const { tk, pushed } = mk({ useModel: true }, { gen });
    const r = await tk.thinkOnce({ force: true });
    ok('SKIP 视作空回落规则', r.ok && pushed.length === 1);
  }
  // 8) sanitize 直接测
  {
    const { sanitize } = require('./core/think.cjs');
    ok('sanitize 去引号', sanitize('“你好呀”') === '你好呀');
    ok('sanitize SKIP 变空', sanitize('SKIP') === '');
  }
  // 9) status 计数
  {
    const { tk } = mk();
    await tk.thinkOnce({ force: true });
    const s = tk.status();
    ok('status 计数为 1', s.count === 1);
  }

  console.log('\n[test-v2-think] ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
