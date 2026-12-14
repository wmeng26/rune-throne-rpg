/* ============================================================
 * 艾尔多兰舆图生成器：从 world.js 提取世界数据 + 推导空间布局，
 * 注入 艾尔多兰舆图.html 的数据块（单文件艺术舆图，参考 xianzhou-atlas）
 * 运行：node tools/gen_atlas.js
 * 布局算法与 gen_world_map.js 同源（固定种子，方向保真抛光），
 * 保证舆图点位与游戏内行记图地理一致。
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');

/* ---------- 载入 world.js（与 gen_world_map.js 同样方式） ---------- */
const src = fs.readFileSync(path.join(__dirname, '../js/world.js'), 'utf8')
  .replace(/'use strict';/g, '') +
  '\n;globalThis.__W=WORLD;globalThis.__E=ENEMIES;globalThis.__T=TREASURES;globalThis.__D=DUNGEONS;globalThis.__SQ=SIDE_QUESTS;globalThis.__Q=QUESTS;globalThis.__I=ITEMS;';
(0, eval)(src);
const WORLD = globalThis.__W, ENEMIES = globalThis.__E, TREASURES = globalThis.__T,
      DUNGEONS = globalThis.__D, SIDE_QUESTS = globalThis.__SQ, QUESTS = globalThis.__Q, ITEMS = globalThis.__I;

/* ---------- 布局：与 gen_world_map.js 完全一致（固定种子） ---------- */
let _seed = 20261006;
Math.random = () => (_seed = (_seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

const all = Object.keys(WORLD);
const ROOT = 'grayridge_gate';
const DIRV = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0], ne: [1, -1], nw: [-1, -1], se: [1, 1], sw: [-1, 1], up: [0, -1], down: [0, 1] };
const DIR_ORDER = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'up', 'down'];
const edges = [];
for (const a of all) {
  for (const d of DIR_ORDER) {
    const ex = (WORLD[a].exits || {})[d];
    if (!ex || !WORLD[ex.to]) continue;
    const v = DIRV[d]; if (!v) continue;
    edges.push({ a, b: ex.to, v, strong: !(ex.label || '').startsWith('回'), dash: d === 'up' || d === 'down', vert: d === 'up' || d === 'down' });
  }
}
const ANCHORS = {
  grayridge_gate: [0, 0],
  road_town: [7, 1],
  whitestone_gate: [8, -4],
  tidesong_harbor: [9, 3],
  harvest_village: [16, 3],
  rust_field: [16, -1],
  abbey_gate: [13, -3],
  abyss_mouth: [13, -6],
};
const anchors = new Set(Object.keys(ANCHORS));
const pos = {};
pos[ROOT] = { x: 0, y: 0 };
const taken = new Set(['0,0']);
const key = (x, y) => x + ',' + y;
function nearestFree(cx0, cy0) {
  for (let r = 1; r <= 8; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      if (!taken.has(key(cx0 + dx, cy0 + dy))) return { x: cx0 + dx, y: cy0 + dy };
    }
  }
  throw new Error('螺旋避让失败');
}
{
  const und = {}; for (const id of all) und[id] = [];
  edges.forEach(e => {
    und[e.a].push({ to: e.b, v: e.v });
    und[e.b].push({ to: e.a, v: [-e.v[0], -e.v[1]] });
  });
  const queue = [ROOT]; const seen = new Set([ROOT]);
  while (queue.length) {
    const cur = queue.shift();
    for (const { to, v } of und[cur]) {
      if (seen.has(to)) continue;
      seen.add(to);
      let p;
      if (ANCHORS[to]) {
        const [ax, ay] = ANCHORS[to];
        p = taken.has(key(ax, ay)) ? nearestFree(ax, ay) : { x: ax, y: ay };
      } else {
        const ix = pos[cur].x + v[0], iy = pos[cur].y + v[1];
        p = taken.has(key(ix, iy)) ? nearestFree(ix, iy) : { x: ix, y: iy };
      }
      pos[to] = p; taken.add(key(p.x, p.y)); queue.push(to);
    }
  }
  if (seen.size !== all.length) throw new Error('BFS 未覆盖全部地点');
}
const adj = {}; for (const id of all) adj[id] = [];
edges.forEach((e, i) => { adj[e.a].push(i); adj[e.b].push(i); });
function edgePairCost(p, e) {
  const dx = p[e.b].x - p[e.a].x, dy = p[e.b].y - p[e.a].y;
  const len = Math.hypot(dx, dy) || 1e-9;
  const vlen = Math.hypot(e.v[0], e.v[1]) || 1e-9;
  const cos = (dx * e.v[0] + dy * e.v[1]) / (len * vlen);
  const align = 1 - cos;
  const stretch = Math.max(0, len - 2.4);
  const w = e.strong ? 1 : 0.12;
  return w * (2.2 * align + 0.35 * stretch * stretch);
}
function pairSepCost(p, i, j) {
  const dx = p[i].x - p[j].x, dy = p[i].y - p[j].y;
  const d2 = dx * dx + dy * dy;
  return d2 < 0.81 ? 3 * (0.81 - d2) : 0;
}
function localCost(p, id) {
  let c = 0;
  for (const ei of adj[id]) c += edgePairCost(p, edges[ei]);
  for (const o of all) if (o !== id) c += pairSepCost(p, id, o);
  return c;
}
{
  const occupied = id => all.some(o => o !== id && pos[o].x === pos[id].x && pos[o].y === pos[id].y);
  for (let round = 0; round < 80; round++) {
    let improved = false;
    for (const id of all.filter(i => !anchors.has(i)).sort(() => Math.random() - 0.5)) {
      const cur = { x: pos[id].x, y: pos[id].y };
      let bestM = { x: cur.x, y: cur.y, c: localCost(pos, id) };
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        if (!dx && !dy) continue;
        pos[id].x = cur.x + dx; pos[id].y = cur.y + dy;
        if (occupied(id)) continue;
        const c = localCost(pos, id);
        if (c < bestM.c - 1e-9) bestM = { x: cur.x, y: cur.y, c };
      }
      for (const o of all) {
        if (o === id || anchors.has(o)) continue;
        if (Math.abs(pos[o].x - cur.x) > 2 || Math.abs(pos[o].y - cur.y) > 2) continue;
        const ox = pos[o].x, oy = pos[o].y;
        const oBefore = localCost(pos, o);
        pos[id].x = ox; pos[id].y = oy; pos[o].x = cur.x; pos[o].y = cur.y;
        const c = localCost(pos, id) + localCost(pos, o) - oBefore;
        pos[o].x = ox; pos[o].y = oy; pos[id].x = cur.x; pos[id].y = cur.y;
        if (c < bestM.c - 1e-9) bestM = { x: ox, y: oy, c, swapWith: o, oOld: { x: cur.x, y: cur.y } };
      }
      if (bestM.swapWith) {
        const o = bestM.swapWith;
        pos[o].x = bestM.oOld.x; pos[o].y = bestM.oOld.y;
        pos[id].x = bestM.x; pos[id].y = bestM.y;
        improved = true;
      } else if (bestM.x !== cur.x || bestM.y !== cur.y) {
        pos[id].x = bestM.x; pos[id].y = bestM.y;
        improved = true;
      } else { pos[id].x = cur.x; pos[id].y = cur.y; }
    }
    if (!improved) break;
  }
}

