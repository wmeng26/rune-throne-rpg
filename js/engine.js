/* ============================================================
 * 符文王座 · 暗影觉醒 — 文字RPG引擎
 * 依赖：world.js（WORLD 地点表 / ITEMS / SKILLS / ENEMIES / QUESTS / ENDINGS / PARTY）
 *
 * 交互模型：
 *   - 冒险以滚动日志呈现（打字机），所有移动/战斗/对话都写入日志
 *   - 玩家通过底部指令栏自由移动（方位按钮）与做事（交谈/调查/休息）
 *   - 顶栏随时打开 背包 / 技能 / 角色 / 地图 面板（地图按探索进度逐格点亮）
 *   - 战斗为指令式回合制：意图宣告 → 玩家行动 → 同伴协同（态势AI）→ 敌方行动
 * 事件原语：say / choose / battle / move / fx / give / take / setFlag / ev /
 *           checkpoint / quest / gainExp / partyJoin / ending / sleepMs
 * ============================================================ */
'use strict';

const SAVE_KEY = 'rune_throne_rpg_v1';
const ENDINGS_KEY = 'rune_throne_endings_v2';
const DEX_KEY = 'rune_throne_dex_v1';       // 行旅见闻录（跨周目收集，同结局图鉴）
const CLEAR_KEY = 'rune_throne_cleared_v1'; // 通关印记：解锁「承启新周目」
const $ = s => document.querySelector(s);

let S = null;          // 玩家状态（可序列化）
let C = null;          // 当前战斗临时状态（不进存档）
let mode = 'title';    // title | explore | combat
let busy = false;      // 事件/战斗进行中，锁住指令栏
let lastCh = '';
let lastSub = '';
let typing = false;
let typeSkip = false;

const FAST = /[?&]fast=1/.test(location.search);   // ?fast=1：确定性/调试模式——跳过打字等待与随机旅途、游荡遭遇
const DIRS = { n: '↑ 北', s: '↓ 南', w: '← 西', e: '→ 东', up: '↥ 上', down: '↧ 下', se: '↘ 东南', nw: '↖ 西北', sw: '↙ 西南', ne: '↗ 东北', enter: '▸ 进入' };

const rnd = n => Math.floor(Math.random() * n);
const sleepMs = ms => new Promise(r => { if (FAST || document.hidden) r(); else setTimeout(r, ms); });

/* 可饮用的回复品：id → 回复量（战斗/行囊通用） */
const HEALS = { potion: 10, potion_big: 25, honey: 6, roast_fish: 8, smoked_meat: 9, hot_soup: 7, clam_skewer: 8, fish_soup: 9, roast_wheat: 5, malt_candy: 6, roast_mushroom: 6, charcoal_bread: 7 };

/* ================= 同伴战斗单位 =================
 * 同伴是独立单位：生命/斗气随主角等级成长（上限由等级推导，存档只存当前值）。
 * 生命归零为「昏厥」，可用药剂救醒；战斗胜利/撤离后自动缓复两成，休息点全队恢复。 */
const ALLY_DEF = {
  aria:   { short: '艾莉娅', baseHp: 12, hpLv: 2, baseSp: 10 },
  thorne: { short: '索恩',   baseHp: 20, hpLv: 3, baseSp: 8 },
  kaya:   { short: '卡雅',   baseHp: 15, hpLv: 2, baseSp: 9 },
};
const PARTY_IDS = ['aria', 'thorne', 'kaya'];   // 入队顺序（界面/战斗遍历用）
const STANCE = { balanced: '均衡', aggressive: '强攻', guard: '守护' };
const STANCE_ORDER = ['balanced', 'aggressive', 'guard'];

function allyMaxHp(id) {
  const d = ALLY_DEF[id], b = (S.boons && S.boons.partyHp) || 0;
  return d.baseHp + d.hpLv * (S.level - 1) + b;
}
function allySpMax(id) {
  const d = ALLY_DEF[id], b = (S.boons && S.boons.partySp) || 0;
  return d.baseSp + Math.floor((S.level - 1) / 2) + b;
}
function ensureTeam() {
  if (!S.team) S.team = {};
  for (const id of Object.keys(ALLY_DEF)) {
    if (S.flags[id]) {
      if (!S.team[id]) S.team[id] = { hp: allyMaxHp(id), sp: allySpMax(id) };
      S.team[id].hp = Math.max(0, Math.min(S.team[id].hp, allyMaxHp(id)));
      S.team[id].sp = Math.max(0, Math.min(S.team[id].sp, allySpMax(id)));
    } else delete S.team[id];
  }
}
/* 当前在队的同伴 id（文案与界面按此分叉：孤身时不出现同伴字样） */
function partyMembers() { ensureTeam(); return PARTY_IDS.filter(id => S.flags[id] && S.team[id]); }

/* ================= 存档 ================= */
function defaultState() {
  return {
    name: '无名旅者',
    level: 1, exp: 0,
    hp: 20, maxHp: 20,
    sp: 10, spMax: 10,
    gold: 20, rep: 0, corruption: 0,
    items: {}, flags: {}, events: {}, sideQuests: {},
    equip: { weapon: null, armor: null, accessory: null },
    team: {},                                  // 同伴战斗单位：{ aria:{hp,sp}, thorne:{hp,sp} }
    boons: { vit: 0, spi: 0, atk: 0, partyHp: 0, partySp: 0, crit: 0, def: 0 },  // 升级自选强化累计
    skillUse: {},                              // 技能熟练度：各技能使用次数（初式→贰式→叁式）
    forge: {},                                 // 锻造：各武器/防具锤炼等级（+1~+3，佟叔的锤子）
    stance: 'balanced',                        // 同伴态势：balanced | aggressive | guard
    loc: null, prevLoc: null,
    checkpoint: null, snap: null,
    visits: {}, quest: 'q_inn',
    wrongWisdom: 0, roamCd: 0, travelCd: 0,
    time: { ticks: 4 },                        // 时间：8刻=1天，2刻=1时段；开局第1天·黄昏
    kills: {},                                 // 击杀计数（讨伐委托用）
    bounty: null,                              // 当前接下的委托 { id, base, day }
    doneBounties: [],                          // 已完成的委托（不再刷新）
    dTask: null,                               // 副本委托：当前接下的掘客告示 { id, dn, base }
    doneDTasks: [],                            // 已完成的副本委托（不再刷新）
    dgnRuns: {},                               // 各秘窟下探次数（副本布局种子用）
    lastRun: null,                             // 最近一次下探结算 { dn, deepest, cleared, boss, day }
    echo: false,                               // 侵蚀回响（高难度周目）：敌人更凶、赏格更厚，开局自带 1 点侵蚀
  };
}
function hasSave() { return !!localStorage.getItem(SAVE_KEY); }
function saveGame() { if (S && S.loc) localStorage.setItem(SAVE_KEY, JSON.stringify(S)); }
function loadGame() { try { return JSON.parse(localStorage.getItem(SAVE_KEY)); } catch (e) { return null; } }
function getEndings() { try { return JSON.parse(localStorage.getItem(ENDINGS_KEY)) || []; } catch (e) { return []; } }
function addEnding(id) {
  const list = getEndings();
  if (!list.includes(id)) { list.push(id); localStorage.setItem(ENDINGS_KEY, JSON.stringify(list)); return true; }
  return false;
}

/* ================= 行旅见闻录（怪物图鉴，跨周目收集） =================
 * 首遇记一条「见闻」，击杀另计；存 localStorage，与结局收集一样不随存档消失。 */
function getDex() { try { return JSON.parse(localStorage.getItem(DEX_KEY)) || {}; } catch (e) { return {}; } }
function bumpDex(id, field) {
  if (!ENEMIES[id]) return;
  const dex = getDex();
  const e = dex[id] = dex[id] || { seen: 0, killed: 0 };
  e[field]++;
  if (!e.where) e.where = (S && WORLD[S.loc] && WORLD[S.loc].name) || '';
  localStorage.setItem(DEX_KEY, JSON.stringify(dex));
}

/* ================= 时间系统 =================
 * 8 刻 = 1 天；2 刻 = 1 个时段（清晨/白昼/黄昏/夜晚）。
 * 移动 +1 刻；休息睡到次日清晨；部分剧情会拨动时间。
 * 夜晚野外会换一批更凶的游荡者（见各地点 roam.byTime）。 */
const SLOT_NAMES = ['清晨', '白昼', '黄昏', '夜晚'];
const SLOT_KEYS = ['dawn', 'day', 'dusk', 'night'];
function timeTicks() { return S.time && typeof S.time.ticks === 'number' ? S.time.ticks : 4; }
function timeSlot() { return Math.floor((timeTicks() % 8) / 2); }
function timeDay() { return Math.floor(timeTicks() / 8) + 1; }
function timeKey() { return SLOT_KEYS[timeSlot()]; }
function timeText() { return `第${timeDay()}天 · ${SLOT_NAMES[timeSlot()]}`; }
function isNight() { return timeSlot() === 3; }
function advanceTime(n = 1) {
  if (!S) return;
  if (!S.time) S.time = { ticks: 4 };
  const prev = timeSlot();
  S.time.ticks += n;
  const now = timeSlot();
  if (now !== prev) {
    if (now === 3) logLine('☾ 夜幕四合。野外的雾，开始不认人了。', 'sys');
    else if (now === 0) logLine(`☀ 天光渐亮——${timeText()}。`, 'sys');
    else if (now === 2) logLine('黄昏把雾染成了旧金色。', 'sys');
    updateHUD(); updateSidebar();
  }
}
function sleepToDawn() {
  if (!S) return;
  if (!S.time) S.time = { ticks: 4 };
  S.time.ticks = Math.ceil((timeTicks() + 1) / 8) * 8;   // 睡到次日清晨
  logLine(`☀ 一夜好睡——${timeText()}。`, 'sys');
  updateHUD(); updateSidebar();
}
function setSlot(key) {
  if (!S) return;
  if (!S.time) S.time = { ticks: 4 };
  const slot = Math.max(0, SLOT_KEYS.indexOf(key));
  S.time.ticks = Math.floor(timeTicks() / 8) * 8 + slot * 2 + 1;
  updateHUD(); updateSidebar();
}

/* ================= 坐骑 =================
 * 行囊里的坐骑即乘骑（ITEMS[id].mount）。mount.every：每 N 程省 1 刻；
 * mount.chance：骑乘赶路时旅途遭遇的触发概率（好马走夜路更稳）。 */
function mountPerk() {
  if (!S || !S.items) return null;
  for (const id of ['horse', 'mule']) {
    if ((S.items[id] || 0) > 0) { const m = ITEMS[id] && ITEMS[id].mount; if (m) return m; }
  }
  return null;
}

/* ================= 黑暗探索 =================
 * 地窖、矿洞、暗窟一类的「暗处」藏着明面看不见的线索。
 * 光源优先级：老矿工的风灯（装备即亮）→ 照明术「星火引灯」（斗气 -2）→ 火把（消耗一支）。 */
function lightAvailable() {
  if (S.equip && S.equip.accessory === 'miner_lamp') return { src: 'lamp' };
  if (S.flags.lightSpell && S.sp >= 2) return { src: 'spell' };
  if ((S.items.torch || 0) > 0) return { src: 'torch' };
  return null;
}
async function payLight() {
  const av = lightAvailable();
  if (!av) {
    await say([
      '你摸着黑伸手——黑暗浓得像化不开的墨，什么都看不清。',
      '（需要光亮：火把可向货郎购买；向艾莉娅讨教「星火引灯」后，一缕斗气便能照亮；老矿工的风灯戴上即亮。）',
    ]);
    return false;
  }
  if (av.src === 'lamp') logLine('🏮 老矿工的风灯在暗处稳稳地亮着，挡风的灯罩纹丝不动。', 'sys');
  else if (av.src === 'spell') { S.sp -= 2; logLine('✦ 你屈指一弹，一团暖黄的「星火引灯」悬上半空，照亮了一步之内的黑。（斗气 -2）', 'sys'); }
  else { take('torch'); logLine('🔥 你点燃一支火把。松脂爆出细小的火星，光圈撑开了一步之内的黑。（火把 -1）', 'sys'); }
  updateHUD();
  return true;
}

/* ================= 效果 / 条件 ================= */
function fmtText(t) { return String(t).replace(/\{name\}/g, S.name); }

function fx(o) {
  if (!o) return;
  if (o.hp) {
    S.hp = Math.max(1, Math.min(S.maxHp, S.hp + o.hp));
    showToast(`生命 ${o.hp > 0 ? '+' : ''}${o.hp}`, o.hp < 0);
  }
  if (o.maxHp) { S.maxHp += o.maxHp; S.hp = Math.min(S.maxHp, S.hp + o.maxHp); showToast(`生命上限 +${o.maxHp}`); }
  if (o.spMax) { S.spMax += o.spMax; S.sp = Math.min(S.spMax, S.sp + o.spMax); showToast(`斗气上限 +${o.spMax}`); }
  if (o.sp) { S.sp = Math.max(0, Math.min(S.spMax, S.sp + o.sp)); }
  if (o.gold) { S.gold = Math.max(0, S.gold + o.gold); showToast(`金币 ${o.gold > 0 ? '+' : ''}${o.gold}`, o.gold < 0); }
  if (o.rep) { S.rep += o.rep; showToast(`声望 ${o.rep > 0 ? '+' : ''}${o.rep}`, o.rep < 0); }
  if (o.corruption) { S.corruption = Math.max(0, S.corruption + o.corruption); showToast(`黑暗侵蚀 +${o.corruption}`, true); }
  if (o.item) for (const part of [].concat(o.item)) { const [id, n] = part.split(':'); give(id, parseInt(n || '1', 10)); }
  if (o.take) for (const part of [].concat(o.take)) { const [id, n] = part.split(':'); take(id, parseInt(n || '1', 10)); }
  if (o.flag) for (const f of [].concat(o.flag)) S.flags[f] = true;
  updateHUD(); updateSidebar();
}
function give(id, n = 1) {
  S.items[id] = (S.items[id] || 0) + n;
  const it = ITEMS[id];
  showToast(`获得：${it ? it.name : id}${n > 1 ? ' ×' + n : ''}`);
  logLine(`【行囊】获得了 ${it ? it.icon + ' ' + it.name : id}${n > 1 ? ' ×' + n : ''}。`, 'sys');
  updateHUD();
}
function take(id, n = 1) {
  S.items[id] = Math.max(0, (S.items[id] || 0) - n);
  if (!S.items[id]) delete S.items[id];
  const it = ITEMS[id];
  showToast(`失去：${it ? it.name : id}`, true);
  updateHUD();
}
function setFlag() { for (const f of arguments) S.flags[f] = true; }
function ev(id) { if (S.events[id]) return false; S.events[id] = true; return true; }
function quest(id) { S.quest = id; updateSidebar(); }
/* 支线任务：与主线并存，不互相覆盖；done 后保留在侧栏显示 ✓ */
function sideQuest(id) {
  if (S.sideQuests[id]) return;
  S.sideQuests[id] = 'active';
  const q = SIDE_QUESTS[id];
  if (q) { showToast(`📜 支线接取：${q.title}`); logLine(`【支线】${q.title} —— ${q.hint}`, 'sys'); }
  updateSidebar();
}
function finishSide(id) {
  if (S.sideQuests[id] !== 'active') return;
  S.sideQuests[id] = 'done';
  const q = SIDE_QUESTS[id];
  if (q) { showToast(`✓ 支线完成：${q.title}`); logLine(`【支线】「${q.title}」完成。`, 'sys'); }
  updateSidebar();
}
function partyJoin(id) {
  S.flags[id] = true;
  const p = PARTY[id];
  if (p) showToast(`${p.name} 加入了队伍！`);
  updateSidebar();
}

/* ================= 装备 ================= */
const SLOT_NAME = { weapon: '武器', armor: '防具', accessory: '饰品' };

