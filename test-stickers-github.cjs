'use strict';
/**
 * stickers-github.cjs 纯函数单元测试（不依赖网络，--dry/桩数据）
 * 覆盖：关键词匹配、下划线目录过滤、哈希去重、index 行格式、sniffExt、sha256
 */

const fs = require('fs');
const path = require('path');
const { matchKeywords, isInNonUnderscoreDir, sniffExt, sha256,
        filterImages, indexLine, collectExistingHashes, rawUrl,
        DEFAULT_REPO, DEFAULT_BRANCH } = require('./stickers-github.cjs');

let pass = 0, fail = 0;

function ok(label, cond) {
  if (cond) { console.log('[PASS] ' + label); pass++; }
  else { console.log('[FAIL] ' + label); fail++; }
}

function eq(label, a, b) { ok(label, a === b); }

function run() {
  // ----- matchKeywords -----
  eq('matchKeywords: 空关键词全匹配', matchKeywords('foo/bar.png', []), true);
  eq('matchKeywords: 单个命中', matchKeywords('foo/鱼/bar.png', ['鱼']), true);
  eq('matchKeywords: 多个关键词任一', matchKeywords('Fish/kitten.png', ['猫', 'fish']), true);
  eq('matchKeywords: 大小写不敏感', matchKeywords('FISH/Cat.png', ['fish']), true);
  eq('matchKeywords: 未命中返回 false', matchKeywords('dog/puppy.png', ['猫']), false);

  // ----- isInNonUnderscoreDir -----
  eq('isInNonUnderscoreDir: 正常路径通过', isInNonUnderscoreDir('memes/web/001.png'), true);
  eq('isInNonUnderscoreDir: 下划线目录被拦', isInNonUnderscoreDir('_incoming/001.png'), false);
  eq('isInNonUnderscoreDir: 点目录被拦', isInNonUnderscoreDir('.git/001.png'), false);
  eq('isInNonUnderscoreDir: 嵌套下划线也被拦', isInNonUnderscoreDir('memes/_blocked/001.png'), false);
  eq('isInNonUnderscoreDir: 下划线在文件名中但不是开头可通过', isInNonUnderscoreDir('memes/web/001_fish.png'), true);

  // ----- sniffExt -----
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const gifBuf = Buffer.from('GIF89a', 'ascii');
  const webpBuf = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii'), Buffer.alloc(1)]);
  eq('sniffExt: PNG', sniffExt(pngBuf), '.png');
  eq('sniffExt: JPG', sniffExt(jpgBuf), '.jpg');
  eq('sniffExt: GIF', sniffExt(gifBuf), '.gif');
  eq('sniffExt: WEBP', sniffExt(webpBuf), '.webp');
  eq('sniffExt: 未知返回 null', sniffExt(Buffer.from('random')), null);

  // ----- sha256 -----
  eq('sha256: 确定性', sha256(Buffer.from('hello')), sha256(Buffer.from('hello')));
  ok('sha256: 不同内容不同哈希', sha256(Buffer.from('a')) !== sha256(Buffer.from('b')));

  // ----- filterImages (纯函数，桩 tree) -----
  const stubTree = [
    { type: 'blob', path: 'memes/web/001.png' },
    { type: 'blob', path: 'memes/web/002.jpg' },
    { type: 'blob', path: '_incoming/001.png' },      // 下划线目录 -> 过滤
    { type: 'blob', path: 'memes/_blocked/003.png' }, // 嵌套下划线 -> 过滤
    { type: 'blob', path: 'memes/originals/cat.gif' },
    { type: 'blob', path: 'docs/readme.txt' },        // 非图片 -> 过滤
    { type: 'tree', path: 'memes/web' },              // 非 blob -> 过滤
    { type: 'blob', path: 'memes/web/fish_meme.png' },
  ];
  const res = filterImages(stubTree, ['鱼', 'fish', 'cat']);
  eq('filterImages: 过滤下划线/非图片/非blob', res.length, 2);
  ok('filterImages: 含关键词命中', res.includes('memes/web/fish_meme.png') && res.includes('memes/originals/cat.gif'));

  // 无关键词 -> 全部非下划线图片
  const resAll = filterImages(stubTree, []);
  eq('filterImages: 无关键词全匹配', resAll.length, 4);

  // ----- indexLine -----
  const line = indexLine('001.png', 'owner/repo', 'memes/web/001.png', 'abc123', ['鱼', '摸鱼']);
  const parts = line.split('\t');
  eq('indexLine: 5 字段', parts.length, 5);
  eq('indexLine: 字段顺序', parts[0], '001.png');
  ok('indexLine: 关键词用|拼', parts[4] === '鱼|摸鱼' || parts[4] === '摸鱼|鱼');

  // ----- rawUrl -----
  eq('rawUrl: 编码安全', rawUrl('owner/repo', 'main', 'path/with space.png'),
    'https://raw.githubusercontent.com/owner/repo/main/path/with%20space.png');

  // ----- collectExistingHashes (用临时目录) -----
  const tmp = fs.mkdtempSync(path.join(path.dirname(__filename), 'test-hashes-'));
  fs.mkdirSync(path.join(tmp, 'memes', 'web'), { recursive: true });
  fs.mkdirSync(path.join(tmp, '_incoming'), { recursive: true });
  const img1 = Buffer.from('img1');
  const img2 = Buffer.from('img2');
  fs.writeFileSync(path.join(tmp, 'memes', 'web', 'a.png'), img1);
  fs.writeFileSync(path.join(tmp, '_incoming', 'b.png'), img2); // 下划线目录应被忽略
  const set = collectExistingHashes(tmp);
  ok('collectExistingHashes: 只统计非下划线目录', set.has(sha256(img1)) && !set.has(sha256(img2)));

  // 清理临时目录
  fs.rmSync(tmp, { recursive: true, force: true });

  // ----- 统计 -----
  console.log('\n=== 总计: ' + pass + ' 通过 / ' + fail + ' 失败 ===');
  if (fail > 0) process.exit(1);
}

run();