/* ---------- 章节定义（配色与游戏内行记图同源） ---------- */
const CHAPTERS = [
  { id: 'pro',  ch: '序章 · 风雨之夜',   label: '序章 · 风雨之夜', short: '灰岭镇',   color: '#9a9cae', fill: '#23242e',
    terrain: '丘陵雨镇', tex: 'rain', mapLabel: '灰岭镇',
    intro: '王国西陲的小镇，南下古道的起点。风雨之夜，黑鸦旅店的灯火是风暴里最后一枚暖种，也是一切旅程的起点。井水如墨、乌鸦成群——镇南的古井底下，藏着一扇没人敢开的门。' },
  { id: 'p1',   ch: '第一部 · 晨曦之印', label: '第一部 · 晨曦之印', short: '雾林圣殿', color: '#c98227', fill: '#3a2f1e',
    terrain: '雾林泽国', tex: 'mist', mapLabel: '迷雾森林',
    intro: '迷雾森林在灰岭西南，雾从林梢漫起，狼群游荡在林道与隐秘小径。雾泽湖的沉船、蜂场的疑云、古祠的碑文各藏一段旧事；林东的石阶之上，符文圣殿以三重试炼守护第一印。晨曦祭坛重燃那夜，金顶的光连灰岭都看得见。' },
  { id: 'p2',   ch: '第二部 · 星辰之印', label: '第二部 · 星辰之印', short: '霜脊白石', color: '#7f92d8', fill: '#1e2440',
    terrain: '雪山王畿', tex: 'snow', mapLabel: '霜脊山 · 白石城',
    intro: '霜脊山脉斜贯王国腹地，银矿封冻、隘口匪患，山口的风神祠连着灰岭的旧路。官道北行尽头是白石城——王都所在，莉安娜女王守着王宫与一座空城般的秘密；星塔高踞城北，星辰之印供在塔顶。月晦之夜，影蚀领主亲自来取。' },
  { id: 'p3',   ch: '第三部 · 海洋之印', label: '第三部 · 海洋之印', short: '潮歌湾',  color: '#4fa3c7', fill: '#14283a',
    terrain: '海湾滩涂', tex: 'tide', mapLabel: '潮歌湾',
    intro: '西南海岸，潮水日夜唱着歌。渔港、盐灶、船坞沿着湾岸排开，潮歌灯塔的荧藻守着海路。大退潮之夜，潮路石阶通向海底神殿——第三印沉眠在潮汐祭坛，影蚀潮祭司溟汐守着它，也守着一段三十年的旧账。' },
  { id: 'p4',   ch: '第四部 · 丰收之印', label: '第四部 · 丰收之印', short: '金穗平原', color: '#b9b34a', fill: '#2e3216',
    terrain: '沃野麦田', tex: 'wheat', mapLabel: '金穗平原',
    intro: '东境粮仓，麦浪接天。蝗灾与腐穗在田里蔓延，背后是影蚀对第四印的图谋。穗安村、老磨坊与守穗人树林守着丰年祭的农谚；丰年祭坛上，五谷要按「稻麦黍豆麻」排对了，路才开。' },
  { id: 'p5',   ch: '第五部 · 战争之印', label: '第五部 · 战争之印', short: '战痕荒原', color: '#c26b4a', fill: '#33201d',
    terrain: '锈色荒原', tex: 'ash', mapLabel: '战痕古战场',
    intro: '北境古战场，千年前与影裔决战之地。铁锈荒原、亡者碑林、折戟丘与白骨哨塔之间，亡者未散。第五印沉眠在战旗高台的主旗杆心里；影蚀的工兵在这里挖的不是印，是通往影渊的地底暗渠。' },
  { id: 'p6',   ch: '第六部 · 暮钟之印', label: '第六部 · 暮钟之印', short: '暮色修道院', color: '#9b7fd0', fill: '#241a36',
    terrain: '暮山松林', tex: 'pine', mapLabel: '暮色修道院',
    intro: '战场西面的暮色山岭，晚钟按时辰响。修道院守着第六印——为长夜计时的钟魂悬在钟楼顶层。缄默回廊、缮写室与药草园各有安静的心事；老修士安瑟姆的「遗嘱课」，会改变王座前的那场对话。' },
  { id: 'fin',  ch: '终部 · 深渊之印',   label: '终部 · 深渊之印', short: '影渊要塞', color: '#6d4f96', fill: '#160d1e',
    terrain: '血月绝地', tex: 'shadow', mapLabel: '影渊',
    intro: '王国极北，血月常悬。影渊要塞以黑曜石筑成，独石桥横跨裂谷，折旗坡埋着千年的断旗。最后一印不在途中，在底下——莫格拉斯在王座上等了一千年：「王座本该属于最强者。」' },
];
/* 七印之路主线（旅程 waypoints，与 README 干线一致） */
const MAIN_ROUTE = [
  'grayridge_gate', 'south_road', 'forest_cross', 'dusk_camp', 'pilgrim_path', 'temple_foot',
  'temple_hall', 'temple_altar', 'grayridge_gate', 'shrine_pass', 'spur_fork', 'road_town',
  'north_road', 'whitestone_gate', 'star_tower', 'coast_road', 'tidesong_harbor', 'lighthouse',
  'sea_temple_hall', 'tide_altar', 'coast_road', 'golden_road', 'harvest_village', 'old_mill',
  'harvest_altar', 'war_road', 'rust_field', 'banner_hill', 'war_road', 'dusk_path',
  'abbey_gate', 'bell_top', 'abyss_mouth', 'stone_bridge', 'fortress_court', 'throne_hall',
];
const CH_BY_NAME = {}; CHAPTERS.forEach(c => CH_BY_NAME[c.ch] = c);