function equipAttrText(it) {
  const p = [];
  if (it.atk) p.push(`攻击 +${it.atk}`);
  if (it.def) p.push(`受伤 -${it.def}`);
  if (it.maxHp) p.push(`生命上限 +${it.maxHp}`);
  if (it.spMax) p.push(`斗气上限 +${it.spMax}`);
  if (it.crit) p.push(`会心 +${Math.round(it.crit * 100)}%`);
  return p.length ? `（${p.join('，')}）` : '';
}

function equipTotals() {
  const t = { atk: 0, def: 0, maxHp: 0, spMax: 0, crit: 0 };
  if (!S.equip) return t;
  for (const slot of ['weapon', 'armor', 'accessory']) {
    const it = S.equip[slot] && ITEMS[S.equip[slot]];
    if (it) { t.atk += it.atk || 0; t.def += it.def || 0; t.maxHp += it.maxHp || 0; t.spMax += it.spMax || 0; t.crit += it.crit || 0; }
    if ((slot === 'weapon' || slot === 'armor') && S.equip[slot]) t[slot === 'weapon' ? 'atk' : 'def'] += forgeLevel(S.equip[slot]);
  }
  return t;
}

/* ================= 锻造（佟叔的锤子） =================
 * 武器与防具可锤炼三级：每级武器攻击 +1 / 防具受伤 -1。
 * 费用随底子（基础攻击/减伤）与锤数上涨；顶到三锤，「铁就疲了」。 */
function forgeLevel(id) { return (S.forge && S.forge[id]) || 0; }
const FORGE_STAGES = ['壹', '贰', '叁'];
function forgeCost(id) {
  const it = ITEMS[id];
  if (!it) return Infinity;
  const base = 10 + ((it.atk || 0) + (it.def || 0)) * 6;
  const mult = [0, 1, 1.8, 2.8][forgeLevel(id) + 1];
  return Math.round(base * (mult || 1));
}
function equipDisplayName(id) {
  const it = ITEMS[id];
  if (!it) return '';
  const lv = forgeLevel(id);
  return lv ? `${it.name}·${FORGE_STAGES[lv - 1]}` : it.name;
}
function forgeableIds() {
  const ids = new Set(Object.keys(S.items).filter(id => {
    const it = ITEMS[id];
    return it && it.kind === 'equip' && (it.slot === 'weapon' || it.slot === 'armor');
  }));
  if (S.equip) { if (S.equip.weapon) ids.add(S.equip.weapon); if (S.equip.armor) ids.add(S.equip.armor); }
  return [...ids];
}
function forgeItem(id) {
  const it = ITEMS[id];
  if (!it || it.kind !== 'equip') return;
  const lv = forgeLevel(id);
  if (lv >= 3) { showToast('已经锤到三锤了——再锤，铁就疲了', true); return; }
  const cost = forgeCost(id);
  if (S.gold < cost) { showToast(`金币不够——佟叔的锤子不赊账（还差 ${cost - S.gold} 枚）`, true); return; }
  S.gold -= cost;
  S.forge = S.forge || {};
  S.forge[id] = lv + 1;
  const bonusText = it.slot === 'weapon' ? `攻击 +${(it.atk || 0) + 1}` : `受伤 -${(it.def || 0) + 1}`;
  logLine(`【锻造】佟叔抡锤三下，火星四溅——${it.name} 淬成 ${equipDisplayName(id)}（${bonusText}）。`, 'sys');
  showToast(`${equipDisplayName(id)} 锤炼完成（${bonusText}）`);
  updateHUD(); updateSidebar();
  openForge();
}
function openForge() {
  const ids = forgeableIds();
  let rows = '';
  if (!ids.length) rows = '<div class="inv-empty">砧台上空空——武器和防具才能上锤，饰品佟叔不碰。</div>';
  for (const id of ids) {
    const it = ITEMS[id], lv = forgeLevel(id);
    const maxed = lv >= 3;
    const cost = maxed ? 0 : forgeCost(id);
    const attr = it.slot === 'weapon'
      ? `攻击 +${it.atk || 0}${lv ? ' → ' + ((it.atk || 0) + lv + (maxed ? 0 : 1)) : ''}`
      : `受伤 -${it.def || 0}${lv ? ' → ' + ((it.def || 0) + lv + (maxed ? 0 : 1)) : ''}`;
    rows += `<div class="forge-row"><span class="ic">${it.icon}</span><div class="fx-info"><div class="nm">${equipDisplayName(id)}${maxed ? ' <span class="tag">已锤三锤</span>' : ''}<small>${attr}${it.slot === 'weapon' ? '（武器）' : '（防具）'}</small></div></div>${maxed
      ? '<span class="fx-done">锤满</span>'
      : `<button class="use" data-forge="${id}" ${S.gold < cost ? 'disabled' : ''}>锤炼（💰${cost}）</button>`}</div>`;
  }
  openModal(`<h2 class="lore-title">⚒ 佟叔的锻造台</h2>
    <p class="panel-note">「武器锤一回锋利一分，甲锤一回吃得下更多的打。一件顶多锤三回——再多，铁就疲了。锤子不赊账。」</p>
    <div class="forge-list">${rows}</div>`,
    [{ text: '收起家伙', primary: true }]);
  $('#modal-content').querySelectorAll('[data-forge]').forEach(btn => {
    btn.addEventListener('click', () => { forgeItem(btn.dataset.forge); });
  });
}

function equipItem(id) {
  const it = ITEMS[id];
  if (!it || it.kind !== 'equip' || !S.equip) return;
  const slot = it.slot;
  const prev = S.equip[slot];
  // 新装备入位（从行囊扣除）
  S.items[id] = Math.max(0, (S.items[id] || 0) - 1);
  if (!S.items[id]) delete S.items[id];
  S.equip[slot] = id;
  if (it.maxHp) S.maxHp += it.maxHp;
  if (it.spMax) { S.spMax += it.spMax; S.sp = Math.min(S.spMax, S.sp + it.spMax); }
  // 旧装备回行囊
  if (prev && prev !== id) {
    const p = ITEMS[prev];
    S.items[prev] = (S.items[prev] || 0) + 1;
    if (p && p.maxHp) { S.maxHp = Math.max(1, S.maxHp - p.maxHp); S.hp = Math.min(S.hp, S.maxHp); }
    if (p && p.spMax) { S.spMax = Math.max(1, S.spMax - p.spMax); S.sp = Math.min(S.sp, S.spMax); }
  }
  showToast(`已装备：${it.name}`);
  logLine(`【装备】${it.icon} ${it.name} 装到了${SLOT_NAME[slot]}位${equipAttrText(it)}。`, 'sys');
  updateHUD(); updateSidebar();
}

function unequipItem(slot) {
  if (!S.equip || !S.equip[slot]) return;
  const id = S.equip[slot];
  const it = ITEMS[id];
  S.equip[slot] = null;
  S.items[id] = (S.items[id] || 0) + 1;
  if (it && it.maxHp) { S.maxHp = Math.max(1, S.maxHp - it.maxHp); S.hp = Math.min(S.hp, S.maxHp); }
  if (it && it.spMax) { S.spMax = Math.max(1, S.spMax - it.spMax); S.sp = Math.min(S.sp, S.spMax); }
  showToast(`已卸下：${it ? it.name : id}`);
  updateHUD(); updateSidebar();
}

function checkpoint() {
  S.checkpoint = S.loc;
  const snap = Object.assign({}, S);
  delete snap.snap;
  S.snap = JSON.stringify(snap);
  showToast('✚ 已记录命运节点');
}
function expNeed() { return 20 + (S.level - 1) * 15; }

/* 升级自选强化：每升 1 级四选一 */
const BOONS = [
  { id: 'vit',   icon: '🫀', text: '生命强化 · 生命上限 +6（并回复）' },
  { id: 'spi',   icon: '✦',  text: '斗气淬炼 · 斗气上限 +2' },
  { id: 'atk',   icon: '🗡', text: '剑锋磨砺 · 攻击 +1' },
  { id: 'crit',  icon: '👁', text: '鹰眼 · 会心一击率 +5%' },
  { id: 'tough', icon: '🦴', text: '硬骨 · 受伤 -1' },
  { id: 'party', icon: '🤝', text: '同袍协力 · 同伴生命上限 +3、斗气上限 +1' },
];
function applyBoon(id) {
  if (!S.boons) S.boons = { vit: 0, spi: 0, atk: 0, partyHp: 0, partySp: 0, crit: 0, def: 0 };
  ensureTeam();
  if (id === 'vit') {
    S.boons.vit++;
    S.maxHp += 6; S.hp = Math.min(S.maxHp, S.hp + 6);
    logLine('【强化·生命】你的体魄愈发坚韧。（生命上限 +6）', 'good');
  } else if (id === 'spi') {
    S.boons.spi++;
    S.spMax += 2; S.sp = Math.min(S.spMax, S.sp + 2);
    logLine('【强化·斗气】斗气在经脉中奔涌不息。（斗气上限 +2）', 'good');
  } else if (id === 'atk') {
    S.boons.atk++;
    logLine('【强化·剑锋】你的出手更加狠辣。（攻击 +1）', 'good');
  } else if (id === 'crit') {
    S.boons.crit = (S.boons.crit || 0) + 0.05;
    logLine('【强化·鹰眼】你开始看清敌人出手前的破绽。（会心 +5%）', 'good');
  } else if (id === 'tough') {
    S.boons.def = (S.boons.def || 0) + 1;
    logLine('【强化·硬骨】旧伤磨出了老茧，寻常刀剑啃不动了。（受伤 -1）', 'good');
  } else {
    S.boons.partyHp += 3; S.boons.partySp += 1;
    for (const k of Object.keys(S.team)) S.team[k].hp = Math.min(allyMaxHp(k), S.team[k].hp + 3);
    logLine('【强化·同袍】同伴与你配合愈发默契。（同伴生命上限 +3、斗气上限 +1）', 'good');
  }
}
async function gainExp(n) {
  if (!n) return;
  S.exp += n;
  showToast(`经验 +${n}`);
  while (S.exp >= expNeed()) {
    S.exp -= expNeed();
    S.level++;
    S.maxHp += 5; S.hp = Math.min(S.maxHp, S.hp + 5);
    S.spMax += 1; S.sp = Math.min(S.spMax, S.sp + 1);
    ensureTeam();
    for (const id of Object.keys(S.team)) S.team[id].hp = Math.min(allyMaxHp(id), S.team[id].hp + 3);
    logLine(`✦ 等级提升！Lv.${S.level}（生命上限 +5，斗气上限 +1${partyMembers().length ? '，同伴同步成长' : ''}）`, 'sys');
    showToast(`等级提升！Lv.${S.level}`);
    const pool = BOONS.filter(b => b.id !== 'party' || partyMembers().length > 0);
    const i = await choose(pool.map(b => ({ text: `${b.icon} ${b.text}`, run: async () => {} })));
    applyBoon(pool[i] ? pool[i].id : 'vit');
  }
  updateHUD(); updateSidebar();
}

/* ================= 日志与打字机 ================= */
function scrollLog() {
  const el = $('#log');
  el.scrollTop = el.scrollHeight;
  // 指令栏增删（战斗开始/选项渲染）会在同一帧内改变日志面板高度：布局定型后再校正一次
  setTimeout(() => { el.scrollTop = el.scrollHeight; }, 0);
}

function logLine(text, cls) {
  const box = $('#log');
  const d = document.createElement('div');
  d.className = 'ln' + (cls ? ' ' + cls : '');
  d.textContent = text;
  box.appendChild(d);
  scrollLog();
}

// 打字机输出若干段（返回 Promise，点击日志或空格可跳过）
function say(paras, opts = {}) {
  const list = (Array.isArray(paras) ? paras : [paras]).filter(Boolean).map(fmtText);
  return new Promise(resolve => {
    let pi = 0;
    typing = true; typeSkip = false;
    const nextPara = () => {
      if (pi >= list.length) { typing = false; $('#log').onclick = null; scrollLog(); resolve(); return; }
      const text = list[pi++];
      const p = document.createElement('p');
      p.className = 'para' + (opts.cls ? ' ' + opts.cls : '');
      $('#log').appendChild(p);
      // 后台标签页的定时器会被浏览器强节流，此时直接整段输出，避免叙事卡住
      if (document.hidden || FAST) {
        p.textContent = text;
        scrollLog();
        nextPara();
        return;
      }
      const caret = document.createElement('span'); caret.className = 'caret';
      const SPEED = 83;
      const start = performance.now();
      let shown = 0;
      const timer = setInterval(() => {
        if (typeSkip) {
          p.textContent = text; scrollLog(); clearInterval(timer);
          setTimeout(() => { caret.remove(); nextPara(); }, FAST ? 10 : 60);
          return;
        }
        shown = Math.max(shown, Math.floor((performance.now() - start) / 1000 * SPEED) + 2);
        if (shown >= text.length) {
          p.textContent = text; p.appendChild(caret); scrollLog(); clearInterval(timer);
          setTimeout(() => { caret.remove(); nextPara(); }, FAST ? 10 : 240);
        } else { p.textContent = text.slice(0, shown); p.appendChild(caret); scrollLog(); }
      }, 24);
      $('#log').onclick = () => { typeSkip = true; };
    };
    nextPara();
  });
}

// 在指令栏渲染一组选项，等待玩家点选（返回原始下标）
function choose(opts) {
  return new Promise(resolve => {
    const box = $('#cmd-actions');
    box.innerHTML = '';
    opts.forEach((o, i) => {
      if (o.when && !o.when()) return;
      const btn = document.createElement('button');
      btn.className = 'choice';
      const ok = !o.req || o.req(S);
      if (!ok) {
        btn.disabled = true;
        btn.innerHTML = fmtText(o.text) + `<span class="lock">🔒 ${o.lock || '条件不足'}</span>`;
      } else {
        btn.textContent = fmtText(o.text);
        btn.addEventListener('click', () => { box.innerHTML = ''; resolve(i); });
      }
      box.appendChild(btn);
    });
    scrollLog();
    if (!box.children.length) resolve(-1);
  });
}

/* ================= HUD / 侧栏 ================= */
function updateHUD() {
  if (!S) return;
  $('#hud-name').textContent = `${S.name} · Lv.${S.level}${S.echo ? ' 🌑' : ''}`;
  $('#hud-hp-bar').style.width = Math.max(0, (S.hp / S.maxHp) * 100) + '%';
  $('#hud-hp-text').textContent = `❤ ${S.hp}/${S.maxHp}`;
  $('#hud-sp').textContent = `✦ ${S.sp}/${S.spMax}`;
  $('#hud-gold').textContent = `💰 ${S.gold}`;
  $('#hud-rep').textContent = `★ ${S.rep}`;
  $('#hud-corr').textContent = S.corruption > 0 ? `✴ ${S.corruption}` : '';
  $('#hud-corr').style.display = S.corruption > 0 ? '' : 'none';
}

function exitsOf(loc) { return Object.entries(loc.exits || {}); }

function exitsSentence(loc) {
  const parts = exitsOf(loc).map(([d, ex]) => `${(DIRS[d] || d).split(' ')[1] || d}面·${ex.label}`);
  return '去路：' + parts.join('，') + '。';
}

