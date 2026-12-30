/**
 * headless-test.js — 无头模拟测试
 * 验证：初始状态 / 地图随机 / 放火范围 / 火焰蔓延 / 断连机制 /
 *       母体连接共享 / 生长速度 / 时限选项 / 胜负判定 / 学习效果
 *
 * 运行： node tools/headless-test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const base = path.join(__dirname, '..', 'js');
const sandbox = {
  console, Math, Date, JSON, Map, Set,
  Float64Array, Float32Array, Int16Array, Int32Array, Uint8Array, Uint8ClampedArray,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
for (const f of ['config.js', 'brain.js', 'world.js', 'agent.js', 'sim.js']) {
  vm.runInContext(fs.readFileSync(path.join(base, f), 'utf8'), sandbox, { filename: f });
}
const FG = sandbox.FG;
const CFG = FG.CFG;

function makeSim(seed) {
  return new FG.Sim(CFG, seed || 12345);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log('  ✓ ' + msg);
}

/* ================= 测试 1：初始状态 ================= */
function testInitialState() {
  console.log('\n=== 测试 1：初始状态（无预扩张、近圆、未碰水） ===');
  const sim = makeSim(1);
  const w = sim.world;
  const m = w.mothers[0];

  console.log(`  母体位置: (${m.x},${m.y})`);
  console.log(`  初始菌落格数: ${sim.fungusCount}`);

  const dists = [];
  let waterTouch = 0;
  for (let i = 0; i < w.n; i++) {
    if (w.type[i] !== FG.T.FUNGUS) continue;
    const x = i % w.cols, y = (i / w.cols) | 0;
    dists.push(Math.hypot(x - m.x, y - m.y));
    for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
      const nx = x + dx, ny = y + dy;
      if (!w.inBounds(nx, ny)) continue;
      if (w.type[w.idx(nx, ny)] === FG.T.WATER) waterTouch++;
    }
  }
  /* 外轮廓半径：各方向上最远的菌格距离（应为圆形各方向半径都接近） */
  const dirRadius = [0, 0, 0, 0];
  for (let i = 0; i < w.n; i++) {
    if (w.type[i] !== FG.T.FUNGUS) continue;
    const x = i % w.cols, y = (i / w.cols) | 0;
    const dx = x - m.x, dy = y - m.y;
    if (Math.abs(dx) >= Math.abs(dy)) dirRadius[dx > 0 ? 3 : 2] = Math.max(dirRadius[dx > 0 ? 3 : 2], Math.abs(dx));
    else dirRadius[dy > 0 ? 1 : 0] = Math.max(dirRadius[dy > 0 ? 1 : 0], Math.abs(dy));
  }
  const maxD = Math.max(...dists);
  const minDir = Math.min(...dirRadius), maxDir = Math.max(...dirRadius);
  console.log(`  菌落各方向外轮廓半径: ${dirRadius.join(' / ')}`);
  console.log(`  最远格距离: ${maxD.toFixed(1)}`);
  console.log(`  接触水的菌格数: ${waterTouch}`);

  assert(CFG.PRE_EXPAND_PULSES === 0, 'PRE_EXPAND_PULSES = 0（禁止开局预扩张）');
  assert(maxD <= CFG.INIT_RADIUS + 1.5, `菌落半径不超限（无长尾巴，max=${maxD.toFixed(1)}）`);
  assert(maxDir - minDir <= 2, `菌落近似圆形（各方向半径差 ≤ 2，实际 ${maxDir - minDir}）`);
  assert(waterTouch === 0, '初始菌落未接触水');
  assert(sim.fungusCount < 200, `初始菌落规模合理（${sim.fungusCount} 格）`);
}

/* ================= 测试 2：地图随机性 ================= */
function testMapRandom() {
  console.log('\n=== 测试 2：重新开始地图随机 ===');
  const sim = makeSim(2);
  const first = {
    mother: { ...sim.world.mothers[0] },
    water: Array.from(sim.world.type).filter(t => t === FG.T.WATER).length,
    wood: Array.from(sim.world.type).filter(t => t === FG.T.WOOD).length,
  };
  sim.reset();
  const second = {
    mother: { ...sim.world.mothers[0] },
    water: Array.from(sim.world.type).filter(t => t === FG.T.WATER).length,
    wood: Array.from(sim.world.type).filter(t => t === FG.T.WOOD).length,
  };
  console.log(`  母体: (${first.mother.x},${first.mother.y}) → (${second.mother.x},${second.mother.y})`);
  console.log(`  水格: ${first.water} → ${second.water} | 木格: ${first.wood} → ${second.wood}`);
  assert(first.mother.x !== second.mother.x || first.mother.y !== second.mother.y, '母体位置随机变化');
  assert(first.water !== second.water || first.wood !== second.wood, '水/木分布随机变化');
}