/* ---------- 关键地点标注（枢纽 / BOSS / 副本 / 藏宝 / 商店，按 ID 精确映射） ---------- */
const BOSS_SITES = {
  star_tower:    { boss: '影蚀领主',           seal: '星辰之印' },
  tide_altar:    { boss: '影蚀潮祭司 · 溟汐',   seal: '海洋之印' },
  harvest_altar: { boss: '腐穗巨灵 · 饕穰',     seal: '丰收之印' },
  banner_hill:   { boss: '影蚀战将 · 断矛',     seal: '战争之印' },
  bell_top:      { boss: '影蚀圣咏者 · 夜祷',   seal: '暮钟之印' },
  throne_hall:   { boss: '暗影君主 · 莫格拉斯', seal: '深渊之印' },
};
const DAWN_ALTAR = 'temple_altar';
const SHOP_SITES = new Set([
  'forest_road', 'road_town', 'city_market', 'tidesong_harbor',
  'harvest_village', 'war_road', 'abyss_mouth', 'grayridge_street',
]);
const FORGE_SITE = 'grayridge_forge';
const HUBS = new Set(Object.keys(ANCHORS));
/* 总览级重要地点（其余在区域详情里全量展示） */
const MAJOR_IDS = new Set([
  /* 序章 · 灰岭镇 */
  'grayridge_gate', 'grayridge_street', 'grayridge_forge', 'grayridge_well', 'inn_hall',
  /* 第一部 · 雾林圣殿 */
  'south_road', 'stone_ford', 'old_quarry', 'charcoal_kiln', 'forest_cross', 'forest_road',
  'mist_lake', 'lake_islet', 'crow_ridge', 'dusk_camp', 'hermit_hut', 'logger_camp', 'old_shrine',
  'pilgrim_path', 'temple_foot', 'temple_gate', 'temple_hall', 'temple_cloister', 'bell_stump',
  'temple_crypt', 'lamp_court', 'temple_altar',
  /* 第二部 · 霜脊白石 */
  'spur_fork', 'frost_pass', 'frost_mine', 'miner_camp', 'snow_hot_spring', 'shrine_pass',
  'road_town', 'north_road', 'burnt_post', 'ridge_watchtower', 'whitestone_gate', 'whitestone_street',
  'city_market', 'king_square', 'city_well', 'west_alley', 'lower_quarter', 'orphanage',
  'palace_hall', 'palace_library', 'city_barracks', 'granary_gate', 'star_tower_base', 'star_tower',
  /* 第三部 · 潮歌湾 */
  'coast_road', 'tide_cliff', 'salt_sheds', 'old_dockyard', 'tidesong_harbor', 'net_loft',
  'sea_mother_shrine', 'fog_boardwalk', 'lighthouse', 'reef_shoal', 'shipwreck_cove', 'whale_beach',
  'reef_perch', 'sea_cave', 'sunken_hamlet', 'sea_temple_hall', 'tide_stairs', 'tide_altar',
  /* 第四部 · 金穗平原 */
  'golden_road', 'thresh_floor', 'irrigation_sluice', 'harvest_village', 'granary_row', 'dove_tower',
  'fair_ground', 'locust_fields', 'warden_grove', 'old_mill', 'old_watchpost', 'harvest_altar',
  /* 第五部 · 战痕荒原 */
  'war_road', 'vet_stall', 'deserter_hollow', 'rust_field', 'memorial_grove', 'broken_ridge',
  'beacon_ruin', 'disarm_pit', 'bone_tower', 'shadow_camp', 'rusty_vault', 'banner_hill',
  /* 第六部 · 暮色修道院 */
  'dusk_path', 'watchman_path', 'hermit_cell', 'bell_foundry', 'gate_shrine', 'abbey_gate',
  'churchyard', 'relic_vault', 'cloister_walk', 'vespers_hall', 'herb_garden', 'bell_lower', 'bell_top',
  /* 终部 · 影渊 */
  'abyss_mouth', 'raven_depot', 'dawn_look', 'last_farm', 'stone_bridge', 'broken_banner_slope',
  'cliff_channel', 'fortress_court', 'dungeon_cage', 'dark_vestibule', 'throne_hall',
]);