function updateSidebar() {
  if (!S) return;
  const loc = WORLD[S.loc];
  if (loc) {
    $('#loc-name').textContent = loc.name;
    $('#loc-ch').textContent = loc.ch || '';
    $('#loc-exits').innerHTML = exitsOf(loc).map(([d, ex]) => {
      const ok = !ex.req || ex.req(S);
      return `<div class="loc-exit${ok ? '' : ' locked'}">${DIRS[d] || '▸'} ${ex.label}${ok ? '' : ' 🔒'}</div>`;
    }).join('');
  }
  const q = QUESTS[S.quest];
  $('#quest-box').innerHTML = q ? `<b>${q.title}</b><small>${q.hint}</small>` : '';
  const sides = Object.entries(S.sideQuests || {}).filter(([, v]) => v === 'active')
    .map(([id]) => SIDE_QUESTS[id]).filter(Boolean);
  if (sides.length) {
    $('#quest-box').innerHTML += `<div class="side-quests">${sides.map(sq =>
      `<div class="side-quest"><b>◇ ${sq.title}</b><small>${sq.hint}</small></div>`).join('')}</div>`;
  }
  // 委托板进度（酒馆告示接下的随机任务）
  if (S.bounty && typeof BOUNTIES !== 'undefined') {
    const b = BOUNTIES.find(x => x.id === S.bounty.id);
    if (b) {
      const prog = Math.max(0, b.type === 'kill' ? (S.kills[b.en] || 0) - (S.bounty.base || 0) : Math.min((S.items[b.item] || 0), b.n));
      $('#quest-box').innerHTML += `<div class="side-quest"><b>◇ 委托·${b.title}</b><small>${b.type === 'kill' ? '猎杀 ' + b.n + ' 拨' : '备齐 ' + b.n + ' 份'}（进度 ${prog}/${b.n}）· 回酒馆领赏</small></div>`;
    }
  }
  // 副本委托进度（秘窟入口的掘客告示）
  if (S.dTask && typeof DUNGEON_TASKS !== 'undefined') {
    const t = DUNGEON_TASKS.find(x => x.id === S.dTask.id);
    if (t) {
      const kind = t.type === 'boss' ? '讨伐镇守' : t.type === 'relic' ? '备齐残片'
        : t.type === 'floor' ? '单次下探至第 ' + t.n + ' 层' : '单次清剿 ' + t.n + ' 间窟室';
      const wild = DUNGEONS[t.dn] && DUNGEONS[t.dn].size === 'small';   // 野窟差事：回任意正窟的板交割
      $('#quest-box').innerHTML += `<div class="side-quest"><b>◇ 副本·${t.title}</b><small>${kind}（进度 ${dungeonTaskProg(t)}/${t.n}）· ${wild ? '回任意正窟交割' : '回入口交割'}</small></div>`;
    }
  }
  // 队伍
  ensureTeam();
  let party = `<img src="assets/chars/hero.svg" title="${S.name} ❤${S.hp}/${S.maxHp}" alt="">`;
  for (const id of PARTY_IDS) if (S.flags[id] && S.team[id]) {
    const t = S.team[id];
    party += `<img src="${PARTY[id].img}" title="${PARTY[id].name} ❤${t.hp}/${allyMaxHp(id)} ✦${t.sp}/${allySpMax(id)}" alt="">`;
  }
  const joined = PARTY_IDS.filter(id => S.flags[id]).length;
  for (let i = 0; i < 3 - joined; i++) party += '<div class="party-slot"></div>';
  $('#party-row').innerHTML = party;
  // 属性
  let statHtml = `
    <div class="stat-row"><span>时辰</span><b>${timeText()}</b></div>
    <div class="stat-row"><span>等级</span><b>Lv.${S.level}（${S.exp}/${expNeed()}）</b></div>
    <div class="stat-row"><span>生命</span><b>${S.hp} / ${S.maxHp}</b></div>
    <div class="stat-row"><span>斗气</span><b>${S.sp} / ${S.spMax}</b></div>
    <div class="stat-row"><span>金币</span><b>${S.gold}</b></div>
    <div class="stat-row"><span>声望</span><b>${S.rep}</b></div>`;
  const ride = mountPerk();
  if (ride) statHtml += `<div class="stat-row"><span>坐骑</span><b>${ride.name}（每${ride.every}程省1刻）</b></div>`;
  for (const id of PARTY_IDS) {
    if (S.flags[id] && S.team[id]) {
      const t = S.team[id];
      statHtml += `<div class="stat-row"><span>${ALLY_DEF[id].short}</span><b>❤ ${t.hp}/${allyMaxHp(id)} · ✦ ${t.sp}/${allySpMax(id)}</b></div>`;
    }
  }
  if (S.corruption > 0) statHtml += `<div class="stat-row"><span class="corr">侵蚀</span><b class="corr">${S.corruption}</b></div>`;
  $('#stat-rows').innerHTML = statHtml;
}

/* ================= 移动 ================= */
async function move(id, opts = {}) {
  const from = WORLD[S.loc];
  const mk = mountPerk();
  if (mk) {   // 骑乘赶路：每 mk.every 程省 1 刻
    S.rideN = (S.rideN || 0) + 1;
    if (S.rideN % mk.every === 0) logLine(mk.text || '坐骑脚程轻快——这一程没耗时辰。', 'sys');
    else advanceTime(1);
  } else advanceTime(1);   // 赶路消耗时间：每段路程 +1 刻
  let flavor = null;
  if (from) for (const [, ex] of exitsOf(from)) if (ex.to === id) { flavor = ex.flavor; break; }
  S.prevLoc = S.loc;
  S.loc = id;
  S.visits[id] = (S.visits[id] || 0) + 1;
  S.roamCd = Math.max(0, S.roamCd - 1);
  S.travelCd = Math.max(0, (S.travelCd || 0) - 1);
  await enterLoc(id, { first: S.visits[id] === 1, flavor, ...opts });
  if (S.loc === id && !opts.respawn) await travelEvent(id);
}

/* ---------- 旅途随机事件：荒野（wild）之间赶路时小概率遭遇，带冷却 ---------- */
async function travelEvent(dest) {
  const loc = WORLD[dest];
  if (!loc || !loc.wild || FAST) return;
  if ((S.travelCd || 0) > 0 || mode !== 'explore' || C) return;
  const mk = mountPerk();
  if (Math.random() > (mk && mk.chance !== undefined ? mk.chance : 0.22)) return;
  const pool = (typeof TRAVEL_EVENTS !== 'undefined' ? TRAVEL_EVENTS : []).filter(t => !t.when || t.when(S));
  if (!pool.length) return;
  S.travelCd = 2;
  logLine('～ 旅途中 ～', 'divider');
  const t = pool[rnd(pool.length)];
  await say([t.intro]);
  await t.run();
}

async function enterLoc(id, opts = {}) {
  const loc = WORLD[id];
  if (!loc) { console.error('[世界缺失地点]', id); return; }
  S.loc = id;
  const first = opts.first !== undefined ? opts.first : (S.visits[id] || 0) <= 1;

  // 章节与小节分隔
  if (loc.ch && loc.ch !== lastCh) {
    lastCh = loc.ch;
    lastSub = '';
    logLine('—— ' + loc.ch + ' ——', 'divider');
  }
  if (loc.sub && loc.sub !== lastSub) {
    lastSub = loc.sub;
    logLine('◈ ' + loc.sub, 'subdivider');
  }
  $('#chapter-label').textContent = (loc.ch || '') + (loc.sub ? ' · ' + loc.sub : '');
  $('#loc-bg-img').src = loc.bg || '';
  const panel = $('#log-panel');
  panel.className = 'mood-' + (loc.mood || 'dark');

  if (opts.flavor) await say([opts.flavor]);
  if (first && loc.desc) await say(loc.desc);
  else if (loc.brief) await say([loc.brief]);
  if (first) await say([exitsSentence(loc)]);

  if (loc.checkpoint && first) checkpoint();

  updateHUD(); updateSidebar(); renderExplore();

  // 剧情事件
  const wasLoc = id;
  if (loc.onEnter) await loc.onEnter();
  if (S.loc !== wasLoc) return; // 事件中已转场

  // 游荡遭遇（按时段取表：夜晚常换一批更凶的东西）
  if (loc.roam && !opts.respawn && S.roamCd === 0 && !FAST) {
    const rv = (loc.roam.byTime && loc.roam.byTime[timeKey()]) ? Object.assign({}, loc.roam, loc.roam.byTime[timeKey()]) : loc.roam;
    if (Math.random() < rv.chance) {
      S.roamCd = 2;
      const enId = Array.isArray(rv.en) ? rv.en[rnd(rv.en.length)] : rv.en;
      await say([rv.intro]);
      const r = await battle(enId, { fleeTo: rv.fleeTo });
      if (r === 'win' && rv.loot && !S.flags[rv.loot.flag]) {
        setFlag(rv.loot.flag);
        fx({ gold: rv.loot.gold, item: rv.loot.item });
        await say([rv.loot.text]);
      }
    }
  }
  if (S.loc === wasLoc) { updateHUD(); updateSidebar(); renderExplore(); }
}

function renderExplore() {
  if (mode === 'combat' || !S) return;
  const loc = WORLD[S.loc];
  if (!loc) return;
  const exBox = $('#cmd-exits');
  exBox.innerHTML = '';
  for (const [d, ex] of exitsOf(loc)) {
    const btn = document.createElement('button');
    btn.className = 'cmd exit';
    const ok = !ex.req || ex.req(S);
    if (!ok) {
      btn.disabled = true;
      btn.innerHTML = `${DIRS[d] || '▸'} ${ex.label}<span class="lock">🔒 ${ex.lock || '去路未明'}</span>`;
    } else {
      btn.innerHTML = `${DIRS[d] || '▸'} ${ex.label}`;
      btn.addEventListener('click', () => act(() => move(ex.to)));
    }
    exBox.appendChild(btn);
  }
  const acBox = $('#cmd-actions');
  acBox.innerHTML = '';
  const add = (text, fn, cls) => {
    const btn = document.createElement('button');
    btn.className = 'cmd' + (cls ? ' ' + cls : '');
    btn.textContent = text;
    btn.addEventListener('click', () => act(fn));
    acBox.appendChild(btn);
  };
  add('👁 环顾四周', async () => {
    await say([loc.brief || '一切如常。']);
    await say([exitsSentence(loc)]);
  });
  for (const [nid, npc] of Object.entries(loc.npcs || {})) {
    if (npc.hidden && npc.hidden()) continue;
    add(`💬 与${npc.name}交谈`, npc.talk);
  }
  for (const a of loc.actions || []) {
    if (a.when && !a.when()) continue;
    add('✦ ' + a.text, a.run);
  }
  if (loc.rest) {
    add(`🏕 ${loc.rest.label}${loc.rest.cost ? '（' + loc.rest.cost + '金币）' : ''}`, async () => {
      if (S.hp >= S.maxHp && S.sp >= S.spMax) { showToast('你已状态全满'); return; }
      if (loc.rest.cost && S.gold < loc.rest.cost) { showToast('金币不足', true); return; }
      if (loc.rest.cost) fx({ gold: -loc.rest.cost });
      S.hp = S.maxHp; S.sp = S.spMax;
      ensureTeam();
      for (const id of Object.keys(S.team)) { S.team[id].hp = allyMaxHp(id); S.team[id].sp = allySpMax(id); }
      await say([partyMembers().length
        ? '你阖眼休息。炉火与远处的风声此起彼伏——醒来时，伤痛已被驱散，同伴们的气色也好了许多。（全队生命与斗气全满）'
        : '你阖眼休息。炉火与远处的风声此起彼伏——醒来时，伤痛已被驱散，明天又要赶路了。（生命与斗气全满）']);
      sleepToDawn();
      updateHUD(); updateSidebar();
    });
  }
  if (busy) document.querySelectorAll('#cmd button').forEach(b => b.disabled = true);
  scrollLog();
}

/* 事件/动作统一入口：锁住指令栏，结束后刷新界面并存档 */
async function act(fn) {
  if (busy || mode === 'combat') return;
  busy = true;
  document.querySelectorAll('#cmd button').forEach(b => b.disabled = true);
  try { await fn(); }
  finally {
    busy = false;
    saveGame();
    if (mode === 'explore') renderExplore();
    updateHUD(); updateSidebar();
  }
}

/* ================= 面板 ================= */
function openModal(html, buttons, boxCls) {
  $('#modal-box').classList.remove('dex-box');
  if (boxCls) $('#modal-box').classList.add(boxCls);
  $('#modal-content').innerHTML = html;
  const box = $('#modal-btns');
  box.innerHTML = '';
  (buttons || [{ text: '合上', primary: true }]).forEach(b => {
    const btn = document.createElement('button');
    btn.className = 'btn' + (b.primary ? ' btn-primary' : '');
    btn.style.margin = '0 8px';
    btn.textContent = b.text;
    btn.addEventListener('click', () => { closeModal(); b.fn && b.fn(); });
    box.appendChild(btn);
  });
  $('#modal-root').classList.remove('hidden');
}
function closeModal() { $('#modal-root').classList.add('hidden'); $('#modal-box').classList.remove('dex-box'); }

function openBag() {
  if (C) { showToast('战斗中请使用指令栏的药水', true); return; }
  const ids = Object.keys(S.items).filter(id => S.items[id] > 0);
  let rows = '';
  if (!ids.length) rows = '<div class="inv-empty">行囊空空，如夜之风。</div>';
  for (const id of ids) {
    const it = ITEMS[id]; if (!it) continue;
    let useBtn = '';
    if (it.kind === 'use') useBtn = `<button class="use" data-use="${id}">使用</button>`;
    else if (it.kind === 'equip') useBtn = `<button class="use" data-equip="${id}">装备</button>`;
    else if (it.read || it.view) useBtn = `<button class="use" data-read="${id}">翻阅</button>`;
    rows += `<div class="inv-item"><span class="ic">${it.icon}</span><span class="nm">${it.kind === 'equip' ? equipDisplayName(id) : it.name}${S.items[id] > 1 ? ' ×' + S.items[id] : ''}${it.kind === 'equip' ? '<small>' + equipAttrText(it) + '</small>' : ''}<small>${it.desc}</small></span>${useBtn}</div>`;
  }
  openModal(`<h2 class="lore-title">🎒 行囊</h2><div class="inv-list">${rows}</div>`, [{ text: '合上行囊', primary: true }]);
  $('#modal-content').querySelectorAll('[data-equip]').forEach(btn => {
    btn.addEventListener('click', () => { equipItem(btn.dataset.equip); openBag(); });
  });
  $('#modal-content').querySelectorAll('[data-use]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.use;
      if (HEALS[id] && (S.items[id] || 0) > 0) {
        if (doPotion(id) === false) return;
        updateSidebar(); openBag();
      }
    });
  });
  $('#modal-content').querySelectorAll('[data-read]').forEach(btn => {
    btn.addEventListener('click', () => {
      const it = ITEMS[btn.dataset.read];
      if (!it || (!it.read && !it.view)) return;
      openModal(`<h2 class="lore-title">${it.icon} ${it.name}</h2>`
        + (it.view ? `<div class="map-view"><img src="${it.view}" alt=""></div>` : '')
        + (it.read || []).map(l => `<p>${fmtText(l)}</p>`).join(''),
        [{ text: '收起', primary: true }]);
    });
  });
}

function openSkills() {
  const group = (title, ids, auto) => {
    let html = `<h3>${title}</h3>`;
    let any = false;
    for (const id of ids) {
      const sk = SKILLS[id];
      if (!sk) continue;
      if (sk.reqFlag && !S.flags[sk.reqFlag]) continue;
      any = true;
      const locked = sk.lv && S.level < sk.lv;
      const tag = locked ? `<span class="tag">Lv.${sk.lv} 解锁</span>`
        : `<span class="tag">${auto ? '同伴自动施展 · ' : ''}${skillProgressTag(id)}</span>`;
      html += `<div class="inv-item"><span class="ic">${sk.icon}</span><span class="nm">${sk.name}${sk.by ? ' · ' + sk.by : ''}<small>${sk.desc}${sk.cost ? '（斗气 ' + skillCost(id) + '）' : '（无消耗）'}</small></span>${tag}</div>
      `;
    }
    return any ? html : '';
  };
  openModal(`<h2 class="lore-title">⚔ 技能栏</h2>
    ${group('主角 · ' + S.name, ['strike', 'heavy', 'whirlslash', 'dawnslash', 'taunt', 'counter', 'runeb', 'tideb', 'harvestwave', 'warhorn', 'knell'])}
    ${group('艾莉娅·星语', ['starfire', 'starshield', 'starheal'], true)}
    ${group('索恩·铁须', ['whirl', 'ironwall', 'warcry'], true)}
    ${group('卡雅', ['harpoon', 'whalelash', 'tidecircle'], true)}
    <p class="panel-note">战斗中，主角技能会出现在指令栏；同伴是独立战斗单位，按「态势」（均衡 / 强攻 / 守护）自动施展各自的技能，可在战斗指令栏一键切换。主角的「防御」可以硬接敌人预告的重击。斗气每回合恢复：主角 +2，同伴 +1。</p>
    <p class="panel-note">⚔ <b>架势·破势</b>——每个敌人都有架势条（血条下的金条）：实打实的伤害会撼动架势（会心 ×2），打满当场「破势」——踉跄失措跳过一次行动，且 2 回合内受伤加重。集火速破，还是分散清场，自己权衡。</p>
    <p class="panel-note">✦ <b>熟练度</b>——每个技能越用越强：10 次进「贰式」（伤害/回复技威力成长，辅助技斗气消耗 -1），25 次「叁式」（再进一步）。主角与同伴通用，进阶当场会在日志里宣告。</p>`,
    [{ text: '合上', primary: true }]);
}