/* ================= 测试 3：放火范围规则 ================= */
function testFireRange() {
  console.log('\n=== 测试 3：放火范围（母体保护圈） ===');
  const sim = makeSim(3);
  const w = sim.world;
  const m = w.mothers[0];

  const r0 = sim.placeFire(m.x, m.y);
  console.log(`  母体格放火: ${r0.ok ? '允许' : '拒绝'}（${r0.reason || ''}）`);
  assert(!r0.ok, '母体格禁止放火');

  let insideRejected = 0, insideTried = 0;
  let wrongReason = 0;
  const R = CFG.MOTHER_SAFE_RADIUS;
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      if (d === 0) continue;
      const nx = m.x + dx, ny = m.y + dy;
      if (!w.inBounds(nx, ny)) continue;
      insideTried++;
      sim.fireStock = 3;              // 每次重置，避免因库存不足而"假通过"
      const r = sim.placeFire(nx, ny);
      if (!r.ok) {
        insideRejected++;
        /* 拒绝原因必须是保护圈，而不是库存/其他 */
        if (!String(r.reason || '').includes('保护范围')) wrongReason++;
      }
    }
  }
  console.log(`  保护圈内尝试 ${insideTried} 次，拒绝 ${insideRejected} 次（半径 ${R} 格）`);
  assert(insideRejected === insideTried, `母体 ${R} 格保护圈内全部拒绝放火`);
  assert(wrongReason === 0, '拒绝原因均为「母体保护范围」（无其他干扰）');
  console.log(`  拒绝提示示例: ${sim.placeFire(m.x + 1, m.y).reason}`);

  /* 保护圈外一格必须允许放火 */
  let outsideOk = false;
  for (let dy = -14; dy <= 14 && !outsideOk; dy++) {
    for (let dx = -14; dx <= 14 && !outsideOk; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      if (d <= R || d > R + 6) continue;
      const nx = m.x + dx, ny = m.y + dy;
      if (!w.inBounds(nx, ny)) continue;
      sim.fireStock = 3;
      if (sim.placeFire(nx, ny).ok) outsideOk = true;
    }
  }
  console.log(`  保护圈外放火: ${outsideOk ? '允许' : '拒绝'}`);
  assert(outsideOk, '保护圈外允许放火');

  const stockBefore = sim.fireStock;
  sim.placeFire(m.x, m.y);
  assert(sim.fireStock === stockBefore, '被拒绝的放火不扣火库存');
}

/* ================= 测试 3B：火回复速度与倒计时 ================= */
function testFireRegen() {
  console.log('\n=== 测试 3B：火回复（每 1 秒 +1 / 上限 3 / 倒计时） ===');
  const sim = makeSim(11);
  const c = CFG;

  assert(c.FIRE_REGEN === 1.0, `FIRE_REGEN = ${c.FIRE_REGEN} 秒`);
  assert(c.FIRE_STOCK_MAX === 3, `火库存上限 = ${c.FIRE_STOCK_MAX}`);

  /* 初始满库存 → 倒计时为 0 */
  console.log(`  初始库存 ${sim.fireStock}，倒计时 ${sim.fireRegenLeft.toFixed(2)}s`);
  assert(sim.fireStock === 3, '初始火库存满（3）');
  assert(sim.fireRegenLeft === 0, '存满时倒计时为 0');

  /* 放掉一个 → 倒计时应从 1.00s 开始往下减 */
  sim.fireStock = 2;
  sim.fireCd = 0;
  console.log(`  库存 2 时倒计时: ${sim.fireRegenLeft.toFixed(2)}s（应为 1.00）`);
  assert(Math.abs(sim.fireRegenLeft - 1.0) < 1e-6, '库存未满时倒计时从 1.00s 起算');

  sim.fireCd = 0.5;
  console.log(`  经过 0.5s 后倒计时: ${sim.fireRegenLeft.toFixed(2)}s（应为 0.50）`);
  assert(Math.abs(sim.fireRegenLeft - 0.5) < 1e-6, '倒计时随时间递减');

  /* 推进 1 秒 → 库存 +1，倒计时刷新回 1.00 */
  sim.updateFireStock(1.0);
  console.log(`  推进 1.0s 后：库存 ${sim.fireStock}，倒计时 ${sim.fireRegenLeft.toFixed(2)}s`);
  assert(sim.fireStock === 3, '1 秒回复 1 个火（2 → 3）');
  assert(sim.fireRegenLeft === 0, '补满后倒计时归零');

  /* 存满时继续推进不会超过上限 */
  sim.updateFireStock(5.0);
  assert(sim.fireStock === 3, '库存不超过上限 3');
  assert(sim.fireRegenLeft === 0, '存满时倒计时保持 0');

  /* 连续回复：每次 +1，每 1 秒一个 */
  sim.fireStock = 0;
  sim.fireCd = 0;
  const marks = [];
  for (let k = 0; k < 30; k++) {
    sim.updateFireStock(0.1);
    marks.push(sim.fireStock);
  }
  console.log(`  从空库存连续回复 3 秒：${marks.join(',')}`);
  assert(sim.fireStock === 3, '3 秒内从空回复到满（3）');
  assert(sim.fireRegenLeft === 0, '再次补满后倒计时归零');
}

