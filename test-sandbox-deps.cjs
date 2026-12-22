'use strict';
/**
 * test-sandbox-deps.cjs —— 沙箱测试的依赖收集（2026-10-23）
 *
 * 起因：四个沙箱测试（addressing / lists / preempt / recycle-age）各自手写一份 DEPS 白名单。
 * 2026-10-23 bridge.js 新加 `require('./browse.cjs')`，没人同步白名单 ⇒ 沙箱里的 bridge
 * 一启动就 MODULE_NOT_FOUND 死掉，而测试只看到「没捕获到提示词（任务没跑）」，四条一起红，
 * 长得像业务回归。手写白名单必然会再次漏。
 *
 * 做法：直接从 bridge.js 里解析 `require('./x')`，按存在性补扩展名；找不到就**立刻抛错**
 * （而不是静默 continue），因为少一个依赖的后果是整条测试失去意义。
 */
const fs = require('fs');
const path = require('path');

// 不是 require 进来、但运行时会被读的资源
// freedom.cjs 现在由插件内核按 manifest 动态装载（bridge.js 不再静态 require），
// 沙箱必须显式带上，否则内核里 freedom 包装器找不到 ../../freedom.cjs。
const EXTRA = ['see.ps1', 'persona.md', 'freedom.cjs'];

function localDeps(srcDir) {
  const out = new Set(['bridge.js', ...EXTRA]);
  const js = fs.readFileSync(path.join(srcDir, 'bridge.js'), 'utf8');
  const re = /require\(\s*['"](\.\/[^'"]+)['"]\s*\)/g;
  let m;
  const missing = [];
  while ((m = re.exec(js))) {
    const rel = m[1].slice(2);
    // 【2026-10-30 修】`require('./plugins/speech')` 指向的是**目录**，旧逻辑只试
    // rel / rel.cjs / rel.js / rel.json，目录被判成 isFile()=false ⇒ 误报「模块不存在」，
    // 于是 11 个 e2e 沙箱测试一起红（长得像业务回归）。补上目录入口的两种写法。
    const hit = [rel, rel + '.cjs', rel + '.js', rel + '.json', rel + '/index.js', rel + '/index.cjs']
      .map((c) => path.join(srcDir, c))
      .find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    // 【2026-10-25 修】以前这里是 path.basename(hit)：只要 bridge require 了子目录里的模块
    // （比如新加的 ./activity/digest.cjs），沙箱会把它平铺到根目录，随后去 srcDir/'digest.cjs'
    // 找不到 → 抛「沙箱缺依赖」。保留相对路径，子目录一层层建。
    if (hit) out.add(path.relative(srcDir, hit).replace(/\\/g, '/'));
    else missing.push(rel);
  }
  // 【2026-11-16 修】bridge.js 里有 `require(path.join(BASE,'freedom.cjs'))` 这种**动态** require，
  // 上面的静态正则扫不到 ⇒ 沙箱 bridge 一启动就 MODULE_NOT_FOUND（缺 freedom.cjs），
  // addressing / lists 两个 e2e 测试全红，长得像业务回归。这里补抓 path.join(BASE|__dirname,'x') 形式。
  const reDyn = /require\(\s*path\.join\(\s*(?:BASE|__dirname)\s*,\s*['"]([^'"]+)['"]\s*\)\s*\)/g;
  let mm;
  while ((mm = reDyn.exec(js))) {
    const rel = mm[1].replace(/\\/g, '/');
    const hit = [rel, rel + '.cjs', rel + '.js', rel + '.json', rel + '/index.js', rel + '/index.cjs']
      .map((c) => path.join(srcDir, c))
      .find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (hit) out.add(path.relative(srcDir, hit).replace(/\\/g, '/'));
    else missing.push(rel);
  }
  if (missing.length) throw new Error('bridge.js 引用了不存在的本地模块: ' + missing.join(', '));
  return [...out];
}

// 【2026-10-24】只扫 bridge.js 不够：它 require 的 localchat.cjs 自己又 require
// '../tools/websearch/search.cjs'（还要读同目录 data/cities.json）。不递归就会在沙箱里
// 静默变成 SEARCH=null（搜索开关形同关掉），测试照样绿 —— 所以这里递归，并按相对层级落盘。
const REQ_RE = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

function resolveFile(base) {
  return [base, base + '.cjs', base + '.js', base + '.json']
    .map((c) => path.resolve(c))
    .find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
}

/** 把 bridge.js 及其**传递**本地依赖拷进沙箱目录；缺任何文件直接抛错。 */
function copyDeps(srcDir, dir) {
  const copied = [];
  const queue = [];
  for (const f of localDeps(srcDir)) {
    const from = path.join(srcDir, f);
    if (!fs.existsSync(from)) throw new Error('沙箱缺依赖: ' + f);
    const to = path.join(dir, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    copied.push(f);
    if (/\.(c?js)$/.test(f)) queue.push(from);
  }
  const seen = new Set(copied.map((f) => path.resolve(srcDir, f)));
  while (queue.length) {
    const file = queue.shift();
    const code = fs.readFileSync(file, 'utf8');
    REQ_RE.lastIndex = 0;
    let m;
    while ((m = REQ_RE.exec(code))) {
      const abs = resolveFile(path.resolve(path.dirname(file), m[1]));
      if (!abs || seen.has(abs)) continue;
      seen.add(abs);
      const rel = path.relative(path.resolve(srcDir), abs);   // 可能带 ../（例如 ../../tools/websearch/search.cjs）
      const dest = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(abs, dest);
      copied.push(rel);
      if (/\.(c?js)$/.test(abs)) queue.push(abs);
      // 有些模块运行时要读同目录的数据文件（search.cjs -> data/cities.json）
      const dataDir = path.join(path.dirname(abs), 'data');
      if (fs.existsSync(dataDir) && fs.statSync(dataDir).isDirectory()) {
        const destData = path.join(path.dirname(dest), 'data');
        fs.cpSync(dataDir, destData, { recursive: true });
        copied.push(path.relative(path.resolve(srcDir), dataDir) + '/');
      }
    }
  }
  copyExtraTrees(srcDir, dir, copied);
  return copied;
}

/** 动态 require（路径由 path.join 拼出来）扫不到，只能显式声明：模块 -> 它运行时要访问的兄弟目录。 */
const EXTRA_TREES = [
  // localchat.cjs 里是 require(path.join(__dirname,'..','tools','websearch','search.cjs'))
  { when: 'localchat.cjs', from: ['..', 'tools', 'websearch'], to: ['..', 'tools', 'websearch'] },
  // 【2026-12-22 插件内核 v2】plugins/index.js 通过 manifest.json 动态装载全部能力插件；
  // 这些模块不是静态 require，copyDeps 扫不到，必须整棵 plugins/ 一起进沙箱，否则 e2e 沙箱起不来。
  { when: 'plugins/index.js', from: ['plugins'], to: ['plugins'] },
];

function copyExtraTrees(srcDir, dir, copied) {
  for (const t of EXTRA_TREES) {
    if (!copied.includes(t.when)) continue;
    const from = path.resolve(srcDir, ...t.from);
    if (!fs.existsSync(from)) continue;   // 没装就跳过（模块自己有 try/catch）
    const to = path.resolve(dir, ...t.to);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
    copied.push(path.relative(srcDir, from) + '/');
  }
  return copied;
}

module.exports = { localDeps, copyDeps, EXTRA, copyExtraTrees };