function openChar() {
  ensureTeam();
  const marks = [];
  if (S.flags.darkTouched) marks.push('<span class="corr">✴ 黑暗侵蚀缠身</span>');
  if (S.flags.rune) marks.push('☀ 符文之约');
  if (S.flags.alliance || S.flags.exposed) marks.push('📜 女王的信任');
  if (S.flags.inCity) marks.push('🏰 已入白石城');
  const eq = equipTotals();
  const b = S.boons || { atk: 0 };
  const atkLo = 3 + eq.atk + (b.atk || 0) + S.corruption;
  const atkHi = 6 + eq.atk + (b.atk || 0) + S.corruption;
  const rideRow = mountPerk();
  const lights = [];
  if (S.equip && S.equip.accessory === 'miner_lamp') lights.push('🏮 风灯');
  if (S.flags.lightSpell) lights.push('✦ 星火引灯');
  if ((S.items.torch || 0) > 0) lights.push(`🔥 火把 ×${S.items.torch}`);
  const slotRow = sl => {
    const id = S.equip && S.equip[sl];
    const it = id && ITEMS[id];
    if (!it) return `<div class="stat-row"><span>${SLOT_NAME[sl]}</span><b>（空）</b></div>`;
    const fg = forgeLevel(id);
    return `<div class="stat-row"><span>${SLOT_NAME[sl]}</span><b>${it.icon} ${equipDisplayName(id)} ${equipAttrText(it)}${fg ? ` <span class="tag">⚒ 已锤${FORGE_STAGES[fg - 1]}</span>` : ''} <button class="use" data-unequip="${sl}">卸下</button></b></div>`;
  };
  const allyRows = PARTY_IDS.filter(id => S.flags[id] && S.team[id]).map(id => {
    const t = S.team[id];
    return `<div class="stat-row"><span>${ALLY_DEF[id].short}（${PARTY[id].role}）</span><b>❤ ${t.hp}/${allyMaxHp(id)}　✦ ${t.sp}/${allySpMax(id)}</b></div>`;
  }).join('');
  openModal(`<h2 class="lore-title">👤 ${S.name}</h2>
    <div class="char-grid">
      <div class="stat-row"><span>等级</span><b>Lv.${S.level}</b></div>
      <div class="stat-row"><span>经验</span><b>${S.exp} / ${expNeed()}</b></div>
      <div class="stat-row"><span>生命</span><b>${S.hp} / ${S.maxHp}</b></div>
      <div class="stat-row"><span>斗气</span><b>${S.sp} / ${S.spMax}</b></div>
      <div class="stat-row"><span>攻击</span><b>${atkLo}~${atkHi}（基础 +武器${eq.atk} +强化${b.atk || 0} +侵蚀${S.corruption}）</b></div>
      <div class="stat-row"><span>护甲</span><b>受伤 -${eq.def + (b.def || 0)}${(eq.crit + (b.crit || 0)) > 0 ? ' · 会心 +' + Math.round((eq.crit + (b.crit || 0)) * 100) + '%' : ''}</b></div>
      <div class="stat-row"><span>金币</span><b>${S.gold}</b></div>
      <div class="stat-row"><span>声望</span><b>${S.rep}</b></div>
      <div class="stat-row"><span>侵蚀</span><b>${S.corruption}${S.corruption > 0 ? '（攻击 +' + S.corruption + '，每战开始啃噬等量生命）' : ''}</b></div>
      <div class="stat-row"><span>坐骑</span><b>${rideRow ? rideRow.name + '（赶路每' + rideRow.every + '程省1刻）' : '（徒步行路）'}</b></div>
      <div class="stat-row"><span>光亮</span><b>${lights.length ? lights.join('，') : '（无——暗处的线索需要光）'}</b></div>
    </div>
    <h3>装备</h3>
    <div class="char-grid">${slotRow('weapon')}${slotRow('armor')}${slotRow('accessory')}</div>
    <h3>同伴（态势：${STANCE[S.stance || 'balanced']}）</h3>
    <div class="char-grid">${allyRows || '<p style="font-size:13px;color:#5d5e75;">（尚无同伴——孤身一人）</p>'}</div>
    <h3>同行者</h3>
    <div class="party-row">${$('#party-row').innerHTML}</div>
    <h3>印记</h3>
    <p>${marks.join('　') || '（尚无印记）'}</p>
    <h3>当前目标</h3>
    <p><b>${QUESTS[S.quest] ? QUESTS[S.quest].title : ''}</b> —— ${QUESTS[S.quest] ? QUESTS[S.quest].hint : ''}</p>`,
    [{ text: '合上', primary: true }]);
  $('#modal-content').querySelectorAll('[data-unequip]').forEach(btn => {
    btn.addEventListener('click', () => { unequipItem(btn.dataset.unequip); openChar(); });
  });
}

/* ================= 战斗 v2 =================
 * 回合流程：意图宣告 → 玩家行动（技能/防御/道具/逃跑/态势）→ 同伴协同（态势AI）→ 敌方行动 → 回合结算
 * opts.bonus 为「先手」：首回合敌人措手不及（跳过敌方行动）。
 * 架势·破势：每个敌人有架势条（随其上限生命衍生）——打在身上的实伤会撼动架势
 *   （会心 ×2），打满当场「破势」：踉跄跳过一次行动，且 2 回合内受伤 ×1.5；
 *   集火速破，还是分散清场，成为真正的目标取舍。
 * 看破（玩家技）：凝神待机，攻向主角的下一击被卸去一半力道并顺势反击；触发前不随回合消退。
 * 敌方新动作：sunder 破甲（凿裂甲胄，我方 2 回合承伤 +2）；summon 唤援（把内联的
 *   援军拉进战场，times 限次，狂化/侵蚀回响同乘缩放，进场单位次回合才行动）。 */
const MOVE_HINT = { heavy: '高伤害！', poison: '淬毒！', shield: '凝聚护盾', stun: '试图锁住你的行动', buff: '鼓舞敌众', drain: '汲取生命', evade: '雾化回避', sunder: '碎甲！', summon: '唤援！', broken: '踉跄失措' };

/* 架势上限：随最大生命走——小怪两三击撼碎，重甲敌与镇守者要持续集火 */
function posMaxOf(max) { return Math.max(5, Math.round(max * 0.5) + 3); }

function buildUnits(en, mod) {
  const defs = en.units || [{
    name: en.name, hp: en.hp, dmg: en.dmg, def: en.def || 0,
    moves: en.moves, rageAt: en.rageAt, rageText: en.rageText, die: en.die,
  }];
  const seen = {};
  return defs.map(d => {
    seen[d.name] = (seen[d.name] || 0) + 1;
    const name = (seen[d.name] > 1 ? `${d.name}·${'乙丙丁'[seen[d.name] - 2]}` : d.name) + (mod && mod.suffix || '');
    return {
      name, char: d.char || en.char,
      hp: Math.round(d.hp * (mod && mod.hpMult || 1)), max: Math.round(d.hp * (mod && mod.hpMult || 1)),
      dmg: mod && mod.dmgAdd ? [d.dmg[0] + mod.dmgAdd, d.dmg[1] + mod.dmgAdd] : d.dmg,
      def: d.def || 0,
      moves: d.moves, rageAt: d.rageAt, rageText: d.rageText, die: d.die,
      shield: 0, evade: false, raged: false, cd: {}, next: null,
      pos: 0, posMax: posMaxOf(Math.round(d.hp * (mod && mod.hpMult || 1))), broken: 0,   // 架势·破势
    };
  });
}

function livingEnemies() { return C.units.filter(u => u.hp > 0); }
function weakestEnemy() { return livingEnemies().sort((a, b) => a.hp - b.hp)[0]; }

function playerAtkBase() {
  const b = S.boons || { atk: 0 };
  return 3 + rnd(4) + equipTotals().atk + (b.atk || 0) + (S.corruption || 0);
}
function allyAtkBase(id) { return (id === 'aria' ? 3 : 4) + rnd(3) + Math.floor(S.level / 3); }

/* 对敌方单位结算一次伤害（物免/护甲/会心/士气/护盾），返回实际伤害 */
function hitEnemy(u, dmg, opt = {}) {
  if (!u || u.hp <= 0) return 0;
  const kind = opt.kind || 'atk';
  if (u.evade && kind === 'atk') {
    logLine(`${u.name}隐在浓雾之中，【${opt.skill || '攻击'}】穿雾而过，没有落点！`);
    return 0;
  }
  let d = Math.max(1, Math.round(dmg));
  let crit = false;
  if (kind === 'atk' && Math.random() < 0.12 + equipTotals().crit + ((S.boons && S.boons.crit) || 0)) { crit = true; d = Math.round(d * 1.8); }
  if (u.broken > 0) d = Math.round(d * 1.5);              // 破势：架势崩碎，破绽大开
  if (kind === 'atk' && u.def) d = Math.max(1, d - u.def);
  if (C.atkUp) d += 2;
  if (u.shield > 0 && d > 0) {
    const ab = Math.min(u.shield, d);
    u.shield -= ab; d -= ab;
    logLine(`${u.name}的黑盾挡下了 ${ab} 点伤害${u.shield > 0 ? `（余 🛡${u.shield}）` : '，盾壁碎裂！'}`, 'hurt');
  }
  if (d > 0) {
    u.hp -= d;
    logLine(`${opt.actor || S.name}使出【${opt.skill || '攻击'}】！对${u.name}造成 ${d} 点伤害${crit ? '——会心一击！' : '。'}`, crit ? 'good' : '');
    // 架势：实打实落在身上的力道会撼动架势（会心 ×2）；破势期间不重蓄
    if (u.hp > 0 && u.broken <= 0) {
      u.pos += crit ? d * 2 : d;
      if (u.pos >= u.posMax) {
        u.pos = 0; u.broken = 2;
        logLine(`💥 ${u.name}的架势被击碎了！——它踉跄失措，破绽大开（2回合受伤加重）。`, 'good');
      }
    }
  }
  if (u.hp <= 0) { u.hp = 0; logLine(u.die || `${u.name}倒下了！`, 'good'); }
  return d;
}

function healUnit(u, v, actor, skill) {
  let healed;
  if (!u || u.id === 'player') { healed = Math.min(v, S.maxHp - S.hp); S.hp += healed; }
  else { const t = S.team[u.id]; healed = Math.min(v, allyMaxHp(u.id) - t.hp); t.hp += healed; }
  const who = (!u || u.id === 'player') ? '你' : u.name;
  logLine(`${actor}施展【${skill}】，暖光抚过${who === '你' ? '你的' : who + '的'}伤口。（${who === '你' ? '生命' : who + ' 生命'} +${healed}）`, 'good');
}

function livingTeamUnits() {
  const list = [{ id: 'player', name: S.name, hp: S.hp, max: S.maxHp }];
  ensureTeam();
  for (const k of Object.keys(S.team)) list.push({ id: k, name: ALLY_DEF[k].short, hp: S.team[k].hp, max: allyMaxHp(k) });
  return list;
}
function worstWounded() {
  return livingTeamUnits().filter(u => u.hp > 0).sort((a, b) => a.hp / a.max - b.hp / b.max)[0] || null;
}

/* 敌方一次攻击结算（破胆吼减伤 → 护甲 → 防御姿态）；victim 为 null 时打主角 */
function hitPlayer(raw, u, m) {
  let d = Math.max(1, Math.round(raw));
  if (C.enemyWeak) d = Math.max(1, d - 2);
  d = Math.max(1, d - equipTotals().def - ((S.boons && S.boons.def) || 0));
  if (C.armorBreak) d += 2;                               // 破甲：甲胄被凿裂，攻势咬得更深
  if (C.guard) d = Math.max(1, Math.round(d * 0.35));
  const tag = (C.guard ? '，护盾挡下大半' : '') + (C.armorBreak ? '，破甲！' : '');
  if (m && m.type === 'heavy') logLine(`${u.name}${m.text || `使出【${m.name}】`}（${d} 点伤害${tag}）`, 'hurt');
  else logLine(`${u.name}以【${m ? m.name : '攻击'}】击中了你！（${d} 点伤害${tag}）`, 'hurt');
  S.hp -= d;
  return d;
}
function hitAlly(id, raw, u, m) {
  let d = Math.max(1, Math.round(raw));
  if (C.enemyWeak) d = Math.max(1, d - 2);
  d = Math.max(1, d - 1);                     // 同伴久经沙场，自带基础护甲
  if (C.armorBreak) d += 2;                               // 破甲：同伴的轻甲同样被凿裂
  if (C.guard) d = Math.max(1, Math.round(d * 0.35));
  const who = ALLY_DEF[id].short;
  logLine(`${u.name}转向${who}，以【${m ? m.name : '攻击'}】击中！（${d} 点伤害${C.guard ? '，护盾挡下大半' : ''}${C.armorBreak ? '，破甲！' : ''}）`, 'hurt');
  S.team[id].hp -= d;
  if (S.team[id].hp <= 0) { S.team[id].hp = 0; logLine(`${who}眼前一黑，昏厥倒下！`, 'hurt'); }
  return d;
}
/* 敌人选择目标：70% 主角，30% 存活同伴 */
function pickVictim() {
  ensureTeam();
  const allies = Object.keys(S.team).filter(id => S.team[id].hp > 0);
  if (allies.length && Math.random() < 0.3) return allies[rnd(allies.length)];
  return null;
}

/* ---------- 意图 ---------- */
function pickMove(u) {
  if (u.broken > 0) return { name: '架势崩碎', type: 'broken' };   // 破势：踉跄失措，来不及动作
  const moves = (u.moves && u.moves.length) ? u.moves : [{ name: '攻击', type: 'atk' }];
  const avail = moves.filter(m => !(u.cd[m.name] > 0) && (m.type !== 'summon' || (u.sumLeft === undefined ? (m.times || 0) : u.sumLeft) > 0));
  const bag = [];
  for (const m of avail) { const w = m.weight || 1; for (let i = 0; i < w; i++) bag.push(m); }
  const m = bag.length ? bag[rnd(bag.length)] : { name: '攻击', type: 'atk' };
  if (m.cd) u.cd[m.name] = m.cd;
  if (m.type === 'shield') u.shield += m.amount || 5;   // 护盾在预告时就位，挡住本回合伤害
  if (m.type === 'evade') u.evade = true;               // 雾遁同上：本回合物理攻击落空
  if (m.type === 'buff') C.enemyBuff = 2;
  if (m.type === 'summon' && u.sumLeft === undefined) u.sumLeft = m.times || 0;   // 唤援次数记在单位身上，不动全局数据
  return m;
}
function declareIntents() {
  const parts = livingEnemies().map(u => {
    const m = u.next || {};
    const hint = MOVE_HINT[m.type] ? `（${MOVE_HINT[m.type]}）` : '';
    return `${u.name} → 【${m.name}】${hint}`;
  });
  logLine('⚠ 意图 ｜ ' + parts.join(' ｜ '), 'evil');
}
function checkRage() {
  for (const u of C.units) {
    if (u.hp > 0 && u.rageAt && !u.raged && u.hp <= u.rageAt) {
      u.raged = true;
      if (u.rageText) logLine(u.rageText, 'evil');
    }
  }
}

