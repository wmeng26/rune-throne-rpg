/* ============================================================
 * 世界一致性校验（无浏览器）
 * 运行：node tests/validate_world.js
 * 校验 WORLD：出口指向存在的地点、方位键合法、roam/battle 引用的
 * 敌人存在、事件里 give/fx 的物品存在、TRAVEL_EVENTS 非空；
 * 校验 DUNGEONS：副本敌人/奖励物品/入口注入/委托引用完整。
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');

const code = fs.readFileSync(path.join(__dirname, '../js/world.js'), 'utf8')
  + ';globalThis.__W = { WORLD, ITEMS, ENEMIES, TRAVEL_EVENTS, DUNGEONS, DUNGEON_TASKS, SIDE_QUESTS, BOUNTIES, ENEMY_LORE, SKILLS };';
(0, eval)(code.replace(/'use strict';/g, ''));
const { WORLD, ITEMS, ENEMIES, TRAVEL_EVENTS, DUNGEONS, DUNGEON_TASKS, SIDE_QUESTS, BOUNTIES, ENEMY_LORE, SKILLS } = globalThis.__W;

const KNOWN_DIRS = ['n', 's', 'w', 'e', 'up', 'down', 'se', 'nw', 'sw', 'ne', 'enter'];
const errs = [];

/* 行旅见闻录：每个敌人都要有一条见闻注（注入后 ENEMIES[id].lore 必在；注表不得张冠李戴） */
for (const [id, en] of Object.entries(ENEMIES)) {
  if (typeof en.lore !== 'string' || !en.lore.trim()) errs.push(`敌人缺见闻注: ${id} (${en.name})`);
}
if (ENEMY_LORE) for (const id of Object.keys(ENEMY_LORE)) if (!ENEMIES[id]) errs.push(`见闻注无主: ${id}`);

/* 敌人动作表：type 白名单 / 唤援动作的内联援军配置齐全 */
const KNOWN_MOVE_TYPES = ['atk', 'heavy', 'poison', 'shield', 'stun', 'buff', 'drain', 'evade', 'sunder', 'summon', 'broken'];
for (const [id, en] of Object.entries(ENEMIES)) {
  const defs = en.units || [{ name: en.name, moves: en.moves }];
  for (const d of defs) for (const m of (d.moves || [])) {
    if (!KNOWN_MOVE_TYPES.includes(m.type)) errs.push(`敌人动作类型未知: ${id} (${d.name || en.name}) -> ${m.name}:${m.type}`);
    if (m.type === 'summon') {
      const s = m.summon;
      if (!s || !s.name || typeof s.hp !== 'number' || !Array.isArray(s.dmg) || !Array.isArray(s.moves) || !s.moves.length)
        errs.push(`唤援动作配置不全（summon 需 name/hp/dmg/moves）: ${id} -> ${m.name}`);
      if (typeof m.times !== 'number' || m.times < 1) errs.push(`唤援缺 times 限次: ${id} -> ${m.name}`);
    }
  }
}

/* 技能表：kind 白名单 / grow 熟练配置（二元数值数组，只配给伤害/治疗/护盾附带回复技）/ cost 非负 */
for (const [id, sk] of Object.entries(SKILLS)) {
  if (!['atk', 'magic', 'heal', 'guard', 'buff', 'debuff', 'counter'].includes(sk.kind)) errs.push(`技能 kind 未知: ${id} (${sk.name})`);
  if (typeof sk.cost !== 'number' || sk.cost < 0) errs.push(`技能 cost 异常: ${id}`);
  if (sk.grow && (!Array.isArray(sk.grow) || sk.grow.length !== 2 || typeof sk.grow[0] !== 'number' || typeof sk.grow[1] !== 'number')) errs.push(`技能 grow 熟练配置异常: ${id} (${sk.name})`);
  if (sk.grow && !['atk', 'magic', 'heal'].includes(sk.kind) && !sk.heal) errs.push(`技能 grow 只配给威力/回复技: ${id} (${sk.name})`);
}