/* ================= 测试 4：火焰蔓延 ================= */
function testFireSpread() {
  console.log('\n=== 测试 4：火焰蔓延（33.33% / 伤害递减 / 最多 3 代） ===');
  const sim = makeSim(4);
  const w = sim.world;
  const m = w.mothers[0];

  const chain = [];
  /* 在离母体 12 格外的空旷处铺一段直线菌体链 */
  let placed = false;
  for (const [vx, vy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
    for (let start = 12; start <= 20 && !placed; start++) {
      chain.length = 0;
      for (let k = 0; k < 6; k++) {
        const x = m.x + vx * (start + k), y = m.y + vy * (start + k);
        if (!w.inBounds(x, y)) break;
        const i = w.idx(x, y);
        if (w.type[i] !== FG.T.EMPTY) break;
        w.type[i] = FG.T.FUNGUS;
        w.hp[i] = CFG.FUNGUS_HP;
        chain.push(i);
      }
      if (chain.length >= 4) { placed = true; break; }
      for (const i of chain) { w.type[i] = FG.T.EMPTY; w.hp[i] = 0; }
    }
    if (placed) break;
  }
  console.log(`  铺设菌体链: ${chain.length} 格`);
  assert(chain.length >= 4, '菌体链铺设成功');

  const genCount = [0, 0, 0, 0, 0];
  for (let r = 0; r < 300; r++) {
    const i = chain[0];
    w.burning[i] = 0;
    sim.ignite(i, 0);
    for (const c of chain) {
      const g = w.burnGen[c];
      if (g <= 4) genCount[g]++;
    }
    for (const c of chain) { w.burning[c] = 0; w.burnGen[c] = 0; }
  }
  console.log(`  蔓延代数分布: gen0=${genCount[0]} gen1=${genCount[1]} gen2=${genCount[2]} gen3=${genCount[3]} gen4+=${genCount[4]}`);
  assert(genCount[1] > 0, '存在 1 代蔓延');
  assert(genCount[4] === 0, '蔓延不超过 3 代（无 gen4+）');

  const idx = chain[0];
  const measure = (gen) => {
    w.burning[idx] = 1; w.burnGen[idx] = gen; w.burnAge[idx] = 0; w.burnAcc[idx] = 0;
    const hp = w.hp[idx];
    w.burnAcc[idx] = CFG.BURN_TICK;
    sim.updateBurning(0.0001);
    return hp - w.hp[idx];
  };
  const d0 = measure(0), d1 = measure(1), d3 = measure(3);
  console.log(`  每次扣血: gen0=${d0.toFixed(3)} gen1=${d1.toFixed(3)} gen3=${d3.toFixed(3)}`);
  assert(Math.abs(d0 - 1) < 0.01, 'gen0 伤害 = 1');
  assert(Math.abs(d1 - 0.5) < 0.01, 'gen1 伤害 = 1/2');
  assert(Math.abs(d3 - 0.125) < 0.01, 'gen3 伤害 = 1/8（封顶）');

  /* 着火瞬间不扣血 */
  const sim2 = makeSim(4);
  const w2 = sim2.world;
  const m2 = w2.mothers[0];
  /* 找一块保护圈外的空地，把菌体放上去，再在旁放火 */
  let target = -1, fireAt = -1;
  for (let radius = 10; radius <= 30 && target < 0; radius += 1) {
    for (const [vx, vy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
      const x = m2.x + vx * radius, y = m2.y + vy * radius;
      const fx = m2.x + vx * (radius + 1), fy = m2.y + vy * (radius + 1);
      if (!w2.inBounds(x, y) || !w2.inBounds(fx, fy)) continue;
      const ti = w2.idx(x, y), fi = w2.idx(fx, fy);
      if (w2.type[ti] !== FG.T.EMPTY || w2.type[fi] !== FG.T.EMPTY) continue;
      target = ti; fireAt = fi;
      break;
    }
  }
  if (target < 0) {
    console.log('  (跳过着火瞬间检测：找不到合适的空地)');
  } else {
    w2.type[target] = FG.T.FUNGUS;
    w2.hp[target] = CFG.FUNGUS_HP;
    const hpBefore = w2.hp[target];
    sim2.fireStock = 3;
    const placed = sim2.placeFire(fireAt % w2.cols, (fireAt / w2.cols) | 0);
    console.log(`  放火结果: ${placed.ok ? '成功' : '失败 - ' + placed.reason}`);
    /* 只推进 1 帧（0.1s）—— 远未到 1.5s 的扣血时点，
       若此处血量已掉，说明是「着火瞬间扣血」的老逻辑 */
    sim2.step(CFG.TICK);
    console.log(`  点燃后 0.1s 血量: ${hpBefore} → ${w2.hp[target]}`);
    assert(w2.burning[target] === 1, '菌体进入燃烧状态');
    assert(w2.hp[target] === hpBefore, '着火瞬间不扣血（仅进入燃烧状态）');

    /* 继续推进，正常燃烧应在 1.5s 后开始扣血 */
    for (let k = 0; k < 20; k++) sim2.step(CFG.TICK);
    console.log(`  继续燃烧 2s 后血量: ${w2.hp[target]}`);
    assert(w2.hp[target] < hpBefore, '按 BURN_TICK 正常扣血');
  }
}

/* ================= 测试 5：断连机制 ================= */
function testDisconnect() {
  console.log('\n=== 测试 5：断连机制（靠拢 / 消亡 / 新母体） ===');
  const sim = makeSim(5);
  const w = sim.world;
  const m = w.mothers[0];

  /* 找一块 3×3 的空地（离母体 20 格以上）来放断连菌块 */
  const block = [];
  for (let y = 1; y < w.rows - 1 && block.length < 9; y++) {
    for (let x = 1; x < w.cols - 1 && block.length < 9; x++) {
      if (Math.max(Math.abs(x - m.x), Math.abs(y - m.y)) < 20) continue;
      const cand = [];
      let ok = true;
      for (let dy = -1; dy <= 1 && ok; dy++) {
        for (let dx = -1; dx <= 1 && ok; dx++) {
          const i = w.idx(x + dx, y + dy);
          if (w.type[i] !== FG.T.EMPTY) ok = false;
          else cand.push(i);
        }
      }
      if (ok && cand.length === 9) { block.push(...cand); break; }
    }
  }
  for (const i of block) {
    w.type[i] = FG.T.FUNGUS;
    w.hp[i] = CFG.FUNGUS_HP;
  }
  console.log(`  制造断连菌块: ${block.length} 格`);
  assert(block.length === 9, '断连菌块已建立');

  sim.checkDisconnect();
  console.log(`  断连集合大小: ${sim.discCells.size}`);
  assert(sim.discCells.size >= 9, '断连菌格全部识别为断连（≥9 格）');

  const frontier = sim.collectFrontier();
  const inFrontier = block.filter(i => frontier.some(f =>
    f.x === (i % w.cols) && f.y === ((i / w.cols) | 0))).length;
  console.log(`  断连块出现在前沿候选中的格数: ${inFrontier}`);
  assert(inFrontier === 0, '断连菌格不作为扩张候选');

  w.ensureMotherDist();   // 距离场需刷新（菌体变化后标脏）
  /* 用块中心到母体的距离衡量「整体靠拢」 */
  const centerDist = (cells) => {
    const live = cells.filter(i => w.type[i] === FG.T.FUNGUS);
    if (!live.length) return Infinity;
    let sx = 0, sy = 0;
    for (const i of live) { sx += i % w.cols; sy += (i / w.cols) | 0; }
    const cx = sx / live.length, cy = sy / live.length;
    const m = w.mothers[0];
    return Math.max(Math.abs(cx - m.x), Math.abs(cy - m.y));
  };
  const beforeD = centerDist(block);
  const beforeCount = sim.discCells.size;
  sim.moveDisconnectedTowardMother();
  const afterD = centerDist(block);
  console.log(`  靠拢后：块中心距母体 ${beforeD.toFixed(1)} → ${afterD.toFixed(1)}，格数 ${beforeCount} → ${sim.discCells.size}`);
  assert(sim.discCells.size >= beforeCount - 1, '靠拢后格数基本不变');
  assert(afterD < beforeD, `断连块整体向母体靠近（${beforeD.toFixed(1)} → ${afterD.toFixed(1)}）`);

  sim.discTimer = CFG.DISCONNECT_REJOIN_WINDOW + 0.1;
  const hpBefore = block.filter(i => w.type[i] === FG.T.FUNGUS).map(i => w.hp[i]);
  sim.decayDisconnected();
  const hpAfter = block.filter(i => w.type[i] === FG.T.FUNGUS).map(i => w.hp[i]);
  console.log(`  消亡：血量 ${hpBefore.join(',')} → ${hpAfter.join(',')}`);
  assert(hpAfter.some((v, i) => v < hpBefore[i]), '断连块开始消亡（每秒扣 1 血）');

  /* 连续消亡直到血量归零 → 变空地 */
  for (let k = 0; k < 5; k++) sim.decayDisconnected();
  const aliveAfter = block.filter(i => w.type[i] === FG.T.FUNGUS).length;
  console.log(`  持续消亡后存活: ${aliveAfter}`);
  assert(aliveAfter < 9, '血量归零的菌格变为空地');

  /* 大块断连 → 诞生新母体 */
  const sim3 = makeSim(5);
  const w3 = sim3.world;
  const m3 = w3.mothers[0];
  /* 找一块 7×7 的空地（离母体 25 格以上）作为大断连块 */
  let big = [];
  const R = 4;   // 9×9 = 81 格
  for (let y = R; y < w3.rows - R && big.length < 81; y++) {
    for (let x = R; x < w3.cols - R && big.length < 81; x++) {
      if (Math.max(Math.abs(x - m3.x), Math.abs(y - m3.y)) < 25) continue;
      const cand = [];
      let ok = true;
      for (let dy = -R; dy <= R && ok; dy++) {
        for (let dx = -R; dx <= R && ok; dx++) {
          const i = w3.idx(x + dx, y + dy);
          if (w3.type[i] !== FG.T.EMPTY) ok = false;
          else cand.push(i);
        }
      }
      if (ok && cand.length === 81) { big = cand; break; }
    }
  }
  for (const i of big) {
    w3.type[i] = FG.T.FUNGUS;
    w3.hp[i] = CFG.FUNGUS_HP;
  }
  console.log(`  制造大断连块: ${big.length} 格 (> ${CFG.DISCONNECT_NEW_MOTHER_SIZE})`);
  assert(big.length > CFG.DISCONNECT_NEW_MOTHER_SIZE, '大断连块已建立');
  const mothersBefore = w3.mothers.length;
  sim3.spawnNewMother(new Set(big));
  console.log(`  母体数: ${mothersBefore} → ${w3.mothers.length}`);
  assert(w3.mothers.length === mothersBefore + 1, '断连块诞生了新母体');
  const newM = w3.mothers[w3.mothers.length - 1];
  assert(newM.hp === CFG.MOTHER_HP_NEW, `新母体血量 = ${CFG.MOTHER_HP_NEW}`);
  assert(newM.brain !== null, '新母体持有继承的 Brain（记忆 + Q 表快照）');
}

/* ================= 测试 6：母体连接与共享 ================= */
function testLink() {
  console.log('\n=== 测试 6：母体连接 / 共享知识 ===');
  const sim = makeSim(6);
  const w = sim.world;
  const m = w.mothers[0];

  const x2 = m.x + 6, y2 = m.y;
  if (!w.inBounds(x2, y2)) { console.log('  (跳过)'); return; }
  const i2 = w.idx(x2, y2);
  w.type[i2] = FG.T.EMPTY;
  const brain2 = new FG.Brain(CFG, w.n, sim.agent.stateCount);
  w.addMother(x2, y2, CFG.MOTHER_HP, brain2);
  for (let k = 1; k < 6; k++) {
    const i = w.idx(m.x + k, m.y);
    if (w.type[i] === FG.T.EMPTY) {
      w.type[i] = FG.T.FUNGUS;
      w.hp[i] = CFG.FUNGUS_HP;
    }
  }
  w.markDirty();

  sim.checkLink();
  console.log(`  连接激活: ${sim.linkActive}，连接处菌格: ${sim.linkCells.size}，倒计时 ${sim.linkTimer.toFixed(1)}s`);
  assert(sim.linkActive, '母体连接被检测到');
  assert(sim.linkCells.size > 0, '连接处菌格已标记');

  sim.linkTimer = 0.01;
  sim.checkLink();
  const shared = sim.sharedGroups.length > 0;
  console.log(`  已共享: ${shared}，母体血量 → ${w.mothers[0].hp}/${w.mothers[1].hp}`);
  assert(shared, '3 秒未清除 → 两母体共享');
  assert(w.mothers[0].hp === CFG.MOTHER_HP_SHARED, `共享后血量提升至 ${CFG.MOTHER_HP_SHARED}`);
  assert(w.mothers[0].brain === w.mothers[1].brain, '两母体共享同一个 Brain（视野与 Q 表互通）');

  const baseInterval = CFG.GROWTH_INTERVAL;
  const sharedInterval = sim.currentGrowthInterval();
  console.log(`  生长间隔: ${baseInterval} → ${sharedInterval.toFixed(4)}（${(baseInterval / sharedInterval).toFixed(2)}×）`);
  assert(Math.abs(baseInterval / sharedInterval - CFG.LINK_SHARED_GROWTH_MULT) < 0.01, '合体后整体生长 1.5 倍');

  /* 切断：清掉两个母体之间整列的菌体，彻底隔断 */
  for (let k = 1; k < 6; k++) {
    for (let dy = -3; dy <= 3; dy++) {
      const i = w.idx(m.x + k, m.y + dy);
      if (w.inBounds(m.x + k, m.y + dy)) {
        w.type[i] = FG.T.EMPTY;
        w.hp[i] = 0;
      }
    }
  }
  w.markDirty();
  w.markMotherDirty();
  /* 切断判定：两个母体是否还在同一连通块 */
  const { perMother } = sim.analyzeConnectivity();
  const sa = perMother.get(0), sb = perMother.get(1);
  let stillTogether = false;
  if (sa && sb) {
    for (let i = 0; i < w.n; i++) if (sa[i] && sb[i]) { stillTogether = true; break; }
  }
  console.log(`  切断后两母体仍连通: ${stillTogether}`);
  assert(!stillTogether, '切断菌体后两个母体不再连通');

  sim.checkLink();
  console.log(`  切断后共享组: ${sim.sharedGroups.length}`);
  assert(sim.sharedGroups.length === 0, '切断后不再共享');
  assert(w.mothers[0].brain !== w.mothers[1].brain, '切断后各自持有独立 Brain（独立学习）');
}

/* ================= 测试 7：生长速度 ================= */
function testGrowthSpeed() {
  console.log('\n=== 测试 7：生长速度倍率 ===');
  console.log(`  GROWTH_INTERVAL: ${CFG.GROWTH_INTERVAL}（原 1.5 → 4× 提速）`);
  console.log(`  GROWTH_INTERVAL_HEAL: ${CFG.GROWTH_INTERVAL_HEAL}`);
  assert(Math.abs(CFG.GROWTH_INTERVAL - 1.5 / 4) < 1e-9, '基础生长间隔 = 原值 / 4');
  assert(Math.abs(CFG.GROWTH_INTERVAL_HEAL - 3.0 / 4) < 1e-9, '回血期间间隔 = 原值 / 4');

  const sim = makeSim(7);
  const c0 = sim.fungusCount;
  let steps = 0;
  while (steps < 300) { sim.step(CFG.TICK); steps++; }
  const grew = sim.fungusCount - c0;
  console.log(`  30 秒内生长: ${grew} 格`);
  assert(grew > 30, '生长速度明显提升');
}

/* ================= 测试 8：时限选项 ================= */
function testTimeOptions() {
  console.log('\n=== 测试 8：对局时长选项 ===');
  console.log(`  TIME_OPTIONS: ${CFG.TIME_OPTIONS.map(o => o.label).join(' / ')}`);
  assert(CFG.TIME_OPTIONS.length === 3, '三个时长选项');

  const sim = makeSim(8);
  sim.unlimited = false;
  sim.timeLeft = 300;
  const t0 = sim.timeLeft;
  sim.step(CFG.TICK);
  console.log(`  300 秒模式: ${t0} → ${sim.timeLeft.toFixed(1)}`);
  assert(sim.timeLeft < 300, '限时模式正常倒数');

  sim.unlimited = true;
  const tu = sim.timeLeft;
  sim.step(CFG.TICK);
  console.log(`  不限时模式: ${tu} → ${sim.timeLeft}`);
  assert(sim.timeLeft === tu, '不限时模式不倒数');
}

/* ================= 测试 9：基础对局与胜负 ================= */
function testBasic() {
  console.log('\n=== 测试 9：基础对局 / 胜负判定 ===');
  const sim = makeSim(9);
  let steps = 0, maxCover = 0;
  while (!sim.over && steps < 3200) {
    sim.step(CFG.TICK);
    maxCover = Math.max(maxCover, sim.coverage);
    steps++;
  }
  console.log(`  对局步数: ${steps}`);
  console.log(`  峰值覆盖率: ${(maxCover * 100).toFixed(2)}%`);
  console.log(`  母体血量: ${sim.motherHp}`);
  console.log(`  结果: ${sim.result ? sim.result.winner + ' / ' + sim.result.reason : '未结束'}`);
  assert(sim.fungusCount > 0, '菌体正常生长');

  const sim2 = makeSim(9);
  const w2 = sim2.world;
  w2.mothers[0].hp = 1;
  /* 保护圈内不能放火，所以直接点燃母体验证胜负判定 */
  sim2.ignite(w2.idx(w2.mothers[0].x, w2.mothers[0].y), 0);
  let s2 = 0;
  while (!sim2.over && s2 < 400) { sim2.step(CFG.TICK); s2++; }
  console.log(`  母体烧毁后结果: ${sim2.result ? sim2.result.winner + ' / ' + sim2.result.reason : '未结束'}`);
  assert(sim2.result && sim2.result.winner === 'player', '母体死亡 → 玩家胜');

  /* 多母体：单个母体死亡不结束，全部死亡才结束 */
  const sim3 = makeSim(9);
  const w3 = sim3.world;
  w3.addMother(w3.mothers[0].x + 12, w3.mothers[0].y, CFG.MOTHER_HP, null);
  w3.mothers[1].brain = new FG.Brain(CFG, w3.n, sim3.agent.stateCount);
  console.log(`  母体数: ${w3.mothers.length}`);
  /* 直接扣血杀死第一个母体（走正式的 applyDamage 路径） */
  sim3.applyDamage(w3.idx(w3.mothers[0].x, w3.mothers[0].y), 999);
  let s3 = 0;
  while (!sim3.over && s3 < 100) { sim3.step(CFG.TICK); s3++; }
  console.log(`  第一个母体死亡后: over=${sim3.over} 存活母体=${w3.aliveMothers.length}`);
  assert(!sim3.over, '单个母体死亡不结束对局');
  assert(w3.aliveMothers.length === 1, '剩余 1 个母体存活');

  /* 第二个母体也死 → 玩家胜 */
  sim3.applyDamage(w3.idx(w3.mothers[1].x, w3.mothers[1].y), 999);
  let s4 = 0;
  while (!sim3.over && s4 < 400) { sim3.step(CFG.TICK); s4++; }
  console.log(`  全部母体死亡后: ${sim3.result ? sim3.result.winner + ' / ' + sim3.result.reason : '未结束'}`);
  assert(sim3.result && sim3.result.winner === 'player', '全部母体死亡 → 玩家胜');
}

/* ================= 测试 10：学习效果对照实验 ================= */
function testLearning() {
  console.log('\n=== 测试 10：AI 学习行为（对照实验） ===');
  const sim = makeSim(999);

  /**
   * 先训练出 Q 表（多局累积），再用同一份 Q 表分别跑：
   *   ε=1.0  → 纯随机漫步（对照组）
   *   ε=0.05 → 充分利用已学到的 Q 表（实验组）
   * 这样比较的是"策略质量"，而不是"谁的 Q 表更新"。
   */
  /* ---------- 对照实验：随机漫步 vs 学到的策略 ----------
     方法学要点（这三件事缺一不可，否则结论不可信）：
       1) 先多局训练，得到一份"学好的 Q 表"
       2) 快照这份 Q 表 —— 对照组与实验组都从同一份快照出发
       3) 测量期间冻结学习（agent.frozen = true）——
          否则对照组（ε=1.0）的随机经验会污染 Q 表，
          实验组继承到的是被随机漫步搅乱的版本，结论失真
     多局平均用于消除单局地图随机性的波动。 */
  console.log('\n  --- 对照实验：随机漫步 vs 学到的策略 ---');

  /**
   * 放火脚本：模拟玩家持续在菌体上放火。
   * 放在前沿（AI 看得见的位置），这样 AI 才有学习避火的机会。
   */
  function playerFire(target, interval) {
    target.fireStock = 3;
    const w = target.world;
    const cand = [];
    for (const p of target.collectFrontier()) {
      if (w.canPlaceFire(p.x, p.y)) cand.push(p);
      if (cand.length > 20) break;
    }
    if (cand.length) {
      const p = cand[Math.floor(Math.random() * cand.length)];
      target.placeFire(p.x, p.y);
    }
  }

  console.log('  预训练 10 局（含玩家放火，让 AI 有机会学避火）…');
  for (let g = 0; g < 10; g++) {
    sim.reset();
    sim.agent.epsilon = 0.3;
    let s = 0, fireTimer = 0;
    while (!sim.over && s < 3200) {
      sim.step(CFG.TICK); s++;
      fireTimer += CFG.TICK;
      if (fireTimer >= 1.5) { fireTimer = 0; playerFire(sim); }
    }
  }

  /* 快照训练好的 Q 表（母体 0 的 Brain） */
  const snapshot = Float64Array.from(sim.world.mothers[0].brain.q);
  console.log(`  已快照 Q 表（${snapshot.length} 个值）`);

  /**
   * 在同一份 Q 表快照上跑一局，统计行为指标。
   * @param {number} eps     探索率（1.0 = 纯随机，0.05 = 充分利用 Q 表）
   * @param {boolean} withFire  是否让"玩家"持续放火
   */
  function measure(target, eps, withFire) {
    target.reset();                     // reset 会保留 Q 表（跨局积累）
    /* 恢复快照：保证对照组与实验组起点完全一致 */
    target.world.mothers[0].brain.q.set(snapshot);
    target.agent.epsilon = eps;
    target.agent.frozen = true;         // 冻结学习：不更新 Q 表
    const st = { total: 0, waterTouched: 0, fireTotal: 0, fireGood: 0, intoFire: 0 };
    target.listeners.decision = [(d) => {
      st.total++;
      if (d.event.includes('碰水')) st.waterTouched++;
      if (d.event.includes('撞火') || d.event.includes('朝热源')) st.intoFire++;
      const w = target.world;
      let fireAdj = 0;
      const dirs = [[0, -1], [0, 1], [-1, 0], [1, 0]];
      for (let a = 0; a < 4; a++) {
        const nx = d.site.x + dirs[a][0], ny = d.site.y + dirs[a][1];
        if (!w.inBounds(nx, ny)) continue;
        const j = w.idx(nx, ny);
        const brain = target.brainFor(d.site);
        if (brain && brain.memSeen[j] && brain.memFire[j]) { if (!fireAdj) fireAdj = a; }
      }
      if (fireAdj >= 0) { st.fireTotal++; if (d.action !== fireAdj) st.fireGood++; }
    }];
    let s = 0, fireTimer = 0;
    while (!target.over && s < 3200) {
      target.step(CFG.TICK);
      s++;
      if (withFire) {
        fireTimer += CFG.TICK;
        if (fireTimer >= 1.5) {
          fireTimer = 0;
          playerFire(target);
        }
      }
    }
    target.listeners.decision = [];
    target.agent.frozen = false;
    return st;
  }

  /* 多局平均 */
  const RUNS = 6;
  let ctrlPer100 = 0, expPer100 = 0, ctrlFire = 0, expFire = 0;
  for (let r = 0; r < RUNS; r++) {
    const c = measure(sim, 1.0, false);
    const e = measure(sim, 0.05, false);
    ctrlPer100 += (c.waterTouched / c.total) * 100;
    expPer100 += (e.waterTouched / e.total) * 100;

    const cf = measure(sim, 1.0, true);
    const ef = measure(sim, 0.05, true);
    ctrlFire += cf.fireTotal ? (cf.intoFire / cf.total) * 100 : 0;
    expFire += ef.fireTotal ? (ef.intoFire / ef.total) * 100 : 0;
  }
  ctrlPer100 /= RUNS; expPer100 /= RUNS; ctrlFire /= RUNS; expFire /= RUNS;

  console.log(`  随机漫步 (ε=1.0)  → 趋水效率 ${ctrlPer100.toFixed(1)} 次/百步 | 闯入火区 ${ctrlFire.toFixed(2)} 次/百步`);
  console.log(`  学到的策略(ε=0.05) → 趋水效率 ${expPer100.toFixed(1)} 次/百步 | 闯入火区 ${expFire.toFixed(2)} 次/百步`);
  console.log(`  提升：趋水 ${(expPer100 / Math.max(0.01, ctrlPer100)).toFixed(2)}× | 闯入火区 ${(expFire / Math.max(0.01, ctrlFire)).toFixed(2)}×`);

  assert(expPer100 > ctrlPer100 * 1.15,
    `学习有效：趋水效率提升（${ctrlPer100.toFixed(1)} → ${expPer100.toFixed(1)} 次/百步）`);
  console.log('  ✓ 学习有效：趋水效率显著提升');

  assert(expFire < ctrlFire,
    `学习有效：闯入火区次数减少（${ctrlFire.toFixed(2)} → ${expFire.toFixed(2)} 次/百步）`);
  console.log('  ✓ 学习有效：闯入火区次数减少');
}

/* ================= 主流程 ================= */
console.log('菌体对抗 — 无头模拟测试');
console.log('='.repeat(52));
try {
  testInitialState();
  testMapRandom();
  testFireRange();
  testFireRegen();
  testFireSpread();
  testDisconnect();
  testLink();
  testGrowthSpeed();
  testTimeOptions();
  testBasic();
  testLearning();
  console.log('\n' + '='.repeat(52));
  console.log('全部测试通过 ✓');
} catch (err) {
  console.log('\n' + '='.repeat(52));
  console.log('测试失败 ✗ : ' + err.message);
  console.log(err.stack);
  process.exit(1);
}