/* ---------- 玩家回合 ---------- */
async function playerPhase() {
  for (;;) {
    const acts = [];
    for (const [skId, sk] of Object.entries(SKILLS)) {
      if (sk.by) continue;                                  // 同伴技能由 AI 施展
      if (sk.reqFlag && !S.flags[sk.reqFlag]) continue;
      if (sk.lv && S.level < sk.lv) continue;
      const cost = skillCost(skId);
      acts.push({
        text: `${sk.icon} ${skillDisplayName(skId)}${cost ? '（✦' + cost + '）' : ''}${sk.all ? '（全体）' : ''}`,
        req: () => S.sp >= cost, lock: '斗气不足',
        run: async () => {
          let target = null;
          if (!sk.all && (sk.kind === 'atk' || sk.kind === 'magic')) {
            const living = livingEnemies();
            if (living.length > 1) {
              const ti = await choose(living.map(u => ({
                text: `🎯 攻击 ${u.name}（${u.hp}/${u.max}${u.shield ? ' 🛡' + u.shield : ''}${u.evade ? ' 🌫物免' : ''}）`,
                run: async () => {},
              })));
              target = living[ti] || living[0];
            } else target = living[0];
          }
          doSkill(skId, target);
        },
      });
    }
    acts.push({ text: '🛡 防御（本次受伤大减，斗气 +1）', run: () => {
      C.guard = true;
      S.sp = Math.min(S.spMax, S.sp + 1);
      logLine('你收剑蓄势，护住要害。（斗气 +1）', 'good');
    } });
    for (const [hid, hv] of Object.entries(HEALS)) {
      if ((S.items[hid] || 0) > 0) acts.push({ text: `${ITEMS[hid].icon} ${ITEMS[hid].name} · 回复${hv}（余 ${S.items[hid]}）`, run: () => doPotion(hid) });
    }
    // 濒死牺牲：仅限终部决战（en.sacrifice）——以命铸封印，直接终结战斗
    if (C.en.sacrifice && S.hp > 0 && S.hp <= Math.max(8, Math.round(S.maxHp * 0.25))) {
      acts.push({ text: '🕯 以命铸封印（把晨曦之痕当作祭品……终结此战）', run: async () => {
        const ok = await choose([
          { text: '还没到那一步。继续战斗', run: () => {} },
          { text: '——以我之名，铸此封印。（以此命换封印，见证另一种结局）', run: () => { C.ended = 'sacrifice'; } },
        ]);
        return ok === 1 ? undefined : false;
      } });
    }
    if (!C.en.noFlee) acts.push({ text: '🏃 逃离战斗', run: () => doFlee() });
    if (partyMembers().length) acts.push({ text: `⚖ 同伴态势：${STANCE[S.stance || 'balanced']}（切换，不耗回合）`, stance: true, run: async () => {} });

    const pick = await choose(acts);
    const a = acts[pick];
    if (!a) continue;
    if (a.stance) {
      S.stance = STANCE_ORDER[(STANCE_ORDER.indexOf(S.stance || 'balanced') + 1) % STANCE_ORDER.length];
      showToast(`同伴态势 → ${STANCE[S.stance]}`);
      renderCombat();
      continue;
    }
    if (await a.run() === false) continue;
    break;
  }
}

function doSkill(skId, target) {
  const sk = SKILLS[skId];
  S.sp -= skillCost(skId);
  trackSkill(skId);
  const sname = skillDisplayName(skId);
  if (sk.kind === 'atk' || sk.kind === 'magic') {
    const targets = sk.all ? livingEnemies() : [target || weakestEnemy()].filter(Boolean);
    for (const u of targets) hitEnemy(u, playerAtkBase() * (sk.power || 1) + skillFlat(skId), { kind: sk.kind, skill: sname });
  } else if (sk.kind === 'guard') {
    C.guard = true;
    logLine('你摆出防御架势，稳稳守住阵脚。（本次受伤大减）', 'good');
  } else if (sk.kind === 'heal') {
    healUnit(target || worstWounded(), (sk.heal || 10) + skillFlat(skId), S.name, sname);
  } else if (sk.kind === 'debuff') {
    C.enemyWeak = 2;
    logLine(`你发出【${sname}】！敌众的攻势明显畏缩。（全体敌人伤害 -2，持续2回合）`, 'good');
  } else if (sk.kind === 'buff') {
    C.atkUp = 3;
    logLine(`你发出【${sname}】！众人士气大振。（我方伤害 +2，持续2回合）`, 'good');
  } else if (sk.kind === 'counter') {
    C.counter = true;
    logLine(`你收势凝神，【${sname}】敌人的起手式——下一记攻向你的招将被卸去一半力道，并被顺势反击。（触发前持续有效）`, 'good');
  }
  updateHUD(); renderCombat();
}

/* ---------- 同伴回合（态势 AI） ---------- */
/* ================= 技能熟练度 =================
 * 每个技能记使用次数：初式 → 贰式（10 次）→ 叁式（25 次）。
 * 伤害/治疗技：威力成长（SKILLS.grow = [贰式加成, 叁式加成]，命中后追加）；
 * 辅助技（增益/减益/纯护盾）：进阶减斗气消耗，越练越省。主角与同伴通用。 */
const STAGE_NAMES = ['初式', '贰式', '叁式'];
function skillUses(id) { return (S.skillUse && S.skillUse[id]) || 0; }
function skillStage(id) { const n = skillUses(id); return n >= 25 ? 2 : n >= 10 ? 1 : 0; }
function skillCost(id) {
  const sk = SKILLS[id];
  if (!sk) return 0;
  return sk.grow ? sk.cost : Math.max(1, sk.cost - skillStage(id));
}
function skillFlat(id) {   // 伤害/治疗技的熟练加成（grow=[贰式,叁式]；初式为 0）
  const sk = SKILLS[id];
  if (!sk || !sk.grow) return 0;
  return sk.grow[skillStage(id) - 1] || 0;
}
function skillStageName(id) { return STAGE_NAMES[skillStage(id)]; }
function skillDisplayName(id) {
  const sk = SKILLS[id];
  if (!sk) return '';
  const st = skillStage(id);
  return st ? `${sk.name}·${STAGE_NAMES[st]}` : sk.name;
}
function trackSkill(id) {
  if (!SKILLS[id]) return;
  S.skillUse = S.skillUse || {};
  const before = skillStage(id);
  S.skillUse[id] = skillUses(id) + 1;
  const after = skillStage(id);
  if (after > before) {
    const sk = SKILLS[id];
    const eff = sk.grow
      ? (sk.kind === 'heal' || sk.heal ? `回复 +${sk.grow[after - 1]}` : `伤害 +${sk.grow[after - 1]}`)
      : `斗气消耗 -${after}`;
    logLine(`✦ 【${sk.name}】练至${STAGE_NAMES[after]}——这一手越练越稳（${eff}）。`, 'sys');
    showToast(`${sk.name} 精进 → ${STAGE_NAMES[after]}`);
  }
}
/* 技能栏的熟练标注：未进阶显示进度，进阶后显示效果 */
function skillProgressTag(id) {
  const sk = SKILLS[id];
  if (!sk) return '';
  const st = skillStage(id), n = skillUses(id);
  if (st === 0) return `✦ 熟练 ${n}/10 次`;
  if (sk.grow) return `✦ ${STAGE_NAMES[st]}（${sk.kind === 'heal' || sk.heal ? '回复' : '伤害'} +${sk.grow[st - 1]}）`;
  return `✦ ${STAGE_NAMES[st]}（耗 ✦-${st}）`;
}

function allyCast(id, skillId, target) {
  const t = S.team[id], sk = SKILLS[skillId];
  t.sp -= skillCost(skillId);
  trackSkill(skillId);
  const actor = ALLY_DEF[id].short;
  const sname = skillDisplayName(skillId);
  if (sk.kind === 'atk' || sk.kind === 'magic') {
    hitEnemy(target || weakestEnemy(), allyAtkBase(id) * (sk.power || 1) + skillFlat(skillId), { kind: sk.kind, skill: sname, actor });
  } else if (sk.kind === 'guard') {
    C.guard = true;
    if (C.poison) { C.poison = null; logLine('星辉净化了毒素！', 'good'); }
    if (sk.heal) { const u = worstWounded(); if (u) healUnit(u, sk.heal + skillFlat(skillId), actor, sname); }
    logLine(`${actor}展开【${sname}】，结界护住全队！（本次受伤大减）`, 'good');
  } else if (sk.kind === 'heal') {
    healUnit(worstWounded() || { id: 'player', name: S.name }, (sk.heal || 12) + skillFlat(skillId), actor, sname);
  } else if (sk.kind === 'buff') {
    C.atkUp = 3;
    logLine(`${actor}发出【${sname}】！众人士气大振。（我方伤害 +2，持续2回合）`, 'good');
  }
  renderCombat();
}

function allyAct(id, t) {
  const heavyComing = livingEnemies().some(u => u.next && (u.next.type === 'heavy' || u.next.type === 'stun'));
  const selfRatio = t.hp / allyMaxHp(id);
  const defensive = selfRatio < 0.35 && S.stance !== 'aggressive';   // 自保：残血转防御，不当靶子硬拼
  if (id === 'kaya') {
    if (livingEnemies().length > 1 && t.sp >= skillCost('tidecircle')) return allyCast(id, 'tidecircle');
    if (S.stance !== 'guard' && !defensive && t.sp >= skillCost('whalelash')) return allyCast(id, 'whalelash');
    if (t.sp >= skillCost('harpoon')) return allyCast(id, 'harpoon');
    hitEnemy(weakestEnemy(), allyAtkBase(id) * 0.8, { kind: 'atk', skill: '掷叉', actor: '卡雅' });
    return;
  }
  if (id === 'aria') {
    const w = worstWounded();
    const healAt = S.stance === 'aggressive' ? 0.3 : 0.45;
    if (w && w.hp / w.max < healAt && t.sp >= skillCost('starheal')) return allyCast(id, 'starheal', w);
    if ((heavyComing || defensive) && t.sp >= skillCost('starshield')) return allyCast(id, 'starshield');
    if (t.sp >= skillCost('starfire')) return allyCast(id, 'starfire');
    hitEnemy(weakestEnemy(), allyAtkBase(id) * 0.8, { kind: 'magic', skill: '星火微芒', actor: '艾莉娅' });
  } else {
    if ((heavyComing || defensive) && S.stance !== 'aggressive' && t.sp >= skillCost('ironwall')) return allyCast(id, 'ironwall');
    if (!C.atkUp && S.stance !== 'guard' && t.sp >= skillCost('warcry')) return allyCast(id, 'warcry');
    if (t.sp >= skillCost('whirl')) return allyCast(id, 'whirl');
    hitEnemy(weakestEnemy(), allyAtkBase(id) * 0.8, { kind: 'atk', skill: '劈砍', actor: '索恩' });
  }
}
async function allyPhase() {
  ensureTeam();
  for (const id of PARTY_IDS) {
    const t = S.team[id];
    if (!t || t.hp <= 0) continue;
    allyAct(id, t);
    if (C.ended || !livingEnemies().length) return;
    renderCombat();
  }
}

/* 唤援：把动作表里内联的新单位拉进战场（狂化/侵蚀回响同乘缩放） */
function spawnSummon(host, m) {
  const s = m.summon, mod = C.mod || null;
  const max = Math.max(1, Math.round(s.hp * (mod && mod.hpMult || 1)));
  const nu = {
    name: s.name + (mod && mod.suffix || ''), char: host.char,
    hp: max, max,
    dmg: mod && mod.dmgAdd ? [s.dmg[0] + mod.dmgAdd, s.dmg[1] + mod.dmgAdd] : s.dmg,
    def: s.def || 0, moves: s.moves, die: s.die,
    shield: 0, evade: false, raged: false, cd: {}, next: null,
    pos: 0, posMax: posMaxOf(max), broken: 0,
  };
  C.units.push(nu);
  logLine(`${host.name}${m.text || '发出唤援的信号'}——${nu.name}从暗处赶来增援！`, 'evil');
  return nu;
}

/* ---------- 敌方回合 ---------- */
async function enemyPhase() {
  for (const u of C.units.slice()) {   // 快照遍历：唤援进场的单位下一回合才行动
    if (u.hp <= 0) continue;
    const m = u.next || { name: '攻击', type: 'atk' };
    let roll = u.dmg[0] + rnd(u.dmg[1] - u.dmg[0] + 1) + (u.raged ? 2 : 0) + (C.enemyBuff > 0 ? 2 : 0);
    if (m.type === 'broken') { logLine(`${u.name}架势崩碎，踉跄着来不及出手！`, 'good'); continue; }
    if (m.type === 'shield') { logLine(`${u.name}${m.text || `凝聚起护盾`}（🛡 ${u.shield}）`, 'evil'); continue; }
    if (m.type === 'buff') { logLine(`${u.name}${m.text || `发出【${m.name}】`}，敌众士气大振！（其伤害 +2）`, 'evil'); continue; }
    if (m.type === 'summon') {
      if (u.sumLeft === undefined) u.sumLeft = m.times || 0;   // 首次执行时把限次记到单位身上
      if (u.sumLeft > 0) { u.sumLeft--; spawnSummon(u, m); }
      continue;
    }
    const victim = pickVictim();   // null=主角，否则为同伴 id
    // 看破：来敌一击被卸去一半力道（顺势反击在本回合结算后生效）
    let countered = false;
    if (!victim && C.counter) { countered = true; roll = Math.ceil(roll * 0.5); }
    if (m.type === 'poison') {
      if (victim) hitAlly(victim, roll * (m.mult || 1), u, m);
      else {
        hitPlayer(roll * (m.mult || 1), u, m);
        C.poison = { turns: 3, dmg: 1 };
        logLine('伤口泛起紫黑色——你中毒了！', 'hurt');
      }
    } else if (m.type === 'stun') {
      if (victim) hitAlly(victim, roll * 0.6, u, m);
      else {
        hitPlayer(roll * 0.6, u, m);
        if (Math.random() < (m.chance || 0.35)) { C.playerStun = true; logLine('星光锁链缠住了你的手脚——下一回合你无法行动！', 'hurt'); }
      }
    } else if (m.type === 'drain') {
      const dealt = victim ? hitAlly(victim, roll * 0.9, u, m) : hitPlayer(roll * 0.9, u, m);
      u.hp = Math.min(u.max, u.hp + Math.ceil(dealt / 2));
      logLine(`${u.name}汲取着${victim ? ALLY_DEF[victim].short : '你'}的生命，伤势在缓缓复原。`, 'hurt');
    } else if (m.type === 'evade') {
      logLine(`${u.name}的身形散入雾中——本回合物理攻击难以命中它！（魔法仍有效）`);
      if (victim) hitAlly(victim, roll * 0.5, u, m);
      else hitPlayer(roll * 0.5, u, m);
    } else if (m.type === 'heavy') {
      if (victim) hitAlly(victim, roll * (m.mult || 1.5), u, m);
      else hitPlayer(roll * (m.mult || 1.5), u, m);
    } else if (m.type === 'sunder') {
      if (victim) hitAlly(victim, roll * (m.mult || 1.2), u, m);
      else hitPlayer(roll * (m.mult || 1.2), u, m);
      C.armorBreak = 2;
      logLine('🔨 甲胄被凿裂了！接下来两回合，攻势咬得更深。（我方承伤 +2）', 'hurt');
    } else {
      if (victim) hitAlly(victim, roll, u, m);
      else hitPlayer(roll, u, m);
    }
    if (countered && S.hp > 0) {   // 看破反击：顺着旧力未尽之处，还一记狠的
      C.counter = false;
      logLine('↩ 看破！你顺着对方旧力未尽之处，还了一记狠的！', 'good');
      hitEnemy(u, playerAtkBase(), { kind: 'atk', skill: '看破反击' });
    }
    if (S.hp <= 0) return;
  }
}

