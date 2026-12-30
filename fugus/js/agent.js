/**
 * agent.js — 表格型 Q-Learning 智能体（多母体架构）
 *
 * 关键设计：
 *
 * 1) 状态用「局部相对特征」，不用全局绝对方位。
 *    初版把"记忆中水源的相对方位角"编进状态，实测一局只碰到 5 个状态、
 *    每个状态样本量≈0 → 学不动。方位角来自全局距离场，同样形态的菌落
 *    会落在不同角度上，状态被碎片化。改用局部特征后同样形态共享状态，
 *    Q 值得以跨位置泛化。
 *
 * 2) 每个母体持有独立的 Brain（记忆 + 距离场 + Q 表）。
 *    规则要求"两母体共享视野与 Q 表知识"，且"切断后各自保留共同知识、
 *    之后独立学习" —— 这要求记忆与 Q 表可分离、可合并、可复制。
 *
 * 3) 选点由「已学习的 Q 值 + 趋水邻近度」排序；连接处额外加权。
 */
(function (root) {
  const FG = root.FG = root.FG || {};

  const DIRS = [
    { dx: 0, dy: -1, name: 'up', label: '上' },
    { dx: 0, dy: 1, name: 'down', label: '下' },
    { dx: -1, dy: 0, name: 'left', label: '左' },
    { dx: 1, dy: 0, name: 'right', label: '右' },
  ];
  FG.DIRS = DIRS;

  const COMPASS = 9;

  function compass(dx, dy) {
    if (dx === 0 && dy < 0) return 0;
    if (dx === 0 && dy > 0) return 1;
    if (dx < 0 && dy === 0) return 2;
    if (dx > 0 && dy === 0) return 3;
    if (dx < 0 && dy < 0) return 4;
    if (dx > 0 && dy < 0) return 5;
    if (dx < 0 && dy > 0) return 6;
    if (dx > 0 && dy > 0) return 7;
    return 8;
  }
  FG.compass = compass;

  class Agent {
    constructor(cfg) {
      this.cfg = cfg;

      /* 状态维度 —— 刻意保持精简，让 Q 表能在一局内收敛
         hp(3) × burn(2) × waterAdj(5) × fireAdj(5) × waterGrad(5) × fireGrad(5)
         × woodAdj(2) × unknownAdj(2) = 2400
         每个维度都必须能区分"四个方向里该往哪长"，否则只是稀释样本。 */
      this.nBurn = 2;
      this.nHp = 3;
      this.stateCount = this.nHp * this.nBurn * 5 * 5 * 5 * 5 * 2 * 2;

      this.epsilon = cfg.EPS_START;
      this.gamesPlayed = 0;
      this.steps = 0;
      /* 冻结开关：为 true 时 learn() 不更新 Q 表（仅统计步数）。
         用于对照实验，保证对照组与实验组使用同一份 Q 表。 */
      this.frozen = false;
    }

    reset(newGame) {
      if (newGame) {
        this.gamesPlayed++;
        const t = Math.min(1, this.gamesPlayed / Math.max(1, this.cfg.EPS_DECAY_GAMES));
        this.epsilon = this.cfg.EPS_START + (this.cfg.EPS_END - this.cfg.EPS_START) * t;
      }
    }

    /* ================= 距离场（按 Brain 重建） ================= */
    /**
     * 依据 Brain 的记忆重建「到最近已知水源/火源/未知区域的距离 + 方位」场。
     * 只在记忆内容真的变化时才重建（记忆版本号追踪）。
     */
    rebuildFields(world, brain) {
      const n = world.n, cols = world.cols;
      if (brain.waterDist.length !== n) {
        brain.waterDist = new Int16Array(n);
        brain.waterDir = new Uint8Array(n);
        brain.fireDist = new Int16Array(n);
        brain.fireDir = new Uint8Array(n);
        brain.unknownDist = new Int16Array(n);
        brain.unknownDir = new Uint8Array(n);
        brain._queue = new Int32Array(n);
      }
      const queue = brain._queue;

      const water = [], fire = [], unknown = [];
      for (let i = 0; i < n; i++) {
        if (!brain.memSeen[i]) { unknown.push(i); continue; }
        if (brain.memFire[i]) fire.push(i);
        else if (brain.memType[i] === FG.T.WATER) water.push(i);
      }
      brain.knownWater = water;
      brain.knownFire = fire;

      const bfs = (sources, distArr, dirArr) => {
        distArr.fill(-1);
        dirArr.fill(8);
        if (!sources.length) return;
        let head = 0, tail = 0;
        for (const s of sources) { distArr[s] = 0; queue[tail++] = s; }
        while (head < tail) {
          const i = queue[head++];
          const x = i % cols, y = (i / cols) | 0;
          const d = distArr[i];
          for (let dy = -1; dy <= 1; dy++) {
            const ny = y + dy;
            if (ny < 0 || ny >= world.rows) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (!dx && !dy) continue;
              const nx = x + dx;
              if (nx < 0 || nx >= cols) continue;
              const j = ny * cols + nx;
              if (distArr[j] !== -1) continue;
              distArr[j] = d + 1;
              dirArr[j] = compass(-dx, -dy);
              queue[tail++] = j;
            }
          }
        }
      };
      bfs(water, brain.waterDist, brain.waterDir);
      bfs(fire, brain.fireDist, brain.fireDir);
      bfs(unknown, brain.unknownDist, brain.unknownDir);
      brain._fieldDirty = false;
      brain._fieldVersion = brain.memVersion;
    }

    /** 按需重建：记忆版本变化或显式标脏时才重算 */
    ensureFields(world, brain) {
      if (!brain._fieldDirty && brain._fieldVersion === brain.memVersion) return false;
      this.rebuildFields(world, brain);
      return true;
    }

    /* ================= 状态编码 ================= */
    /**
     * site = {x, y} 生长点（菌体格），brain = 该母体的记忆
     *
     * 状态维度（2400 个状态）：
     *   hp(3) × burn(2) × waterAdj(5) × fireAdj(5) × waterGrad(5) × fireGrad(5)
     *   × woodAdj(2) × unknownAdj(2)
     *
     * 为什么这样设计 —— 每个维度都必须能区分「四个方向里该往哪长」：
     *
     *   waterAdj : 邻格（记忆中）有水 → 立刻去吃，收益 +10
     *   fireAdj  : 邻格（记忆中）有火 → 立刻避开，代价 -8
     *   waterGrad: 「朝哪个方向走能更靠近记忆中的水源」
     *              —— 这是长程导航的关键。距离场 waterDist 的梯度方向
     *              与动作空间（上/下/左/右）直接对齐，
     *              所以 Q 值能泛化到地图上任何位置。
     *   fireGrad : 「朝哪个方向走能更靠近记忆中的火源」（用于提前绕开）
     *   woodAdj  : 邻格有木（木可燃，火+木=烟）
     *   unknownAdj: 邻格有未探索区域（鼓励探索）
     *   hp / burn: 血量与燃烧状态（濒死时不该乱长）
     *
     * 【重要】不要加「距离分档」这类维度。
     * v3 早期版本有 waterRange/fireRange（4 档），状态空间从 600 涨到 9600，
     * 但它们对"选哪个方向"毫无区分度 —— 只是把同样的样本摊薄 16 倍，
     * 实测一局只碰到 16 个状态，Q 表几乎全是 0，学不动。
     * 远近应该由「邻格是否有水」+ 距离场梯度 + 势函数塑形来表达。
     */
    encode(world, site, brain) {
      this.ensureFields(world, brain);
      const i = world.idx(site.x, site.y);

      const burn = world.burning[i] ? 1 : 0;
      const hpRaw = world.hp[i];
      const hp = hpRaw >= 3 ? 2 : (hpRaw >= 2 ? 1 : 0);

      /* 四邻域局部感知（用记忆，体现信息不对等） */
      let waterAdj = 0, fireAdj = 0, woodAdj = 0, unknownAdj = 0;
      for (let a = 0; a < 4; a++) {
        const d = DIRS[a];
        const nx = site.x + d.dx, ny = site.y + d.dy;
        if (!world.inBounds(nx, ny)) continue;
        const j = world.idx(nx, ny);
        if (!brain.memSeen[j]) { unknownAdj = 1; continue; }
        if (brain.memFire[j]) { if (!fireAdj) fireAdj = a + 1; continue; }
        const mt = brain.memType[j];
        if (mt === FG.T.WATER) { if (!waterAdj) waterAdj = a + 1; }
        else if (mt === FG.T.WOOD) { woodAdj = 1; }
      }

      /* 距离场梯度：哪个方向能更靠近记忆中的水源 / 火源
         —— 与动作空间（上/下/左/右）对齐，Q 值因此能跨位置泛化 */
      const waterGrad = this.gradientDir(world, site, brain.waterDist);
      const fireGrad = this.gradientDir(world, site, brain.fireDist);

      /* 索引编码：hp → burn → waterAdj → fireAdj → waterGrad → fireGrad → wood → unknown */
      let idx = hp;
      idx = idx * this.nBurn + burn;
      idx = idx * 5 + waterAdj;
      idx = idx * 5 + fireAdj;
      idx = idx * 5 + waterGrad;
      idx = idx * 5 + fireGrad;
      idx = idx * 2 + woodAdj;
      idx = idx * 2 + unknownAdj;
      return idx;
    }

    /**
     * 距离场梯度方向：四个方向里，哪个走一步能让 distArr 的值最小。
     * @returns {number} 0 = 无方向（无已知目标 / 已在目标上），1..4 = 上/下/左/右
     *
     * 用「四邻域的实际距离差」而不是 8 向罗盘角，
     * 是为了让梯度方向与动作空间严格同构 ——
     * Q 值学到的是"往这个方向走更好"，换个位置依然成立。
     */
    gradientDir(world, site, distArr) {
      const here = distArr[world.idx(site.x, site.y)];
      if (here < 0 || here >= 60000) return 0;
      let bestDir = 0, bestVal = here;
      for (let a = 0; a < 4; a++) {
        const d = DIRS[a];
        const nx = site.x + d.dx, ny = site.y + d.dy;
        if (!world.inBounds(nx, ny)) continue;
        const v = distArr[world.idx(nx, ny)];
        if (v < 0 || v >= 60000) continue;
        if (v < bestVal) { bestVal = v; bestDir = a + 1; }
      }
      return bestDir;
    }

    /* ================= 势函数（奖励塑形） ================= */
    /**
     * Φ(s) —— 塑形奖励 r' = r + γ·Φ(s′) − Φ(s)
     * 用对数距离而非绝对距离：绝对距离会让远处格子的势能差巨大、
     * 奖励尺度失衡；对数让"每靠近一格"获得近似恒定梯度。
     */
    potential(world, site, brain) {
      this.ensureFields(world, brain);
      const i = world.idx(site.x, site.y);
      let phi = 0;

      const wd = brain.waterDist[i];
      if (wd > 0 && wd < 60000) {
        phi += this.cfg.SHAPE_WATER * Math.log(1 + this.cfg.SHAPE_WATER_MAX / wd);
      }
      const fd = brain.fireDist[i];
      if (fd > 0 && fd < 60000 && fd <= this.cfg.SHAPE_FIRE_MAX) {
        phi -= this.cfg.SHAPE_FIRE * Math.log(1 + this.cfg.SHAPE_FIRE_MAX / fd);
      }
      const ud = brain.unknownDist[i];
      if (ud > 0 && ud < 60000) {
        phi += this.cfg.SHAPE_EXPLORE * Math.log(1 + this.cfg.SHAPE_EXPLORE_MAX / ud);
      }
      return phi;
    }

    /** 塑形奖励 γ·Φ(s′) − Φ(s) */
    shaping(world, site, nextSite, brain) {
      const phi = this.potential(world, site, brain);
      const phiNext = this.potential(world, nextSite, brain);
      return this.cfg.GAMMA * phiNext - phi;
    }

    /** 到最近已知水源的距离（无已知水源返回 0） */
    waterDistance(world, site, brain) {
      this.ensureFields(world, brain);
      const wd = brain.waterDist[world.idx(site.x, site.y)];
      return (wd > 0 && wd < 60000) ? wd : 0;
    }

    /** 水源邻近度：用于选点引导 */
    waterProximity(world, site, brain) {
      const wd = this.waterDistance(world, site, brain);
      if (!wd) return 0;
      return this.cfg.GUIDE_WATER * Math.log(1 + 20 / wd);
    }

    /* ================= 策略 ================= */
    /**
     * 选最优动作。
     * @param {number} legalMask 位掩码，bit a 为 1 表示动作 a 合法（可以生长）
     *        —— 无效动作掩码是网格类 RL 的标准做法：
     *        「长进自己的身体」「越界」在物理上不可能，不是策略选择，
     *        让 Q 表去学这些是浪费样本（实测 97% 的决策是"撞菌体"）。
     *        注意「火」不在掩码里 —— 踩火是真实的策略选择，
     *        要靠 -8 的惩罚让智能体学会避开。
     */
    bestAction(brain, state, legalMask) {
      const q = brain.q;
      const base = state * 4;
      let best = -1, bestVal = -Infinity, ties = 0;
      const cand = [];
      for (let a = 0; a < 4; a++) {
        if (!(legalMask & (1 << a))) continue;
        const v = q[base + a];
        if (v > bestVal) { bestVal = v; best = a; ties = 1; cand.length = 0; cand.push(a); }
        else if (v === bestVal) { ties++; cand.push(a); }
      }
      if (best < 0) return 0;                 // 理论上不会发生（前沿格至少有一个可长方向）
      if (ties > 1) return cand[Math.floor(Math.random() * ties)];
      return best;
    }

    chooseAction(brain, state, legalMask) {
      const explore = Math.random() < this.epsilon;
      if (explore) {
        /* 随机探索也要落在合法动作里 */
        const legal = [];
        for (let a = 0; a < 4; a++) if (legalMask & (1 << a)) legal.push(a);
        if (legal.length) return { action: legal[Math.floor(Math.random() * legal.length)], explore };
      }
      return { action: this.bestAction(brain, state, legalMask), explore };
    }

    learn(brain, state, action, reward, nextState) {
      /* 冻结模式：只统计步数，不更新 Q 表。
         用于对照实验 —— 让"对照组"和"实验组"使用完全相同的 Q 表，
         避免随机漫步过程污染 Q 表后影响实验组的结论。 */
      if (this.frozen) {
        this.steps++;
        return 0;
      }
      const q = brain.q;
      const base = state * 4;
      const nbase = nextState * 4;
      let maxNext = q[nbase];
      for (let a = 1; a < 4; a++) if (q[nbase + a] > maxNext) maxNext = q[nbase + a];
      const target = reward + this.cfg.GAMMA * maxNext;
      const old = q[base + action];
      q[base + action] = old + this.cfg.ALPHA * (target - old);
      this.steps++;
      return q[base + action] - old;
    }

    /* ================= 序列化 ================= */
    toJSON(brain) {
      return { q: Array.from(brain.q), epsilon: this.epsilon, games: this.gamesPlayed };
    }
    fromJSON(brain, data) {
      if (!data || !data.q) return;
      brain.q = Float64Array.from(data.q);
      this.epsilon = data.epsilon ?? this.epsilon;
      this.gamesPlayed = data.games ?? this.gamesPlayed;
    }
  }

  FG.Agent = Agent;
  if (typeof module !== 'undefined' && module.exports) module.exports = FG.Agent;
})(typeof globalThis !== 'undefined' ? globalThis : this);