const enName = id => (ENEMIES[id] && ENEMIES[id].name) || id;
const dungeonAt = {}; Object.values(DUNGEONS).forEach(d => { dungeonAt[d.at] = d; });
const treasureAt = {}; Object.values(TREASURES).forEach(t => { treasureAt[t.digAt] = t; });

/* ---------- 地点数据 ---------- */
const locations = all.map(id => {
  const l = WORLD[id];
  const c = CH_BY_NAME[l.ch] || CHAPTERS[0];
  const npcs = Object.values(l.npcs || {}).map(n => ({ name: n.name, role: n.role || '' }));
  const exits = DIR_ORDER.filter(d => l.exits && l.exits[d] && WORLD[l.exits[d].to]).map(d => ({
    d, to: l.exits[d].to, label: l.exits[d].label || '', lock: l.exits[d].lock || '',
  }));
  const tags = {};
  if (HUBS.has(id)) tags.hub = true;
  if (SHOP_SITES.has(id)) tags.shop = true;
  if (id === FORGE_SITE) tags.forge = true;
  if (BOSS_SITES[id]) { tags.boss = BOSS_SITES[id].boss; tags.seal = BOSS_SITES[id].seal; }
  if (id === DAWN_ALTAR) { tags.seal = '晨曦之印'; tags.altar = true; }
  if (dungeonAt[id]) tags.dungeon = dungeonAt[id].name;
  if (treasureAt[id]) tags.treasure = ITEMS[treasureAt[id].map] ? ITEMS[treasureAt[id].map].name : '藏宝图';
  if (l.rest) tags.rest = l.rest.cost ? `${l.rest.cost}金币` : '免费';
  if (l.checkpoint) tags.save = true;
  if (l.wild) tags.wild = true;
  const lore = Array.isArray(l.desc) ? l.desc.join('\n') : (l.desc || '');
  return {
    id, name: l.name, ch: c.id, sub: l.sub || '',
    brief: l.brief || '', lore,
    npcs, exits, tags,
    roam: l.roam ? enName(l.roam.en) : '',
    major: MAJOR_IDS.has(id) || !!tags.hub || !!tags.boss || !!tags.dungeon || !!tags.treasure || !!tags.seal,
    x: pos[id].x, y: pos[id].y,
  };
});