/* ---------- 回合结算 ---------- */
function endOfRound() {
  S.sp = Math.min(S.spMax, S.sp + 2);
  ensureTeam();
  for (const id of Object.keys(S.team)) {
    const t = S.team[id];
    if (t.hp > 0) t.sp = Math.min(allySpMax(id), t.sp + 1);
  }
  if (C.enemyWeak) C.enemyWeak--;
  if (C.atkUp) C.atkUp--;
  if (C.enemyBuff) C.enemyBuff--;
  if (C.armorBreak) C.armorBreak--;
  /* C.counter（看破）不随回合消退——摆出的架势留着，直到吃下一次攻击兑现反击 */
  if (C.poison) {
    C.poison.turns--;
    S.hp -= C.poison.dmg;
    logLine(`毒素侵蚀着伤口。（生命 -${C.poison.dmg}）`, 'hurt');
    if (C.poison.turns <= 0) { C.poison = null; logLine('毒素终于消散。', 'good'); }
  }
  C.guard = false;
  for (const u of C.units) {
    u.evade = false;
    if (u.broken > 0) u.broken--;
    for (const k of Object.keys(u.cd)) if (u.cd[k] > 0) u.cd[k]--;
  }
}

/* ---------- 战斗主循环 ---------- */
async function battle(enId, opts = {}) {
  const en = ENEMIES[enId];
  if (!en) { console.error('[缺失敌人]', enId); return 'win'; }
  ensureTeam();
  /* 狂化（副本镇守者的余威）：首通之后再讨，镇守者更凶，胜后残片翻倍（结算见 dungeonRoom）。
   * 侵蚀回响（高难度周目）：敌人生命 +15%、攻击 +1，与狂化同乘叠加。 */
  let mod = opts.elite ? { hpMult: 1.4, dmgAdd: 2, suffix: '·狂' } : null;
  if (S.echo) mod = mod ? { hpMult: mod.hpMult * 1.15, dmgAdd: mod.dmgAdd + 1, suffix: mod.suffix } : { hpMult: 1.15, dmgAdd: 1 };
  bumpDex(enId, 'seen');   // 见闻录：遭遇即收录（跨周目收集）
  C = {
    en, units: buildUnits(en, mod), mod,
    elite: !!opts.elite,
    guard: false, enemyWeak: 0, atkUp: 0, enemyBuff: 0,
    armorBreak: 0, counter: false,
    poison: null, playerStun: false,
    ambush: !!opts.bonus, ended: null,
  };
  mode = 'combat';
  $('#enemy-strip').classList.remove('hidden');
  $('#cmd-exits').innerHTML = '';
  $('#cmd-actions').innerHTML = '';
  renderCombat();
  logLine('⚔ 遭遇 —— ' + C.units.map(u => u.name).join('、'), 'evil');
  if (C.elite) logLine('☠ 镇守者的余威不散——它带着「狂」劲重新立起来了（更凶悍，胜后残片翻倍）。', 'sys');
  if (en.intro) logLine(en.intro, 'evil');
  if (S.corruption > 0) {
    const d = Math.min(S.corruption, S.hp - 1);
    if (d > 0) {
      S.hp -= d;
      logLine(`行囊深处的黑石轻轻搏动——深渊之力灌进你的手臂，同时啃噬着你的血肉。（生命 -${d}，攻击 +${S.corruption}）`, 'hurt');
    }
  }

  let result = null;
  while (true) {
    if (RUNCTX) RUNCTX.rounds++;   // 挑战榜：窟中交锋回合计数（速通「最快到底」的度量）
    // 意图宣告
    for (const u of C.units) if (u.hp > 0) u.next = pickMove(u);
    declareIntents();
    // 玩家回合
    if (C.playerStun) {
      C.playerStun = false;
      logLine('锁链的余波缠着你的手脚——这一回合你无法行动！', 'hurt');
    } else {
      await playerPhase();
    }
    if (C.ended) { result = C.ended; break; }
    if (!livingEnemies().length) { result = 'win'; break; }
    checkRage();
    // 同伴回合
    await allyPhase();
    if (C.ended) { result = C.ended; break; }
    if (!livingEnemies().length) { result = 'win'; break; }
    checkRage();
    // 敌方回合
    if (C.ambush) {
      C.ambush = false;
      logLine('⚑ 先手！敌人措手不及，这一回合来不及还手！', 'good');
    } else {
      await enemyPhase();
      if (S.hp <= 0 && en.loseText) { result = 'lose'; break; }
      if (S.hp <= 0) {
        if ((S.items.amulet || 0) > 0) {
          take('amulet');
          S.hp = 8;
          logLine('✨ 星光护符碎裂！一股暖流将你从死亡边缘拉回！（生命 +8）', 'good');
        } else {
          S.hp = 0; updateHUD();
          await deathSeq(en);
          result = 'dead'; break;
        }
      }
    }
    // 回合结算
    endOfRound();
    updateHUD(); renderCombat();
    if (S.hp <= 0) {
      if ((S.items.amulet || 0) > 0) {
        take('amulet'); S.hp = 8;
        logLine('✨ 星光护符碎裂！暖流将你拉回！（生命 +8）', 'good');
      } else {
        S.hp = 0; updateHUD();
        await deathSeq(en);
        result = 'dead'; break;
      }
    }
  }

  if (result === 'win') {
    logLine('🎉 ' + (en.win || en.name + '倒下了！'), 'good');
    S.kills = S.kills || {};
    S.kills[enId] = (S.kills[enId] || 0) + 1;   // 讨伐委托计数
    bumpDex(enId, 'killed');                     // 见闻录：击杀另计
    const payM = S.echo ? 1.25 : 1;              // 侵蚀回响：风险与回报并存，赏格加厚
    await gainExp(Math.round((en.exp || 10) * payM));
    if (en.gold) {
      const g = Math.round(en.gold * payM);
      S.gold += g;
      logLine(`你从${en.name}身上搜出 ${g} 枚金币。`, 'sys');
      showToast(`金币 +${g}`);
    }
    // 特殊掉落（藏宝图等）：FAST 下必中，保证测试流程确定性
    if (en.drops) {
      for (const d of en.drops) {
        if (d.skip && d.skip()) continue;
        if (!FAST && Math.random() >= (d.chance || 1)) continue;
        if (d.text) logLine(d.text, 'sys');
        fx({ item: d.item });
      }
    }
    S.sp = Math.min(S.spMax, S.sp + 2);
  }
  if (result === 'win' || result === 'fled') {
    ensureTeam();
    for (const id of Object.keys(S.team)) {
      const t = S.team[id];
      if (t.hp <= 0) {
        t.hp = Math.max(1, Math.floor(allyMaxHp(id) * 0.2));
        logLine(`${ALLY_DEF[id].short}缓过一口气，重新站了起来。（生命 +${t.hp}）`, 'sys');
      }
    }
  }
  C = null;
  mode = 'explore';
  $('#enemy-strip').classList.add('hidden');
  updateHUD(); updateSidebar();
  if (result === 'fled') {
    await say(['你抓住破绽，脱身而去！']);
    await move(opts.fleeTo || S.prevLoc || S.loc);
  }
  return result;
}

/* 智能用药：优先救醒昏厥的同伴，其次最虚弱的单位（战斗/行囊通用） */
function doPotion(id = 'potion') {
  if ((S.items[id] || 0) <= 0) return false;
  ensureTeam();
  const hv = HEALS[id] || 10;
  const units = [{ id: 'player', name: S.name, hp: S.hp, max: S.maxHp }];
  for (const k of Object.keys(S.team)) units.push({ id: k, name: ALLY_DEF[k].short, hp: S.team[k].hp, max: allyMaxHp(k) });
  const ko = units.find(u => u.hp <= 0);
  const hurt = units.filter(u => u.hp > 0 && u.hp < u.max).sort((a, b) => a.hp / a.max - b.hp / b.max);
  const t = ko || hurt[0];
  if (!t) { showToast('众人的状态都很好', true); return false; }
  take(id);
  if (RUNCTX) RUNCTX.potions++;   // 挑战榜：窟中药耗计数（「最少药耗」的度量）
  const healed = Math.min(hv, t.max - t.hp);
  if (t.id === 'player') S.hp += healed;
  else S.team[t.id].hp += healed;
  logLine(`${t.name}灌下${ITEMS[id].name}${ko ? '，从昏厥中悠悠转醒' : '，暖流淌过伤口'}。（生命 +${healed}）`, 'good');
  showToast(`${t.name} 生命 +${healed}`);
  updateHUD(); updateSidebar();
  if (C) renderCombat();
  return true;
}

async function doFlee() {
  if (Math.random() < 0.6) { C.ended = 'fled'; return; }
  logLine('逃跑失败！敌人挡住了去路！', 'hurt');
}

/* ---------- 战斗面板渲染 ---------- */
function renderCombat() {
  if (!C) return;
  const list = $('#enemy-list');
  let html = '';
  for (const u of C.units) {
    const pct = Math.max(0, (u.hp / u.max) * 100);
    const posPct = u.broken > 0 ? 100 : Math.max(0, Math.min(100, (u.pos / u.posMax) * 100));
    const tags = [];
    if (u.shield > 0) tags.push(`🛡${u.shield}`);
    if (u.evade) tags.push('🌫物免');
    if (u.raged) tags.push('🔥狂怒');
    if (u.broken > 0) tags.push('💔破势');
    else if (u.pos > 0) tags.push(`架势${u.pos}/${u.posMax}`);
    html += `<div class="enemy-row${u.hp <= 0 ? ' dead' : ''}">
      <img src="${u.char || ''}" alt="">
      <div class="e-info">
        <div class="e-name">${u.name}${tags.length ? '<span class="e-tags">' + tags.join(' ') + '</span>' : ''}</div>
        <div class="bar"><div class="bar-fill enemy" style="width:${pct}%"></div></div>
        <div class="bar pos"><div class="bar-fill pos" style="width:${posPct}%"></div></div>
      </div></div>`;
  }
  list.innerHTML = html;
  ensureTeam();
  let allies = '';
  for (const id of PARTY_IDS) {
    const t = S.team && S.team[id];
    if (!S.flags[id] || !t) continue;
    allies += `<span class="ally-chip${t.hp <= 0 ? ' ko' : ''}">${ALLY_DEF[id].short} ${t.hp <= 0 ? '💤 昏厥' : `❤${t.hp}/${allyMaxHp(id)} ✦${t.sp}/${allySpMax(id)}`}</span>`;
  }
  $('#ally-strip').innerHTML = allies;
  $('#enemy-intent').textContent = partyMembers().length
    ? `⚖ 同伴态势：${STANCE[S.stance || 'balanced']}（指令栏可切换）`
    : '孤身作战——只信你手里的剑。';
  const st = [];
  if (C.enemyWeak) st.push(`敌胆寒↓2（${C.enemyWeak}）`);
  if (C.atkUp) st.push(`我方士气↑2（${C.atkUp}）`);
  if (C.enemyBuff) st.push(`敌势↑2（${C.enemyBuff}）`);
  if (C.counter) st.push('👁 看破（待机反击）');
  if (C.armorBreak) st.push(`🔨 破甲（承伤+2，余${C.armorBreak}回合）`);
  if (C.poison) st.push('⛔ 中毒');
  $('#esp-line').textContent = `✦ 你的斗气 ${S.sp}/${S.spMax}` + (st.length ? ' ｜ ' + st.join(' ｜ ') : '');
}

async function deathSeq(en) {
  C = null;
  mode = 'explore';
  $('#enemy-strip').classList.add('hidden');
  if (en.death) await say(en.death, { cls: 'deathline' });
  if (!S.snap) { S.hp = S.maxHp; S.sp = S.spMax; await enterLoc('grayridge_gate', { respawn: true }); return; }
  const snap = JSON.parse(S.snap);
  Object.keys(snap).forEach(k => S[k] = snap[k]);
  S.hp = S.maxHp; S.sp = S.spMax;
  logLine('—— 你在命运的安排下重新醒来。', 'sys');
  await enterLoc(S.checkpoint || S.loc, { respawn: true, first: false });
  showToast('命运让你重来了');
}

/* ================= 副本 · 秘窟探索 =================
 * 一次「下探」：从入口一层层往下清窟室（战斗/宝箱/奇遇/暗室/歇脚），
 * 层间的下行石阶可进可退，最底层讨镇守者。数据与入口见 world.js 的
 * DUNGEONS / DUNGEON_TASKS / dungeonGateActions；副本分两级——大副本
 * （3-5 层，带掘客板摊与支线）与小副本（size:'small'，1-2 层速探，
 * 无板摊）。此行布局逐层记入「窟图」，石阶处可随时展开回看。
 * 窟室布局用「天数 + 下探次数」播种的确定性随机数——同一天重复下探
 * 同一座秘窟，分布一致；战利品随拿随结，每层落定自动存档。 */
let DRNG = Math.random;   // 副本内部使用的种子随机数（出副本即还原）
let RUNCTX = null;        // 当前下探行程（挑战榜计数用：交锋回合 / 药水消耗），出副本即还原

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const dRoll = n => Math.floor(DRNG() * n);
const dPick = arr => arr[dRoll(arr.length)];
/* [min,max] 区间取整 */
const dBetween = r => r[0] + dRoll(r[1] - r[0] + 1);

/* 一层的窟室排布：镇守层 = 一间杂室 + 镇守者；其余层 = N 间杂室（保底一场硬仗）。
 * 副本若设了 questRoom（掘客据点），该固定层会把据点室排在最前——秘窟支线的信物在此寻获。
 * 配了 darkText 的窟另有「暗室」——光才照得出的窟中黑，火把/风灯/照明术皆可开路。 */
function dungeonLayout(dn, f) {
  if (f === dn.floors) return [{ type: dPick(dn.darkText ? ['battle', 'treasure', 'event', 'dark'] : ['battle', 'treasure', 'event']) }, { type: 'boss' }];
  const bag = ['battle', 'battle', 'battle', 'battle', 'battle', 'treasure', 'treasure', 'event', 'event', 'rest'];
  if (dn.darkText && dn.darkWinText) bag.push('dark', 'dark');
  const rooms = [];
  for (let i = 0; i < (dn.roomsPerFloor || 3); i++) rooms.push({ type: bag[dRoll(bag.length)] });
  if (dn.questRoom && f === dn.questRoom.floor) rooms.unshift({ type: 'quest' });
  if (!rooms.some(r => r.type === 'battle')) rooms[0] = { type: 'battle' };
  return rooms;
}

/* ================= 副本窟图 =================
 * 此行的布局逐层入册（run.plan），石阶旁随时可展开回看：走过的标
 * 「已清 / 绕过」，没走的留「？」。布局随天数与下探次数变——窟图只记
 * 这一趟，正是掘客的行话：「同一座窟，没有两条一样的路。」 */
const DG_ROOM_ICON = { battle: '⚔', treasure: '🧰', event: '❖', rest: '⛺', quest: '🏕', dark: '🕯', boss: '👑' };

function dungeonMapLines(dn, plan, cur = 0) {
  const DONE = { cleared: '已清', passed: '绕过' };
  return Object.keys(plan || {}).map(Number).sort((a, b) => a - b).map(f => {
    const cells = (plan[f] || []).map(r => {
      if (r.type === 'boss') return r.st === 'cleared' ? '👑镇守已讨' : '👑镇守';
      if (r.type === 'quest') return r.st === 'cleared' ? '🏕据点已访' : '🏕据点';
      if (!r.st) return '？';
      return (DG_ROOM_ICON[r.type] || '·') + DONE[r.st];
    });
    return (f === cur ? '▸' : '　') + ' 第' + f + '层 ' + (dn.floorNames[f - 1] || '') + '：' + cells.join(' · ');
  });
}

