/* ============================================================
 * 剧情机械核查（无浏览器）
 * 用法：node tools/audit_story.js
 * 提取 give/take 物品流转、旗标 set/check、随从加入点与各章提及、
 * 主线/支线流转、死亡相关旗标，按章节归位，供剧情一致性分析。
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../js/world.js'), 'utf8');
const lines = src.split(/\r?\n/);

/* 章节行范围（由 grep -n "ch: '" 统计得出；大改后需重测） */
const CHAPTERS = [
  ['序章', 2942, 3289],
  ['第一部', 3335, 5114],
  ['第二部', 5159, 6855],
  ['第三部', 6919, 7921],
  ['第四部', 7991, 8734],
  ['第五部', 8771, 9450],
  ['第六部', 9492, 10141],
  ['终部', 10197, 10746],
];
function chapterOf(ln) {
  for (const [name, a, b] of CHAPTERS) if (ln >= a && ln <= b) return name;
  if (ln < 2942) return '数据层';
  return '尾部系统';
}
/* 当前地点追踪：顶层两空格缩进 `  id: {` */
let curLoc = '?';

const R = {
  give: [], take: [], flagSet: [], flagChk: [], partyJoin: [], partyName: {},
  quest: [], sideQ: [], finishSide: [], deathFlag: [],
};
const PNAME = { aria: '艾莉娅', thorne: '索恩', kaya: '卡雅' };

lines.forEach((l, i) => {
  const ln = i + 1, ch = chapterOf(ln);
  const locM = l.match(/^  ([a-zA-Z_0-9]+): \{/);
  if (locM) curLoc = locM[1];
  const tag = `${ch} @${ln} (${curLoc})`;
  for (const m of l.matchAll(/\bgive\(\s*'([^']+)'/g)) R.give.push([m[1], tag]);
  for (const m of l.matchAll(/\btake\(\s*'([^']+)'/g)) R.take.push([m[1], tag]);
  for (const m of l.matchAll(/\bsetFlag\(([^)]*)\)/g)) {
    for (const f of m[1].matchAll(/'([^']+)'/g)) R.flagSet.push([f[1], tag]);
  }
  for (const m of l.matchAll(/flag:\s*\[?\s*'([^']+)'/g)) R.flagSet.push([m[1], tag + ' [fx]']);
  for (const m of l.matchAll(/\bS\.flags\[?\s*['\.]?([a-zA-Z_0-9]+)/g)) R.flagChk.push([m[1], tag]);
  for (const m of l.matchAll(/\bpartyJoin\(\s*'([^']+)'/g)) R.partyJoin.push([m[1], tag]);
  for (const pid of Object.keys(PNAME)) {
    if (l.includes(PNAME[pid])) (R.partyName[pid] = R.partyName[pid] || []).push(`${ch} @${ln}`);
  }
  for (const m of l.matchAll(/\bquest\(\s*'([^']+)'/g)) R.quest.push([m[1], tag]);
  for (const m of l.matchAll(/\bsideQuest\(\s*'([^']+)'/g)) R.sideQ.push([m[1], tag]);
  for (const m of l.matchAll(/\bfinishSide\(\s*'([^']+)'/g)) R.finishSide.push([m[1], tag]);
  for (const m of l.matchAll(/['\.](\w*[Dd]ead|slain\w*)\b/g)) R.deathFlag.push([m[1], tag]);
});

const tally = arr => { const t = {}; for (const [id, tag] of arr) (t[id] = t[id] || []).push(tag); return t; };
const fmt = t => Object.entries(t).map(([id, tags]) => `  ${id} (${tags.length}): ${tags.join(' | ')}`).join('\n');

console.log('======== 1. 物品 give/take 流转 ========');
const g = tally(R.give), t = tally(R.take);
const allIds = new Set([...Object.keys(g), ...Object.keys(t)]);
for (const id of [...allIds].sort()) {
  const gv = g[id] || [], tk = t[id] || [];
  console.log(`  [${id}]  give×${gv.length} take×${tk.length}`);
  if (gv.length) console.log(`    给出: ${gv.join(' | ')}`);
  if (tk.length) console.log(`    收走: ${tk.join(' | ')}`);
}
console.log('\n======== 2. 旗标 set vs check ========');
const fs2 = tally(R.flagSet), fc = tally(R.flagChk);
const onlySet = Object.keys(fs2).filter(id => !fc[id]);
const onlyChk = Object.keys(fc).filter(id => !fs2[id]);
console.log('只设不查 (set 无 check):', onlySet.join(', ') || '(无)');
console.log('只查不设 (check 无 set):', onlyChk.join(', ') || '(无)');
console.log('\n-- set 明细 --\n' + fmt(fs2));
console.log('\n======== 3. 随从加入点与各章提及分布 ========');
for (const [id, tag] of R.partyJoin) console.log(`  partyJoin(${id}) @ ${tag}`);
console.log('各章提及次数:');
for (const [pid, arr] of Object.entries(R.partyName)) {
  const byCh = {};
  for (const s of arr) { const c = s.split(' @')[0]; byCh[c] = (byCh[c] || 0) + 1; }
  console.log(`  ${pid}: ` + Object.entries(byCh).map(([c, n]) => `${c}=${n}`).join(', '));
}
console.log('\n======== 4. 主线/支线流转 ========');
for (const [id, tag] of R.quest) console.log(`  quest(${id}) @ ${tag}`);
const sq = tally(R.sideQ), fq = tally(R.finishSide);
for (const id of new Set([...Object.keys(sq), ...Object.keys(fq)])) {
  console.log(`  支线 ${id}: 开启×${(sq[id] || []).length} 完成×${(fq[id] || []).length}`);
  if (sq[id]) console.log(`    开启: ${sq[id].join(' | ')}`);
  if (fq[id]) console.log(`    完成: ${fq[id].join(' | ')}`);
}
console.log('\n======== 5. 死亡相关旗标 ========');
for (const [id, tag] of R.deathFlag) console.log(`  ${id} @ ${tag}`);