/* ---------- 副本 / 藏宝 / 任务 ---------- */
const dungeons = Object.values(DUNGEONS).map(d => ({
  id: d.id, name: d.name, at: d.at, size: d.size, floors: d.floors,
  boss: enName(d.boss), floorNames: d.floorNames || [],
}));
const treasures = Object.entries(TREASURES).map(([k, t]) => ({
  id: k, name: ITEMS[t.map] ? ITEMS[t.map].name : k, at: t.digAt,
  guard: t.guard ? enName(t.guard) : '', gold: t.loot ? t.loot.gold : 0,
  items: (t.loot && t.loot.item || []).map(i => ITEMS[i] ? ITEMS[i].name : i),
}));
/* 支线接取地（与 README 支线表一致，按 world.js 实际 ID） */
const QUEST_ACCEPT = {
  herb: 'hermit_hut', fare: 'lake_islet', lamps: 'lamp_court', bees: 'bee_clearing',
  bounty: 'road_town', lost: 'whitestone_street', lamb: 'goat_slope', porridge: 'orphanage',
  creek: 'stone_ford', seventh: 'king_square', oldfriends: 'shrine_pass', letters: 'miner_camp',
  glowweeds: 'lighthouse', shipwall: 'sea_mother_shrine', grandrod: 'reef_perch', seeds: 'harvest_village',
  reeds: 'fair_ground', seedmother: 'old_watchpost', letter: 'deserter_hollow', calmherb: 'herb_garden',
  candle: 'cloister_walk', medic: 'medic_tent', warname: 'memorial_grove', belltongue: 'vespers_hall',
  duglamp: 'grayridge_well', vetag: 'frost_mine', warroll: 'rust_field', namepage: 'fortress_court',
  kilnfire: 'charcoal_kiln', stories: 'dry_gully', whistle: 'pawnshop_row',
  horse: 'stable_row', shuttle: 'net_loft', pigeon: 'dove_tower', farmson: 'last_farm',
};
const sideQuests = Object.entries(SIDE_QUESTS).map(([k, q]) => ({
  id: k, title: q.title, hint: q.hint, accept: QUEST_ACCEPT[k] || '',
}));
const mainQuests = Object.entries(QUESTS).map(([k, q]) => ({ id: k, title: q.title, hint: q.hint }));