function dungeonMapPrint(dn, run) {
  logLine('🗺 窟图 · ' + dn.name, 'dmap');
  for (const ln of dungeonMapLines(dn, run.plan, run.floor)) logLine(ln, 'dmap');
}

/* 单间窟室：返回 false 表示本次下探到此为止（战败 / 撤离 / 退回）。
 * room.st 记入窟图：cleared 已清 / passed 绕过（战败撤离的止步于「？」） */
async function dungeonRoom(dn, run, room, startLoc) {
  if (room.type === 'battle') {
    await say([dPick(dn.roomText)]);
    const i = await choose([{ text: '⚔ 迎上去' }, { text: '↩ 原路退回入口（结束本次下探）' }]);
    if (i === 1) { await say([dn.leaveText]); return false; }
    const r = await battle(dPick(dn.pool), { fleeTo: startLoc });
    if (r !== 'win') return false;   // 撤离已被送回入口 / 战败已被命运送回节点
    room.st = 'cleared';
    run.cleared++;
    const rl = dBetween(dn.relic);
    if (rl > 0) { fx({ item: 'relic_shard:' + rl }); run.relics += rl; }
    return true;
  }
  if (room.type === 'treasure') {
    await say([dPick(dn.chestText)]);
    const i = await choose([{ text: '撬开它' }, { text: '不碰，绕开继续走' }]);
    if (i === 1) { room.st = 'passed'; return true; }
    if (DRNG() < 0.25) {   // 学人藏东西的东西
      await say([dn.mimicText]);
      const r = await battle(dn.mimic, { fleeTo: startLoc });
      if (r !== 'win') return false;
      room.st = 'cleared';
      run.cleared++;
      const g = dBetween(dn.loot.gold);
      fx({ gold: g, item: 'relic_shard:1' });
      run.relics++;
      await say([`「箱子」的碎壳里，只剩被磨亮的铜钱和一枚残片。（金币 +${g}，渊纹残片 +1）`]);
      return true;
    }
    room.st = 'cleared';
    const g = dBetween(dn.loot.gold);
    fx({ gold: g, item: 'relic_shard:1' });
    run.relics++;
    await say([dn.chestWinText(g)]);
    return true;
  }
  if (room.type === 'dark') {
    await say([dPick(dn.darkText)]);
    const i = await choose([
      { text: '🕯 燃起光亮，探进那团黑里', req: () => !!lightAvailable(), lock: '黑得化不开——要有光：火把 / 风灯 / 星火引灯' },
      { text: '不烧这份光，绕开走' },
    ]);
    if (i === 1) { room.st = 'passed'; return true; }
    await payLight();
    room.st = 'cleared';
    const g = dBetween(dn.loot.gold);
    fx({ gold: g, item: 'relic_shard:1' });
    run.relics++;
    await say([dn.darkWinText(g)]);
    return true;
  }
  if (room.type === 'event') {
    const e = dPick(dn.events);
    await say([e.intro]);
    const i = await choose(e.opts);
    const o = e.opts[i];
    if (o && o.run) await o.run();
    room.st = 'cleared';
    return true;
  }
  if (room.type === 'rest') {
    await say([dn.restText]);
    const i = await choose([{ text: '歇一口气' }, { text: '不停，继续走' }]);
    if (i === 1) { room.st = 'passed'; return true; }
    room.st = 'cleared';
    S.hp = Math.min(S.maxHp, S.hp + Math.ceil(S.maxHp * 0.3));
    S.sp = Math.min(S.spMax, S.sp + Math.ceil(S.spMax * 0.3));
    ensureTeam();
    for (const id of Object.keys(S.team)) {
      const t = S.team[id];
      if (t.hp > 0) {
        t.hp = Math.min(allyMaxHp(id), t.hp + Math.ceil(allyMaxHp(id) * 0.3));
        t.sp = Math.min(allySpMax(id), t.sp + 2);
      }
    }
    logLine('原地休整：全队恢复了约三成。', 'sys');
    updateHUD(); updateSidebar();
    return true;
  }
  if (room.type === 'quest') {
    const qr = dn.questRoom;
    await say([qr.intro]);
    if (!S.flags[qr.flag]) {
      setFlag(qr.flag);
      fx({ gold: qr.gold, item: 'relic_shard:1' });
      run.relics++;
      await say([qr.firstText]);
    }
    if (qr.item && S.sideQuests[qr.side] === 'active' && !S.flags[qr.itemFlag]) {
      setFlag(qr.itemFlag);
      give(qr.item);
      await say([qr.foundText]);
      logLine('【据点】入口的掘客在等这件信物——下探结束后回去交割。', 'sys');
    } else if (S.flags[qr.flag]) {
      await say(['据点还是老样子。灶膛的灰，又凉了些。']);
    }
    room.st = 'cleared';
    return true;
  }
  if (room.type === 'boss') {
    /* 首通之后再讨镇守，镇守者的余威狂化（更强，残片翻倍）——复刷 farm 的难度阶梯 */
    const elite = !!S.flags['dgn_' + dn.id];
    await say(dn.bossIntro);
    const r = await battle(dn.boss, { fleeTo: startLoc, elite });
    if (r !== 'win') return false;
    room.st = 'cleared';
    run.cleared++; run.boss = true; run.eliteBoss = elite;
    const bs = (dn.size === 'small' ? 1 : 2) * (elite ? 2 : 1);   // 野窟头目落得薄；狂化镇守双份再翻倍
    fx({ item: 'relic_shard:' + bs });
    run.relics += bs;
    await say(dn.bossOutro);
    return true;
  }
  return true;
}

/* 下探结算：登记次数与最近一程（含此行窟图），首通发重赏；本窟最好战绩取各维度历史最优。
 * 挑战榜：打穿镇守的完整行程，另记「最快到底」（最少交锋回合）与「最少药耗」两项纪录。 */
function dungeonSettle(dn, run, attempt) {
  S.dgnRuns[dn.id] = attempt;
  S.lastRun = { dn: dn.id, deepest: run.deepest, cleared: run.cleared, boss: run.boss, day: timeDay(), plan: run.plan };
  const best = (S.dgnBest = S.dgnBest || {})[dn.id] || { deepest: 0, cleared: 0, boss: false };
  const record = run.deepest > best.deepest || run.cleared > best.cleared || (run.boss && !best.boss);
  S.dgnBest[dn.id] = {
    deepest: Math.max(best.deepest, run.deepest),
    cleared: Math.max(best.cleared, run.cleared),
    boss: best.boss || run.boss,
  };
  const boardParts = [];
  if (run.boss) {   // 只有打穿镇守的完整行程入榜——半途而废的不算数
    const b = S.dgnBest[dn.id];
    const rNew = typeof b.rounds !== 'number' || run.rounds < b.rounds;
    const pNew = typeof b.potions !== 'number' || run.potions < b.potions;
    if (rNew) { b.rounds = run.rounds; boardParts.push('最快到底 ' + run.rounds + ' 回合'); }
    if (pNew) { b.potions = run.potions; boardParts.push('最少药耗 ' + run.potions + ' 瓶'); }
  }
  if (run.boss && !S.flags['dgn_' + dn.id]) {
    setFlag('dgn_' + dn.id);
    fx(dn.firstClear);
    logLine('✦ 首次' + (dn.size === 'small' ? '探明' : '踏平') + '「' + dn.name + '」——' + (dn.firstClearNote || ''), 'sys');
  }
  showToast('下探结算：最深处第 ' + run.deepest + ' 层' + (run.boss ? ' · 已讨镇守' : '') + (record ? '（新纪录）' : ''));
  if (record) logLine('✦ 本窟战绩更新：最深第 ' + S.dgnBest[dn.id].deepest + ' 层 · 单趟清剿 ' + S.dgnBest[dn.id].cleared + ' 室' + (S.dgnBest[dn.id].boss ? ' · 镇守已讨' : ''), 'sys');
  if (boardParts.length) logLine('📋 挑战榜更新：' + dn.name + '——' + boardParts.join(' · '), 'sys');
  updateHUD(); updateSidebar();
}

/* 掘客挑战榜：全窟战绩一览——各窟最深足迹与打穿镇的最好成绩 */
function openDungeonBoard() {
  const rows = Object.values(DUNGEONS).map(dn => {
    const b = (S.dgnBest || {})[dn.id];
    const tag = dn.size === 'small' ? '野窟' : '正窟';
    if (!b) return `<div class="board-row"><span class="bd-name">【${tag}】${dn.name}</span><span class="bd-empty">足迹未至</span></div>`;
    return `<div class="board-row"><span class="bd-name">【${tag}】${dn.name}</span>
      <span class="bd-rec">最深 <b>${b.deepest}</b> 层 · 清剿 <b>${b.cleared}</b> 室${b.boss ? ' · 镇守已讨' : ''}${typeof b.rounds === 'number' ? ` · 最快 <b>${b.rounds}</b> 回合` : ''}${typeof b.potions === 'number' ? ` · 药耗 <b>${b.potions}</b> 瓶` : ''}</span></div>`;
  }).join('');
  const done = Object.values(S.dgnBest || {}).filter(b => b.boss).length;
  openModal(`<h2 class="lore-title">📋 掘客挑战榜</h2>
    <p class="panel-note">「下窟的两条硬规矩：一，脚下要快——回合就是火把，火把就是命；二，药要省着灌——靠瓶子走到底的，不算本事。」</p>
    <p class="panel-note">已打穿镇守 ${done} / ${Object.keys(DUNGEONS).length} 窟。只有打穿镇守的完整行程入榜。</p>
    <div class="board-list">${rows}</div>`, [{ text: '收起榜单', primary: true }]);
}

async function dungeonRun(dnId) {
  const dn = DUNGEONS[dnId];
  if (!dn || !dn.gate(S)) return;
  logLine('—— ' + (dn.size === 'small' ? '小副本' : '副本') + ' · ' + dn.name + ' ——', 'divider');
  await say(dn.intro);
  S.dgnRuns = S.dgnRuns || {};
  const best = (S.dgnBest || {})[dn.id];
  if (best) logLine('📌 本窟战绩：最深第 ' + best.deepest + ' 层 · 单趟清剿 ' + best.cleared + ' 室' + (best.boss ? ' · 镇守已讨（再讨便是狂化之姿，残片翻倍）' : '') + (typeof best.rounds === 'number' ? ` · 挑战榜：最快到底 ${best.rounds} 回合 · 最少药耗 ${best.potions} 瓶` : ''), 'sys');
  /* 下探前三选：行话先看一眼，再决定要不要下去 */
  while (true) {
    const pre = await choose([
      { text: '▼ 开始下探' },
      { text: '📋 翻看掘客挑战榜' },
      { text: '↩ 回身离开（今日不下探）' },
    ]);
    if (pre === 1) { openDungeonBoard(); continue; }
    if (pre === 2) { await say([dn.leaveText]); return; }
    break;
  }
  const attempt = (S.dgnRuns[dnId] || 0) + 1;
  DRNG = mulberry32(((timeDay() * 1000 + attempt * 37 + dnId.length * 7) >>> 0) || 1);
  const run = { floor: 0, deepest: 0, cleared: 0, relics: 0, boss: false, plan: {}, rounds: 0, potions: 0 };
  const startLoc = S.loc;
  try {
    RUNCTX = run;
    for (let f = 1; f <= dn.floors; f++) {
      run.floor = f; run.deepest = f;
      logLine('◈ 第 ' + f + ' 层 · ' + (dn.floorNames[f - 1] || ''), 'subdivider');
      await say([dn.floorText(f)]);
      const rooms = dungeonLayout(dn, f);
      run.plan[f] = rooms;
      dungeonMapPrint(dn, run);   // 每层开工先摊一面窟图：此行的路，一程一程画上去
      for (const room of rooms) {
        if (!await dungeonRoom(dn, run, room, startLoc)) {
          dungeonSettle(dn, run, attempt);
          return;
        }
      }
      saveGame();   // 每层落定即存档：中途合上页面，已到手的收获不丢
      if (f < dn.floors) {
        while (true) {
          const i = await choose([
            { text: '▼ 下行石阶：往更深处去' },
            { text: '▲ 带着收获回入口（结束本次下探）' },
            { text: '🗺 展开窟图，回看此行' },
          ]);
          if (i === 2) { dungeonMapPrint(dn, run); continue; }
          if (i === 1) { await say([dn.leaveText]); dungeonSettle(dn, run, attempt); return; }
          break;
        }
      }
    }
    await say(dn.clearText);
    dungeonMapPrint(dn, run);
    dungeonSettle(dn, run, attempt);
  } finally {
    RUNCTX = null;
    DRNG = Math.random;
  }
}

/* ================= 结局 ================= */
async function ending(id, name, en, paras) {
  setFlag('gameClear');
  S.lastEnding = id;   // 记录最近一次终局（终章王座回访文案用）
  quest('q_done');
  await say(paras);
  logLine(`—— 「${name}」 ${en} ——`, 'endbanner');
  localStorage.setItem(CLEAR_KEY, '1');   // 通关印记：标题界面解锁「承启新周目」
  const isNew = addEnding(id);
  logLine(`冒险者：${S.name} ｜ 等级：Lv.${S.level} ｜ 金币：${S.gold} ｜ 声望：${S.rep} ｜ 侵蚀：${S.corruption}`, 'sys');
  logLine(`结局收集：${getEndings().length} / ${ENDINGS.length}${isNew ? '　✦ 新结局解锁！' : ''}`, 'sys');
  saveGame();
  openModal(`<h2 class="lore-title">— ${name} —</h2>
    <p class="panel-note" style="text-align:center;letter-spacing:3px;">${en}</p>
    <p style="text-align:center;">结局收集 ${getEndings().length} / ${ENDINGS.length}${isNew ? '　✦ 新结局！' : ''}</p>`, [
    { text: '留在艾尔多兰，继续行走', fn: () => { showToast('你可以继续在世界中行走'); } },
    { text: '回到标题', primary: true, fn: () => { saveGame(); showTitle(); } },
  ]);
}

/* 章节收尾：录入结局收集并打出收尾横幅，但不结束冒险——剧情随即接续下一部 */
async function chapterEnd(id, name, en, paras) {
  await say(paras);
  logLine(`—— 「${name}」 ${en} ——`, 'endbanner');
  addEnding(id);
  showToast(`✦ 章节收尾「${name}」已收录（结局收集 ${getEndings().length}/${ENDINGS.length}）`);
  logLine(`结局收集：${getEndings().length} / ${ENDINGS.length}`, 'sys');
}

/* ================= 行旅见闻录（图鉴） ================= */
function openDex() {
  const dex = getDex();
  const ids = Object.keys(ENEMIES);
  const seenN = ids.filter(id => dex[id]).length;
  const killN = ids.reduce((n, id) => n + ((dex[id] && dex[id].killed) || 0), 0);
  const rows = ids.map(id => {
    const en = ENEMIES[id], d = dex[id];
    if (!d) return `<div class="dex-row unseen"><img src="${en.char}" alt=""><div class="dex-info"><div class="dex-name">？？？</div><div class="dex-lore">尚未遭遇——行路上的事，谁也说不准。</div></div></div>`;
    return `<div class="dex-row"><img src="${en.char}" alt=""><div class="dex-info"><div class="dex-name">${en.name}<span class="dex-cnt">遇见 ${d.seen} · 击杀 ${d.killed || 0}${d.where ? ' · 初遇于' + d.where : ''}</span></div><div class="dex-lore">${en.lore || ''}</div></div></div>`;
  }).join('');
  openModal(`<h2 class="lore-title">📖 行旅见闻录</h2>
    <p class="panel-note">已见 ${seenN} / ${ids.length} 种 · 累计击杀 ${killN}。每一条见闻，都是行路人亲笔记下的。册子跨周目相传，不会随存档消散。</p>
    <div class="dex-list">${rows}</div>`, [{ text: '合上册子', primary: true }], 'dex-box');
}