for (const [id, loc] of Object.entries(WORLD)) {
  for (const [d, ex] of Object.entries(loc.exits || {})) {
    if (!WORLD[ex.to]) errs.push(`出口缺失: ${id} -${d}-> ${ex.to}`);
    if (!KNOWN_DIRS.includes(d)) errs.push(`未知方位: ${id} .${d}`);
  }
  if (loc.roam) for (const en of [].concat(loc.roam.en)) if (!ENEMIES[en]) errs.push(`roam 敌人缺失: ${id} -> ${en}`);
}

for (const [id, loc] of Object.entries(WORLD)) {
  const parts = [];
  if (loc.onEnter) parts.push(loc.onEnter.toString());
  for (const a of (loc.actions || [])) if (a.run) parts.push(a.run.toString());
  for (const n of Object.values(loc.npcs || {})) if (n.talk) parts.push(n.talk.toString());
  const src = parts.join('\n');
  for (const m of src.matchAll(/battle\('([a-z_]+)'/g)) if (!ENEMIES[m[1]]) errs.push(`战斗敌人缺失: ${id} -> ${m[1]}`);
  for (const m of src.matchAll(/item: ?(?:\[[^\]]*])?'([a-z_]+)'/g)) if (!ITEMS[m[1]]) errs.push(`物品缺失: ${id} -> ${m[1]}`);
  for (const m of src.matchAll(/give\('([a-z_]+)'/g)) if (!ITEMS[m[1]]) errs.push(`物品缺失(give): ${id} -> ${m[1]}`);
}

if (!Array.isArray(TRAVEL_EVENTS) || !TRAVEL_EVENTS.length) errs.push('TRAVEL_EVENTS 为空或缺失');
else for (const t of TRAVEL_EVENTS) if (typeof t.run !== 'function' || !t.intro) errs.push(`旅途事件字段不全: ${t.id || '?'}`);

/* 副本：敌人 / 奖励物品 / 入口注入 / 委托与兑换引用 */
if (!DUNGEONS || !Object.keys(DUNGEONS).length) errs.push('DUNGEONS 为空或缺失');
else for (const [id, dn] of Object.entries(DUNGEONS)) {
  const small = dn.size === 'small';   // 小副本（野窟）：无板摊、无掘客；大副本三件套齐全
  if (!['large', 'small'].includes(dn.size)) errs.push(`副本未标 size: ${id}`);
  for (const en of [].concat(dn.pool, dn.mimic, dn.boss)) if (!ENEMIES[en]) errs.push(`副本敌人缺失: ${id} -> ${en}`);
  if (!dn.boss) errs.push(`副本缺镇守者: ${id}`);
  if (!dn.gateText || (!small && (!dn.boardText || !dn.exchangeText))) errs.push(`副本入口动作文案不全: ${id}`);
  if (!WORLD[dn.at]) errs.push(`副本入口地点缺失: ${id} -> ${dn.at}`);
  else {
    const acts = WORLD[dn.at].actions || [];
    for (const txt of [dn.gateText, dn.boardText, dn.exchangeText].filter(Boolean))
      if (!acts.some(a => a.text === txt && typeof a.when === 'function' && typeof a.run === 'function'))
        errs.push(`副本入口动作未注入: ${id} -> ${txt}`);
  }
  if (!small && (!dn.exchange || !ITEMS[dn.exchange.item])) errs.push(`副本兑换物品缺失: ${id}`);
  if (!small && (!(WORLD[dn.at].npcs || {}).digger || typeof WORLD[dn.at].npcs.digger.talk !== 'function')) errs.push(`副本入口缺掘客 NPC: ${id}`);
  const qr = dn.questRoom;
  if (qr) {
    if (!(qr.floor < dn.floors)) errs.push(`副本据点层超出层数: ${id}`);
    if (!SIDE_QUESTS[qr.side]) errs.push(`副本据点支线缺失: ${id} -> ${qr.side}`);
    if (!ITEMS[qr.item]) errs.push(`副本据点信物缺失: ${id} -> ${qr.item}`);
    if (!qr.flag || !qr.itemFlag || typeof qr.gold !== 'number' || !qr.intro || !qr.firstText || !qr.foundText) errs.push(`副本据点字段不全: ${id}`);
  }
  for (const part of [].concat(dn.firstClear ? dn.firstClear.item : [])) {
    const pid = String(part).split(':')[0];
    if (!ITEMS[pid]) errs.push(`副本首通奖励物品缺失: ${id} -> ${pid}`);
  }
  if (Array.isArray(dn.events)) for (const e of dn.events) {
    const src = (e.opts || []).map(o => o.run ? o.run.toString() : '').join('\n');
    for (const m of src.matchAll(/item: ?'([a-z_]+)(?::(\d+))?'/g)) if (!ITEMS[m[1]]) errs.push(`副本事件物品缺失: ${id} -> ${m[1]}`);
    if (!e.intro || !Array.isArray(e.opts) || e.opts.length < 2) errs.push(`副本奇遇字段不全: ${id}`);
  } else errs.push(`副本缺奇遇池: ${id}`);
  /* 暗室：darkText 与 darkWinText 成对出现；暗室收获也须是既有物品引用 */
  if (Array.isArray(dn.darkText)) {
    if (typeof dn.darkWinText !== 'function') errs.push(`副本暗室缺收获文案: ${id}`);
    if (!dn.darkText.length) errs.push(`副本暗室文案为空: ${id}`);
  } else if (typeof dn.darkWinText === 'function') errs.push(`副本暗室收获文案缺引言: ${id}`);
  if (Array.isArray(dn.floorNames) && dn.floorNames.length !== dn.floors) errs.push(`副本层名数量与层数不符: ${id}`);
}
for (const t of (DUNGEON_TASKS || [])) {
  if (!DUNGEONS[t.dn]) errs.push(`副本委托指向缺失副本: ${t.id} -> ${t.dn}`);
  if (t.type === 'boss' && !ENEMIES[t.en]) errs.push(`副本委托敌人缺失: ${t.id} -> ${t.en}`);
  if (t.type === 'relic' && !ITEMS[t.item]) errs.push(`副本委托物品缺失: ${t.id} -> ${t.item}`);
  if (!['floor', 'clear', 'boss', 'relic'].includes(t.type)) errs.push(`副本委托类型未知: ${t.id} -> ${t.type}`);
}
for (const b of (BOUNTIES || [])) {
  if (b.type === 'kill' && !ENEMIES[b.en]) errs.push(`酒馆委托敌人缺失: ${b.id} -> ${b.en}`);
  if (b.type === 'fetch' && !ITEMS[b.item]) errs.push(`酒馆委托物品缺失: ${b.id} -> ${b.item}`);
}

/* 物品「翻阅」资源（藏宝图线索文本 / 迷雾古图地图）指向的文件必须存在 */
for (const [id, it] of Object.entries(ITEMS)) {
  if (it.view && !fs.existsSync(path.join(__dirname, '..', it.view))) errs.push(`物品翻阅图缺失: ${id} -> ${it.view}`);
  if (!it.read && !it.view && it.desc && it.desc.includes('行囊中可随时翻')) errs.push(`物品声称可翻阅但无内容: ${id}`);
}

if (errs.length) { console.error('✗ 世界一致性校验失败：\n' + errs.join('\n')); process.exit(1); }
const nLarge = Object.values(DUNGEONS).filter(d => d.size !== 'small').length;
const nSmall = Object.keys(DUNGEONS).length - nLarge;
const nEv = Object.values(DUNGEONS).reduce((n, d) => n + (d.events || []).length, 0);
const nDark = Object.values(DUNGEONS).filter(d => Array.isArray(d.darkText)).length;
console.log(`✓ 全图一致性校验通过：${Object.keys(WORLD).length} 处地点，${nLarge} 大 + ${nSmall} 小共 ${Object.keys(DUNGEONS).length} 座副本（${DUNGEON_TASKS.length} 式委托 · ${nEv} 条窟中奇遇 · ${nDark} 窟有暗室），${TRAVEL_EVENTS.length} 条旅途事件，出口/方位/敌人/物品/副本引用完整`);