/* ---------- 七印 ---------- */
const seals = [
  { name: '晨曦之印', icon: '☀️', at: DAWN_ALTAR, desc: '七印之一，燃烧着破晓的光辉。符文圣殿三重试炼之后，晨曦祭坛重燃。' },
  { name: '星辰之印', icon: '⭐', at: 'star_tower', desc: '七印之二，王室秘藏，供在白石城星塔顶上。月晦之夜，影蚀领主亲自来取。' },
  { name: '海洋之印', icon: '🌊', at: 'tide_altar', desc: '七印之三，潮汐的冠冕，沉眠在海底神殿。大退潮之夜，海路自现。' },
  { name: '丰收之印', icon: '🌻', at: 'harvest_altar', desc: '七印之四，大地的谷穗冠冕。蝗灾与腐穗的背后，是影蚀对它的图谋。' },
  { name: '战争之印', icon: '🚩', at: 'banner_hill', desc: '七印之五，先王军阵的旗魂，沉眠在战痕古战场的主旗杆心里。' },
  { name: '暮钟之印', icon: '🔔', at: 'bell_top', desc: '七印之六，为长夜计时的钟魂，悬在暮色修道院钟楼顶层。' },
  { name: '深渊之印', icon: '🕳️', at: 'throne_hall', desc: '最后一印不在途中，在底下。影渊要塞的王座大厅，莫格拉斯等了一千年。' },
];

/* ---------- 汇总 ---------- */
const xs = all.map(id => pos[id].x), ys = all.map(id => pos[id].y);
const bounds = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
const chBounds = {};
CHAPTERS.forEach(c => {
  const ls = locations.filter(l => l.ch === c.id);
  chBounds[c.id] = {
    minX: Math.min(...ls.map(l => l.x)), maxX: Math.max(...ls.map(l => l.x)),
    minY: Math.min(...ls.map(l => l.y)), maxY: Math.max(...ls.map(l => l.y)),
    count: ls.length,
  };
});
/* 校验：路线 / 支线接取地 / 七印 / BOSS 地点 ID 均有效 */
const idSet = new Set(all);
const badRoute = MAIN_ROUTE.filter(id => !idSet.has(id));
const badAccept = Object.entries(QUEST_ACCEPT).filter(([k, v]) => !idSet.has(v));
const badSeal = seals.filter(s => !idSet.has(s.at));
if (badRoute.length || badAccept.length || badSeal.length) {
  console.error('无效 ID：路线', badRoute, '接取', badAccept, '七印', badSeal.map(s => s.name));
  process.exit(1);
}
const data = {
  meta: {
    title: '艾尔多兰王国舆图', game: '符文王座 · 暗影觉醒',
    counts: { locations: locations.length, dungeons: dungeons.length, treasures: treasures.length, sideQuests: sideQuests.length },
    bounds, chBounds,
  },
  chapters: CHAPTERS, locations, dungeons, treasures, sideQuests, mainQuests, seals,
  mainRoute: MAIN_ROUTE,
};

fs.writeFileSync(path.join(__dirname, 'atlas_data.json'), JSON.stringify(data));
console.log('数据提取完成：' + locations.length + ' 地点 / ' + dungeons.length + ' 副本 / ' + treasures.length + ' 藏宝 / ' + sideQuests.length + ' 支线');
console.log('网格边界：', JSON.stringify(bounds));
console.log('章节包围盒：');
for (const c of CHAPTERS) console.log('  ' + c.label + ' ' + JSON.stringify(chBounds[c.id]));

/* ---------- 注入 HTML（若已存在） ---------- */
const htmlPath = path.join(__dirname, '../艾尔多兰舆图.html');
if (fs.existsSync(htmlPath)) {
  let html = fs.readFileSync(htmlPath, 'utf8');
  const re = /(\/\*__ATLAS_DATA__\*\/)[\s\S]*?(\/\*__END_ATLAS_DATA__\*\/)/;
  if (!re.test(html)) { console.error('HTML 中未找到数据块标记，跳过注入'); process.exit(1); }
  html = html.replace(re, '$1' + JSON.stringify(data) + '$2');
  fs.writeFileSync(htmlPath, html);
  console.log('已注入：' + htmlPath + '（' + (fs.statSync(htmlPath).size / 1024).toFixed(0) + ' KB）');
} else {
  console.log('艾尔多兰舆图.html 尚未创建，数据已写入 tools/atlas_data.json');
}