/* ================= 界面切换 ================= */
function showTitle() {
  mode = 'title';
  $('#game-screen').classList.add('hidden');
  $('#game-screen').classList.remove('side-open');
  $('#title-screen').classList.remove('hidden');
  refreshTitle();
}

function startNewGame(name, opts = {}) {
  S = defaultState();
  if (name) S.name = name;
  /* 承启新周目：收下的结局化作「铭记之资」，随行囊带进新的旅程 */
  const n = getEndings().length;
  let bigs = 0;
  if (opts.inherit && n > 0) {
    S.gold += 8 * n;
    bigs = Math.floor(n / 3);
    if (bigs > 0) S.items.potion_big = (S.items.potion_big || 0) + bigs;
    if (n >= ENDINGS.length) {   // 全收集：旧旅者的灯，还亮着
      S.items.miner_lamp = 1;
      S.equip.accessory = 'miner_lamp';
    }
  }
  if (opts.echo) {   // 侵蚀回响：高难度周目——黑石从第一步就开始搏动
    S.echo = true;
    S.corruption = 1;
  }
  C = null; lastCh = ''; lastSub = '';
  $('#log').innerHTML = '';
  $('#game-screen').classList.remove('side-open');
  $('#title-screen').classList.add('hidden');
  $('#game-screen').classList.remove('hidden');
  mode = 'explore';
  S.visits.grayridge_gate = 1;
  enterLoc('grayridge_gate', { first: true });
  updateHUD(); updateSidebar();   // 新周目开局即刷新：侵蚀回响的 🌑 名号当场亮出
  if (opts.inherit && n > 0) {
    logLine(`✦ 承启新周目——前一个周目收下的 ${n} 个结局化作铭记之资：金币 +${8 * n}${bigs ? `，大生命药水 +${bigs}` : ''}${n >= ENDINGS.length ? '，先代旅者的风灯还亮着（已戴上）' : ''}。`, 'sys');
  }
  if (S.echo) {
    logLine('🌑 侵蚀回响——同一个故事，更深的一层黑：敌人生命 +15%、攻击 +1；胜仗的经验与金币 +25%。行囊深处的黑石，从第一步就开始搏动（侵蚀 +1）。', 'sys');
  }
  saveGame();
}

function continueGame() {
  const d = loadGame();
  if (!d) { showToast('没有找到存档', true); return; }
  S = Object.assign(defaultState(), d);
  S.boons = Object.assign({ vit: 0, spi: 0, atk: 0, partyHp: 0, partySp: 0 }, S.boons || {});
  ensureTeam();                     // 旧存档迁移：按已入队旗帜补建同伴战斗单位
  if (S.flags.gameClear && !S.flags.part2) {   // 旧版通关存档迁移：第二部收尾视作已录，接续第三部
    S.flags.part2 = true;
    S.quest = 'q_tide';
  }
  C = null; lastCh = ''; lastSub = '';
  $('#log').innerHTML = '';
  $('#game-screen').classList.remove('side-open');
  $('#title-screen').classList.add('hidden');
  $('#game-screen').classList.remove('hidden');
  mode = 'explore';
  logLine('—— 冒险继续 ——', 'divider');
  enterLoc(S.loc || 'grayridge_gate', { first: false, respawn: true });
}

function refreshTitle() {
  $('#btn-continue').classList.toggle('hidden', !hasSave());
  $('#btn-ngplus').classList.toggle('hidden', !hasCleared());
  const list = getEndings();
  const dex = getDex();
  const seenN = Object.keys(dex).length;
  const badges = [];
  if (list.length) {
    const parts = ENDINGS.map(e => list.includes(e.id) ? e.icon : '？');
    badges.push(`结局收集 ${list.length} / ${ENDINGS.length}　${parts.join(' ')}`);
  }
  if (seenN) badges.push(`见闻录 ${seenN} / ${Object.keys(ENEMIES).length}`);
  $('#ending-badges').textContent = badges.join('　·　');
}

/* ================= 设定集 ================= */
function openLore() {
  openModal($('#tpl-lore').innerHTML, [{ text: '合上书卷', primary: true }]);
}

/* ================= 承启新周目 ================= */
function hasCleared() { return !!localStorage.getItem(CLEAR_KEY); }

function askNameThen(cb, prefill) {
  openModal(`<h2 class="lore-title">刻下你的名字</h2>
    <div class="name-row"><input id="name-input" maxlength="10" placeholder="为自己的传奇命名……" value="${prefill || ''}" autocomplete="off"></div>`, [
    { text: '启 程', primary: true, fn: () => {
      const v = $('#name-input') ? $('#name-input').value.trim() : '';
      cb(v || '无名旅者');
    } },
  ]);
  setTimeout(() => { const el = $('#name-input'); if (el) el.focus(); }, 50);
}

function promptNgPlus() {
  const n = getEndings().length;
  const bigs = Math.floor(n / 3);
  const d = loadGame();
  openModal(`<h2 class="lore-title">🌑 承启新周目</h2>
    <p>上一个周目的收束，会化作下一段旅程的行囊。</p>
    <ul class="ng-list">
      <li><b>铭记之资</b>——以结局收集 ${n} / ${ENDINGS.length} 计：启程金币 +${8 * n}${bigs ? `，大生命药水 +${bigs}` : ''}。</li>
      ${n >= ENDINGS.length ? '<li><b>先代旅者的风灯</b>——全结局收集者，开局即携「老矿工的风灯」并戴上：黑处藏的东西，从头就看得见。</li>' : ''}
      <li>见闻录与结局收集照旧累积，不随存档消散。</li>
    </ul>
    <p class="panel-note">「<b>侵蚀回响</b>」——同一个故事，更深的一层黑：敌人生命 +15%、攻击 +1；胜仗的经验与金币 +25%；行囊深处的黑石从第一步就开始搏动（开局侵蚀 +1）。</p>`, [
    { text: '⚔ 平稳周目 · 继承启程', primary: true, fn: () => askNameThen(v => startNewGame(v, { inherit: true }), d && d.name) },
    { text: '🌑 侵蚀回响 · 继承启程', fn: () => askNameThen(v => startNewGame(v, { inherit: true, echo: true }), d && d.name) },
    { text: '暂不启程' },
  ]);
}

/* ================= 世界地图总览 =================
 * 按章节/小节列出全部地点：去过的点亮（可点选），没去的以雾（？？？）遮蔽。
 * 点选任一去过的地点，沿出口图 BFS 画出「从脚下到那里」的逐步路线；
 * 未点选时，面板常显脚下的周边去路。 */
function mapRouteSteps(fromId, toId) {
  if (!WORLD[fromId] || !WORLD[toId]) return null;
  if (fromId === toId) return [];
  const prev = new Map([[fromId, null]]);
  const queue = [fromId];
  while (queue.length) {
    const cur = queue.shift();
    for (const [d, ex] of exitsOf(WORLD[cur])) {
      if (!WORLD[ex.to] || prev.has(ex.to)) continue;
      prev.set(ex.to, { from: cur, dir: d, label: ex.label, to: ex.to });
      if (ex.to === toId) {
        const steps = [];
        for (let s = toId; prev.get(s); s = prev.get(s).from) steps.unshift(prev.get(s));
        return steps;
      }
      queue.push(ex.to);
    }
  }
  return null;
}

function clearRouteMarks() {
  document.querySelectorAll('#modal-content .map-loc.on-route').forEach(el => el.classList.remove('on-route'));
}

/* 出口 label 与目的地名常互为简写（如「黑鸦旅店」→「黑鸦旅店·大堂」），去重免得连读拗口 */
const _flatName = t => String(t).replace(/[·\s]/g, '');
const _dupName = (a, b) => a && b && (_flatName(a).includes(_flatName(b)) || _flatName(b).includes(_flatName(a)));
/* label 自带方位前缀（如「北 · 官道」）时不再叠加 DIRS 箭头，免得「↑ 北 北 · 官道」 */
const _dirText = (d, label) => {
  const dir = DIRS[d] || '▸';
  const word = dir.split(' ')[1];
  return word && _flatName(label).startsWith(word) ? label : dir + ' ' + label;
};

function showMapNearby() {
  const box = $('#map-route');
  if (!box) return;
  clearRouteMarks();
  const loc = WORLD[S.loc];
  if (!loc) return;
  const nears = exitsOf(loc).map(([d, ex]) => {
    const ok = !ex.req || ex.req(S);
    const dest = WORLD[ex.to];
    const txt = dest && _dupName(ex.label, dest.name) ? dest.name : ex.label + (dest ? ' · ' + dest.name : '');
    return `<span class="map-near${ok ? '' : ' locked'}">${_dirText(d, txt)}${ok ? '' : ' 🔒'}</span>`;
  }).join('');
  box.innerHTML = `<div class="map-route-head">📍 此处 · <b>${loc.name}</b><small>点任一去过的地名，图上替你画路</small></div>`
    + `<div class="map-nears">${nears || '<span class="map-near locked">四下无路——跟着剧情走吧</span>'}</div>`;
}

function showMapRoute(targetId) {
  const box = $('#map-route');
  if (!box || !WORLD[targetId]) return;
  clearRouteMarks();
  const steps = mapRouteSteps(S.loc, targetId);
  if (!steps) {
    box.innerHTML = `<div class="map-route-head">🧭 前往 <b>${WORLD[targetId].name}</b></div>`
      + '<div class="map-route-none">图上没有连着的路——那里要随剧情与脚力自己走到。</div>';
    return;
  }
  const chips = {};
  document.querySelectorAll('#modal-content .map-loc[data-loc]').forEach(el => { chips[el.dataset.loc] = el; });
  let html = `<div class="map-route-head">🧭 前往 <b>${WORLD[targetId].name}</b> · 全程约 ${steps.length} 程</div><ol class="map-route-steps">`;
  steps.forEach((st, i) => {
    const ex = (WORLD[st.from].exits || {})[st.dir];
    const locked = ex && ex.req && !ex.req(S);
    const seenName = (S.visits[st.to] || 0) > 0 ? WORLD[st.to].name : '？？？';
    const via = seenName === '？？？' || !_dupName(st.label, seenName)
      ? st.label + ' → ' + seenName
      : seenName;
    html += `<li class="map-route-step${locked ? ' locked' : ''}"><span class="no">${i + 1}</span>`
      + `<span class="way">${_dirText(st.dir, via)}`
      + (locked ? '<small>🔒 此刻未通 · 先推进剧情</small>' : '') + '</span></li>';
    if (chips[st.to]) chips[st.to].classList.add('on-route');
  });
  box.innerHTML = html + '</ol>';
}

function openMap() {
  if (!S) return;
  const chapters = [];
  const byCh = {};
  for (const [id, loc] of Object.entries(WORLD)) {
    const ch = loc.ch || '未知之地';
    if (!byCh[ch]) { byCh[ch] = {}; chapters.push(ch); }
    const sub = loc.sub || '';
    (byCh[ch][sub] = byCh[ch][sub] || []).push({ id, name: loc.name });
  }
  let visited = 0, total = 0;
  let html = '<h2 class="lore-title">🗺 艾尔多兰 · 行记图</h2>';
  for (const ch of chapters) {
    html += `<h3 class="map-ch">${ch}</h3>`;
    for (const [sub, locs] of Object.entries(byCh[ch])) {
      if (sub) html += `<div class="map-sub">◈ ${sub}</div>`;
      html += '<div class="map-locs">';
      for (const l of locs) {
        total++;
        const seen = (S.visits[l.id] || 0) > 0;
        if (seen) visited++;
        html += seen
          ? `<span class="map-loc link${l.id === S.loc ? ' current' : ''}" data-loc="${l.id}">${l.id === S.loc ? '📍 ' : ''}${l.name}</span>`
          : '<span class="map-loc unknown">？？？</span>';
      }
      html += '</div>';
    }
  }
  html += `<p class="panel-note">已踏足 ${visited} / ${total} 处。地图只点亮你走过的路——离群的村道、塌檐的地窖、雾里的旧祠，总有你没去过的角落。</p>`;
  // 路线面板置于内容末尾：配合 sticky bottom 吸附在弹层可视底部，滚动地名列表时也始终可见
  html += '<div id="map-route" class="map-route"></div>';
  openModal(html, [{ text: '合上地图', primary: true }]);
  showMapNearby();
}

/* ================= 提示 ================= */
function showToast(text, bad) {
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : '');
  t.textContent = text;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

/* ================= 剧情自检 ================= */
function validateWorld() {
  const missing = new Set();
  for (const [id, loc] of Object.entries(WORLD)) {
    for (const [d, ex] of exitsOf(loc)) if (!WORLD[ex.to]) missing.add(`${id} -${d}-> ${ex.to}`);
    (loc.actions || []).forEach(() => {});
  }
  for (const en of Object.values(ENEMIES)) if (en.char === undefined) missing.add('敌人缺立绘');
  if (missing.size) console.warn('[世界自检] 缺失：', [...missing]);
  else console.info('[世界自检] 地点与去路完整 ✔');
}

/* ================= 初始化 ================= */
function init() {
  validateWorld();
  $('#btn-new').addEventListener('click', () => {
    const doNew = () => askNameThen(v => startNewGame(v));
    if (hasSave()) {
      openModal('开始新冒险将覆盖上一次的进度。<br>确定要启程吗？', [
        { text: '确定启程', primary: true, fn: doNew },
        { text: '取消' },
      ]);
    } else doNew();
  });
  $('#btn-continue').addEventListener('click', continueGame);
  $('#btn-ngplus').addEventListener('click', promptNgPlus);
  $('#btn-lore').addEventListener('click', openLore);
  $('#btn-lore2').addEventListener('click', openLore);
  $('#btn-dex').addEventListener('click', openDex);
  $('#btn-dex2').addEventListener('click', openDex);
  $('#btn-save').addEventListener('click', () => { saveGame(); showToast('进度已保存'); });
  $('#btn-title').addEventListener('click', () => {
    if (busy || C) { showToast('事件进行中，暂不能离开', true); return; }
    saveGame(); showTitle();
  });
  $('#btn-bag').addEventListener('click', openBag);
  $('#btn-skills').addEventListener('click', openSkills);
  $('#btn-char').addEventListener('click', openChar);
  $('#btn-map').addEventListener('click', openMap);
  // 移动端：状态侧栏以抽屉呈现（≤900px 时 CSS 生效），桌面端按钮本身隐藏
  const sideToggle = on => $('#game-screen').classList[on === false ? 'remove' : 'toggle']('side-open');
  $('#btn-status').addEventListener('click', () => sideToggle());
  $('#btn-side-close').addEventListener('click', () => sideToggle(false));
  $('#side-mask').addEventListener('click', () => sideToggle(false));
  $('#modal-root').addEventListener('click', e => { if (e.target.id === 'modal-root') closeModal(); });
  // 地图点选：去过的地点 chip → 画出脚下到那儿的路线（再点脚下一处还原周边去路）
  $('#modal-content').addEventListener('click', e => {
    const chip = e.target.closest('.map-loc[data-loc]');
    if (!chip || !S) return;
    if (chip.dataset.loc === S.loc) showMapNearby();
    else showMapRoute(chip.dataset.loc);
  });

  // 快捷键：B 背包 / K 技能 / C 角色 / M 地图 / D 见闻录 / Esc 关闭 / 空格跳过打字
  window.addEventListener('keydown', e => {
    if (mode === 'title') return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT') return;
    if (e.key === 'Escape') { closeModal(); return; }
    if ($('#modal-root').classList.contains('hidden')) {
      const k = e.key.toLowerCase();
      if (k === 'b') openBag();
      else if (k === 'k') openSkills();
      else if (k === 'c') openChar();
      else if (k === 'm') openMap();
      else if (k === 'd') openDex();
    }
    if ((e.key === ' ' || e.key === 'Enter') && typing) { typeSkip = true; e.preventDefault(); }
  });

  showTitle();
}

document.addEventListener('DOMContentLoaded', init);
