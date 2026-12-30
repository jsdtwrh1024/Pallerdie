/**
 * sim.js — 游戏模拟核心（纯逻辑，无 DOM，可在 Node 中跑无头测试）
 *
 * 一局的流程：
 *   1) reset() → 生成随机地图 + 近似圆形初始菌落（不预扩张、不预碰水）
 *   2) 主循环反复 step(TICK)，推进：火库存 / 火阶段 / 火焰蔓延 / 水 / 燃烧 / 烟雾 / 生长脉冲
 *   3) 断连检测：菌体若无法连回任一存活母体 → 断连块（靠拢 / 消亡 / 诞生新母体）
 *   4) 母体连接检测：两个母体的菌块重新连上 → 3 秒窗口，玩家未清除则共享知识
 *   5) 胜负：覆盖率 ≥ 失控线 → AI 胜；全部母体死亡 或 压制 → 玩家胜
 */
(function (root) {
  const FG = root.FG = root.FG || {};
  const T = FG.T;

  const DIRV = [[0, -1], [0, 1], [-1, 0], [1, 0]]; // 上 下 左 右

  class Sim {
    constructor(cfg, seed) {
      this.cfg = cfg;
      this.log = [];
      this.logLimit = 500;
      this.listeners = {};
      this.seed = seed;
      this.agent = new FG.Agent(cfg);
      this.reset();
    }

    on(evt, fn) { (this.listeners[evt] ||= []).push(fn); }
    emit(evt, payload) { (this.listeners[evt] || []).forEach(f => f(payload)); }

    /* ==================== 重置 ==================== */
    reset() {
      const c = this.cfg;

      /* 保留旧 Brain 的 Q 表 —— 跨局积累学习成果。
         记忆（视野）必须清空，因为地图已经换了。 */
      const oldBrains = this.world ? this.world.mothers.map(m => m.brain).filter(Boolean) : [];

      /* 每次重置都用新的随机种子 → 地图、水、木、母体位置全部重新随机 */
      const seed = (Math.random() * 1e9) | 0;
      this.world = new FG.World(c, seed);
      this.agent.reset(false);

      /* 每个母体一个 Brain（记忆 + 距离场 + Q 表） */
      for (let mi = 0; mi < this.world.mothers.length; mi++) {
        const m = this.world.mothers[mi];
        m.brain = new FG.Brain(c, this.world.n, this.agent.stateCount);
        /* 继承上一局同序号母体的 Q 表（学习不因换地图而清零） */
        if (oldBrains[mi]) m.brain.q.set(oldBrains[mi].q);
      }

      this.timeLeft = c.GAME_TIME;
      this.unlimited = false;
      this.over = false;
      this.result = null;
      this.fireStock = c.FIRE_STOCK_MAX;
      this.fireCd = 0;
      this.growTimer = 0;
      this.pressTimer = 0;
      this.fungusCount = this.countFungus();
      this.fireList = [];
      this.burningList = [];
      this.waterList = [];
      this.rebuildWaterList();
      this._healAcc = new Float32Array(this.world.n);
      this._coverAcc = new Float32Array(this.world.n);
      this._frontierCache = null;
      this._frontierDirty = true;
      this.cellOwner = null;      // 格子 → 归属母体索引（由连通性分析得出）
      this._ownerAge = 0;

      /* 断连状态 */
      this.discCells = new Set();       // 当前断连的菌格集合
      this.discTimer = 0;               // 断连计时（>3 秒未连回则消亡）
      this.discMoveTimer = 0;
      this.discDecayTimer = 0;
      this.discNewMotherTimer = 0;
      /* 母体连接状态 */
      this.linkTimer = 0;               // 连接窗口倒计时
      this.linkCells = new Set();       // 连接处菌格（显示 "！"）
      this.linkActive = false;          // 是否处于连接窗口
      this.sharedGroups = [];           // 已共享（合体）的母体组
      this.linkAttempted = false;       // 是否已经尝试过连接
      this._hasSharedBefore = false;
      this._connectTimer = 0;
      this._disconnectTimer = 0;
      this.linkSessionActive = new Set(); // 本次已提示/已连接的母体对，断开后清空

      /* 预扩张：默认 0（禁止开局预扩张），配置 >0 时才生效 */
      for (let i = 0; i < c.PRE_EXPAND_PULSES; i++) this.growPulse(true);

      this.updatePerception();
      this.emit('reset');
      return this;
    }

    /* ==================== 统计 ==================== */
    countFungus() {
      let n = 0;
      const t = this.world.type;
      for (let i = 0; i < t.length; i++) if (t[i] === T.FUNGUS || t[i] === T.MOTHER) n++;
      return n;
    }
    get coverage() { return this.fungusCount / this.world.n; }
    get motherHp() { return this.world.motherHp; }

    rebuildWaterList() {
      const w = this.world;
      this.waterList = [];
      for (let i = 0; i < w.n; i++) if (w.type[i] === T.WATER) this.waterList.push(i);
    }

    /* ==================== 主循环 ==================== */
    step(dt) {
      if (this.over) return;
      const c = this.cfg;

      /* 不限时模式：timeLeft 不倒数，也不触发时间到判定 */
      if (!this.unlimited) {
        this.timeLeft -= dt;
        if (this.timeLeft <= 0) {
          this.timeLeft = 0;
          const cover = this.coverage;
          if (cover >= c.LOSE_COVER) this.finish('ai', '时间到：菌体失控');
          else if (cover <= c.WIN_COVER) this.finish('player', '时间到：菌体被压制');
          else this.finish('draw', '时间到：双方僵持');
          return;
        }
      }

      this.updateFireStock(dt);
      this.updateFires(dt);
      this.updateBurning(dt);
      this.updateWater(dt);
      this.updateSmokeFog(dt);
      this.updateConnectivity(dt);

      this.growTimer += dt;
      const interval = this.currentGrowthInterval();
      while (this.growTimer >= interval) {
        this.growTimer -= interval;
        this.growPulse(false);
        if (this.over) return;
      }

      const cover = this.coverage;
      if (cover >= c.LOSE_COVER) { this.finish('ai', '菌体失控'); return; }
      if (cover <= c.WIN_COVER) {
        this.pressTimer += dt;
        if (this.pressTimer >= c.PRESS_HOLD) { this.finish('player', '菌体被制服'); return; }
      } else {
        this.pressTimer = 0;
      }
    }

    /**
     * 当前生长脉冲间隔。
     * 基础速度已是原先 4 倍（GROWTH_INTERVAL=0.375）；
     * 合体后整体再乘 1.5 倍（LINK_SHARED_GROWTH_MULT）。
     * 连接处的 2 倍是"局部"倍率，在 growOnce 里叠加。
     */
    currentGrowthInterval() {
      const c = this.cfg;
      let interval = (this.world.motherHp < c.MOTHER_HP) ? c.GROWTH_INTERVAL_HEAL : c.GROWTH_INTERVAL;
      if (this.sharedGroups.length > 0) interval /= c.LINK_SHARED_GROWTH_MULT;
      return Math.max(0.05, interval);
    }

    finish(winner, reason) {
      if (this.over) return;
      this.over = true;
      this.result = { winner, reason };
      this.agent.reset(true);
      this.emit('over', this.result);
    }

    /** 从结束状态继续当前存档：保留地图/菌体/母体/Q表/记忆，改为不限时 */
    resumeFromEnd() {
      if (!this.over) return;
      this.over = false;
      this.result = null;
      this.unlimited = true;
      this.timeLeft = Infinity;
      this.pressTimer = 0;
      this.emit('resumed');
      return this;
    }

    /* ==================== 火库存 ==================== */
    updateFireStock(dt) {
      const c = this.cfg;
      if (this.fireStock >= c.FIRE_STOCK_MAX) {
        /* 存满：倒计时停止并归零（UI 显示 0.00s 灰色） */
        this.fireCd = 0;
        return;
      }
      this.fireCd += dt;
      /* 加 1e-9 容忍浮点累加误差：
         0.1 累加 30 次实际是 2.9999999999999996，
         不加容差会少回复一个火（迟一帧）。 */
      const EPS = 1e-9;
      while (this.fireCd + EPS >= c.FIRE_REGEN && this.fireStock < c.FIRE_STOCK_MAX) {
        this.fireCd -= c.FIRE_REGEN;
        if (this.fireCd < EPS) this.fireCd = 0;
        this.fireStock++;
      }
      /* 恰好补满时清掉余量，让倒计时归零 */
      if (this.fireStock >= c.FIRE_STOCK_MAX) this.fireCd = 0;
    }

    /**
     * 火回复倒计时：距下一个火就绪还剩多少秒。
     * 库存满时为 0（计时器停止）。
     */
    get fireRegenLeft() {
      const c = this.cfg;
      if (this.fireStock >= c.FIRE_STOCK_MAX) return 0;
      return Math.max(0, c.FIRE_REGEN - this.fireCd);
    }

    /* ==================== 火：阶段 / 复燃 / 点燃 / 蔓延 ==================== */
    updateFires(dt) {
      const c = this.cfg, w = this.world;
      for (const i of this.fireList.slice()) {
        const lv = w.fireLevel[i];
        if (!lv) { this.removeFire(i); continue; }
        w.fireLife[i] -= dt;

        /* 常规火 → 火星状态 */
        if (w.firePhase[i] === 0 && w.fireLife[i] <= c.FIRE_EMBER_TIME) w.firePhase[i] = 1;

        /* 火星状态接触菌体 → 复燃 */
        if (w.firePhase[i] === 1 && c.EMBER_REIGNITE) {
          const x = i % w.cols, y = (i / w.cols) | 0;
          if (this.anyFungusNear(x, y, 1)) {
            w.firePhase[i] = 0;
            w.fireLife[i] = c.FIRE_LIFE[lv] || c.FIRE_NORMAL_TIME;
          }
        }

        if (w.fireLife[i] <= 0) {
          w.fireLevel[i] = 0; w.fireLife[i] = 0; w.firePhase[i] = 0;
          this.removeFire(i);
          continue;
        }

        /* 点燃作用区内的菌体：只进入燃烧状态，不再立即扣血 */
        const x = i % w.cols, y = (i / w.cols) | 0;
        const hits = w.fireHits(x, y, 0);
        for (const h of hits) {
          const t = w.type[h];
          if (t !== T.FUNGUS && t !== T.MOTHER) continue;
          if (!w.burning[h]) this.ignite(h, 0);
        }

        /* 母体受火威胁：火在母体邻格时，母体也会被引燃 */
        for (const m of w.mothers) {
          if (!m.alive) continue;
          const mi = w.idx(m.x, m.y);
          if (!w.burning[mi] && this.fireNear(m.x, m.y)) this.ignite(mi, 0);
        }
      }
    }

    /**
     * 点燃一个格子。
     * @param {number} i 格索引
     * @param {number} gen 蔓延代数（0 = 直接被火点燃，1/2/3 = 蔓延代数）
     *
     * 火焰蔓延规则：
     *   · 点燃时有 FIRE_SPREAD_CHANCE 的概率向周围相邻的所有菌体蔓延
     *   · 每蔓延一代，伤害减半（1/2、1/4、1/8 封顶，最多 3 代）
     */
    ignite(i, gen) {
      const c = this.cfg, w = this.world;
      w.burning[i] = 1;
      w.burnAge[i] = 0;
      w.burnAcc[i] = 0;
      w.burnGen[i] = Math.min(gen, c.FIRE_SPREAD_MAX_GEN);
      this.addBurning(i);

      /* 蔓延：最多到第 3 代 */
      if (gen >= c.FIRE_SPREAD_MAX_GEN) return;
      if (Math.random() >= c.FIRE_SPREAD_CHANCE) return;

      const x = i % w.cols, y = (i / w.cols) | 0;
      for (const [dx, dy] of DIRV) {
        const nx = x + dx, ny = y + dy;
        if (!w.inBounds(nx, ny)) continue;
        const j = w.idx(nx, ny);
        const t = w.type[j];
        if (t !== T.FUNGUS && t !== T.MOTHER) continue;
        if (w.burning[j]) continue;
        this.ignite(j, gen + 1);
      }
    }

    anyFungusNear(x, y, r) {
      const w = this.world;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const nx = x + dx, ny = y + dy;
          if (!w.inBounds(nx, ny)) continue;
          const t = w.type[w.idx(nx, ny)];
          if (t === T.FUNGUS || t === T.MOTHER) return true;
        }
      }
      return false;
    }

    /** 母体（或任意格）周围 1 格内是否有火 */
    fireNear(x, y) {
      const w = this.world;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (!w.inBounds(nx, ny)) continue;
          if (w.fireLevel[w.idx(nx, ny)] > 0) return true;
        }
      }
      return false;
    }

    /* ==================== 燃烧扣血 ==================== */
    updateBurning(dt) {
      const c = this.cfg, w = this.world;
      for (const i of this.burningList.slice()) {
        if (!w.burning[i]) { this.removeBurning(i); continue; }
        w.burnAge[i] += dt;
        w.burnAcc[i] += dt;
        while (w.burnAcc[i] >= c.BURN_TICK) {
          w.burnAcc[i] -= c.BURN_TICK;
          let dmg = w.burnAge[i] >= c.BURN_RAMP_TIME ? c.BURN_RAMP_DMG : 1;
          /* 蔓延代数：每代伤害减半（1/2、1/4、1/8 封顶） */
          dmg = dmg / Math.pow(2, w.burnGen[i]);
          this.applyDamage(i, dmg);
          if (this.over) return;
          if (!w.burning[i]) break;
        }
      }
    }

    applyDamage(i, dmg) {
      const c = this.cfg, w = this.world;
      const t = w.type[i];
      if (t === T.MOTHER) {
        const mi = w.motherOf[i];
        if (mi < 0) return;
        const m = w.mothers[mi];
        m.hp -= dmg;
        w.hp[i] = Math.max(0, Math.round(m.hp));
        if (m.hp <= 0) {
          m.hp = 0;
          w.killMother(mi);
          this.emit('motherdead', { mother: mi });
          /* 全部母体死亡才算玩家胜利 */
          if (w.aliveMothers.length === 0) {
            this.finish('player', '全部母体被烧毁');
          } else {
            this.pushLog(`[母体] 第 ${mi + 1} 号母体被烧毁（剩余 ${w.aliveMothers.length} 个）`, 'log-warn');
            this.invalidateFrontier();
          }
        }
        return;
      }
      if (t !== T.FUNGUS) return;
      w.hp[i] -= dmg;
      if (w.hp[i] <= 0) {
        w.hp[i] = 0;
        w.type[i] = T.EMPTY;
        w.burning[i] = 0;
        w.burnAge[i] = 0;
        w.burnAcc[i] = 0;
        w.burnGen[i] = 0;
        this.removeBurning(i);
        this.fungusCount--;
        w.markDirty();
        w.markMotherDirty();
        this.invalidateFrontier();
        this._disconnectTimer = 0;
      }
    }

    /* ==================== 水：回血 / 消耗 ==================== */
    updateWater(dt) {
      const c = this.cfg, w = this.world;
      for (const wi of this.waterList) {
        if (w.type[wi] !== T.WATER) continue;
        const wx = wi % w.cols, wy = (wi / w.cols) | 0;
        let target = -1;
        for (let a = 0; a < 4; a++) {
          const nx = wx + DIRV[a][0], ny = wy + DIRV[a][1];
          if (!w.inBounds(nx, ny)) continue;
          const j = w.idx(nx, ny);
          if (w.type[j] === T.FUNGUS) { target = j; break; }
        }
        if (target < 0) continue;

        this._healAcc[target] += dt;
        while (this._healAcc[target] >= 1 / c.WATER_HEAL_RATE) {
          this._healAcc[target] -= 1 / c.WATER_HEAL_RATE;
          if (w.hp[target] < c.FUNGUS_HP) w.hp[target]++;
          w.waterBudget[wi]--;
          if (w.waterBudget[wi] <= 0) {
            this.consumeWater(wi);
            break;
          }
        }
      }
    }

    consumeWater(wi) {
      const w = this.world;
      w.type[wi] = T.EMPTY;
      w.waterBudget[wi] = 0;
      const pid = w.poolId[wi];
      w.poolId[wi] = -1;
      if (pid > 0) {
        const pool = w.pools.get(pid);
        if (pool) { pool.alive--; if (pool.alive <= 0) w.pools.delete(pid); }
      }
      const k = this.waterList.indexOf(wi);
      if (k >= 0) this.waterList.splice(k, 1);
      w.markDirty();
      this.invalidateFrontier();
    }

    /* ==================== 烟与雾 ==================== */
    updateSmokeFog(dt) {
      const w = this.world;
      for (let i = 0; i < w.n; i++) {
        if (w.smoke[i] > 0) w.smoke[i] = Math.max(0, w.smoke[i] - dt);
        if (w.fog[i] > 0) w.fog[i] = Math.max(0, w.fog[i] - dt);
      }
      for (const [pid, pool] of w.pools) {
        if (pool.absorbT < 0) continue;
        pool.absorbT -= dt;
        if (pool.absorbT > 0) continue;
        w.pools.delete(pid);
        this.emit('poolabsorbed', { poolId: pid });
      }
    }

    /* ==================== 玩家放火 ================= */
    placeFire(x, y) {
      const c = this.cfg, w = this.world;
      if (this.over) return { ok: false, reason: '对局已结束' };
      if (this.fireStock <= 0) return { ok: false, reason: '火库存不足' };
      if (!w.inBounds(x, y)) return { ok: false, reason: '越界' };

      const i = w.idx(x, y);
      /* 精确的失败原因提示 */
      if (w.type[i] === T.MOTHER) {
        return { ok: false, reason: '不能在母体格上放火' };
      }
      /* 统一走 canPlaceFire：母体保护圈有菌体才保护，破口可放 */
      if (!w.canPlaceFire(x, y)) {
        return { ok: false, reason: `不能在母体 ${c.MOTHER_SAFE_RADIUS} 格保护范围内放火，或目标位于菌体内部纹理区` };
      }

      let level = w.fireLevel[i] ? w.fireLevel[i] + 1 : 1;
      if (level > 3) level = 3;
      this.setFire(i, level);
      this.fireStock--;
      this.fireCd = 0;

      /* 强火：铺 3×3 */
      if (level === 3) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (!w.inBounds(nx, ny)) continue;
            const j = w.idx(nx, ny);
            if (w.type[j] === T.WATER) continue;
            if (w.fireLevel[j] < 3) this.setFire(j, 3);
          }
        }
      }

      this.resolveFireInteractions();
      this.emit('fire', { x, y, level });
      return { ok: true, level };
    }

    setFire(i, level) {
      const c = this.cfg, w = this.world;
      const isNew = !w.fireLevel[i];
      w.fireLevel[i] = level;
      w.fireLife[i] = c.FIRE_LIFE[level] || c.FIRE_NORMAL_TIME;
      w.firePhase[i] = 0;
      if (isNew) this.fireList.push(i);
    }
    removeFire(i) {
      const k = this.fireList.indexOf(i);
      if (k >= 0) this.fireList.splice(k, 1);
    }
    addBurning(i) {
      if (this.burningList.indexOf(i) < 0) this.burningList.push(i);
    }
    removeBurning(i) {
      const k = this.burningList.indexOf(i);
      if (k >= 0) this.burningList.splice(k, 1);
    }

    /** 火与水接触 → 雾 + 抵消；火与木接触 → 烟 */
    resolveFireInteractions() {
      const c = this.cfg, w = this.world;
      for (const i of this.fireList.slice()) {
        if (!w.fireLevel[i]) continue;
        const x = i % w.cols, y = (i / w.cols) | 0;
        const hits = w.fireHits(x, y, 0);
        for (const j of hits) {
          if (w.type[j] === T.WATER) {
            w.fog[j] = c.FOG_TIME;
            w.fireLevel[i] = 0; w.fireLife[i] = 0; w.firePhase[i] = 0;
            this.removeFire(i);
            this.consumeWater(j);
            return;
          }
        }
        for (const j of hits) {
          if (w.type[j] === T.WOOD) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const sx = (j % w.cols) + dx;
                const sy = ((j / w.cols) | 0) + dy;
                if (!w.inBounds(sx, sy)) continue;
                const si = w.idx(sx, sy);
                w.smoke[si] = Math.max(w.smoke[si], c.SMOKE_TIME);
              }
            }
            w.type[j] = T.EMPTY;
            w.markDirty();
            this.invalidateFrontier();
            break;
          }
        }
      }
    }

    /* ==================== 连通性分析 ==================== */
    /**
     * 连通性分析（断连与连接判定的共同基础）：
     *   · 以所有存活母体为根做四邻域 BFS → 已连通的菌格
     *   · 未被覆盖的菌格 = 断连菌格
     *   · 逐母体 BFS 得到各自可达集合，用于检测母体间连接与连接处菌格
     */
    analyzeConnectivity() {
      const w = this.world;
      const n = w.n;
      const visited = new Uint8Array(n);
      const queue = new Int32Array(n);
      let head = 0, tail = 0;

      const roots = [];
      for (let mi = 0; mi < w.mothers.length; mi++) {
        const m = w.mothers[mi];
        if (!m.alive) continue;
        const i = w.idx(m.x, m.y);
        if (!visited[i]) { visited[i] = 1; queue[tail++] = i; }
        roots.push(mi);
      }

      while (head < tail) {
        const i = queue[head++];
        const x = i % w.cols, y = (i / w.cols) | 0;
        for (const [dx, dy] of DIRV) {
          const nx = x + dx, ny = y + dy;
          if (!w.inBounds(nx, ny)) continue;
          const j = ny * w.cols + nx;
          if (visited[j]) continue;
          const t = w.type[j];
          if (t !== T.FUNGUS && t !== T.MOTHER) continue;
          visited[j] = 1;
          queue[tail++] = j;
        }
      }

      /* 逐母体 BFS */
      const perMother = new Map();
      for (const r of roots) {
        const seen = new Uint8Array(n);
        const q = new Int32Array(n);
        let h = 0, t2 = 0;
        const si = w.idx(w.mothers[r].x, w.mothers[r].y);
        seen[si] = 1; q[t2++] = si;
        while (h < t2) {
          const i = q[h++];
          const x = i % w.cols, y = (i / w.cols) | 0;
          for (const [dx, dy] of DIRV) {
            const nx = x + dx, ny = y + dy;
            if (!w.inBounds(nx, ny)) continue;
            const j = ny * w.cols + nx;
            if (seen[j]) continue;
            const t = w.type[j];
            if (t !== T.FUNGUS && t !== T.MOTHER) continue;
            seen[j] = 1; q[t2++] = j;
          }
        }
        perMother.set(r, seen);
      }

      /* 格子归属：每个菌格属于哪个母体的连通块。
         这是「哪个母体看得见哪些格子」的基础 ——
         母体只能观测自己连通块内的菌格，视野才真正是局部的。
         新长出的格子此刻还不在任何连通块里，先按「最近母体」归属，
         下一次分析时会被精确结果覆盖。 */
      if (!this.cellOwner || this.cellOwner.length !== n) this.cellOwner = new Int16Array(n);
      this.cellOwner.fill(-1);
      for (const [r, seen] of perMother) {
        for (let i = 0; i < n; i++) {
          if (seen[i] && this.cellOwner[i] < 0) this.cellOwner[i] = r;
        }
      }

      /* 断连菌格 */
      const disconnected = new Set();
      for (let i = 0; i < n; i++) {
        if (w.type[i] !== T.FUNGUS) continue;
        if (!visited[i]) disconnected.add(i);
      }

       /* 母体连接：两个母体的可达集合有交集 → 已连上 */
      const connected = [];
      let linkCells = new Set();
      for (let a = 0; a < roots.length; a++) {
        for (let b = a + 1; b < roots.length; b++) {
          const sa = perMother.get(roots[a]), sb = perMother.get(roots[b]);
          if (!sa || !sb) continue;
          let overlap = 0;
          for (let i = 0; i < n; i++) if (sa[i] && sb[i]) { overlap++; break; }
          if (overlap > 0) {
            connected.push([roots[a], roots[b]]);
            /* 连接处只取 A/B 两个连通块四邻域相接的那一圈菌格，
               不再把整片交集都标黄，避免整块菌体闪烁 */
            for (let i = 0; i < n; i++) {
              if (!sa[i] || w.type[i] !== T.FUNGUS) continue;
              const x = i % w.cols, y = (i / w.cols) | 0;
              let touchesB = false;
              for (const [dx, dy] of DIRV) {
                const nx = x + dx, ny = y + dy;
                if (!w.inBounds(nx, ny)) continue;
                const j = ny * w.cols + nx;
                if (sb[j]) { touchesB = true; break; }
              }
              if (touchesB) linkCells.add(i);
            }
          }
        }
      }

      return { disconnected, connected, linkCells, perMother };
    }

    updateConnectivity(dt) {
      const c = this.cfg;
      this._disconnectTimer += dt;
      if (this._disconnectTimer >= c.DISCONNECT_CHECK_INTERVAL) {
        this._disconnectTimer = 0;
        this.checkDisconnect();
      }
      this._connectTimer += dt;
      if (this._connectTimer >= c.LINK_CHECK_INTERVAL) {
        this._connectTimer = 0;
        this.checkLink();
      }
    }

    /**
     * 断连处理：
     *   · 断连块不能扩张、不作为生长点候选
     *   · 每 0.75 秒向最近母体方向靠拢一格（近端补一格、远端删一格）
     *   · 断连 3 秒内连回任意母体 → 取消断连状态
     *   · 3 秒未连回 → 消亡：每秒扣 1 血，血量归零变空地
     *   · 断连块 > 50 格时，每 2 秒 2% 概率诞生新母体
     */
    checkDisconnect() {
      const c = this.cfg, w = this.world;
      const { disconnected } = this.analyzeConnectivity();

      const wasDisconnected = this.discCells.size > 0;
      const nowDisconnected = disconnected.size > 0;

      if (nowDisconnected && !wasDisconnected) {
        this.discCells = disconnected;
        this.discTimer = 0;
        this.discMoveTimer = 0;
        this.discDecayTimer = 0;
        this.discNewMotherTimer = 0;
        this.pushLog(`[断连] ${disconnected.size} 个菌格失去与母体的连接`, 'log-warn');
      } else if (nowDisconnected) {
        this.discCells = disconnected;
      } else if (wasDisconnected) {
        this.discCells = new Set();
        this.discTimer = 0;
        this.pushLog('[断连] 菌体已重新连回母体，断连状态取消', 'log-special');
        this.invalidateFrontier();
        return;
      }

      if (!nowDisconnected) return;

      this.discTimer += c.DISCONNECT_CHECK_INTERVAL;

      /* 3 秒未连回 → 进入消亡 */
      if (this.discTimer >= c.DISCONNECT_REJOIN_WINDOW) {
        this.discDecayTimer += c.DISCONNECT_CHECK_INTERVAL;
        while (this.discDecayTimer >= c.DISCONNECT_DECAY_INTERVAL) {
          this.discDecayTimer -= c.DISCONNECT_DECAY_INTERVAL;
          this.decayDisconnected();
        }
      }

      /* 向最近母体靠拢 */
      this.discMoveTimer += c.DISCONNECT_CHECK_INTERVAL;
      while (this.discMoveTimer >= c.DISCONNECT_MOVE_INTERVAL) {
        this.discMoveTimer -= c.DISCONNECT_MOVE_INTERVAL;
        this.moveDisconnectedTowardMother();
      }

      /* 断连块够大 → 有机会诞生新母体 */
      if (this.discCells.size > c.DISCONNECT_NEW_MOTHER_SIZE) {
        this.discNewMotherTimer += c.DISCONNECT_CHECK_INTERVAL;
        while (this.discNewMotherTimer >= c.DISCONNECT_NEW_MOTHER_INTERVAL) {
          this.discNewMotherTimer -= c.DISCONNECT_NEW_MOTHER_INTERVAL;
          if (Math.random() < c.DISCONNECT_NEW_MOTHER_CHANCE) {
            this.spawnNewMother(disconnected);
            return;
          }
        }
      }
    }

    /**
     * 断连块整体向最近母体靠拢一格：
     * 在离母体最近的一侧补一格，同时删除离母体最远的一侧一格，
     * 保持断连区域总格数基本不变（边界失败时不补）。
     */
    moveDisconnectedTowardMother() {
      const w = this.world;
      if (!this.discCells.size) return;
      w.ensureMotherDist();

      let nearIdx = -1, nearDist = Infinity;
      let farIdx = -1, farDist = -1;
      for (const i of this.discCells) {
        if (w.type[i] !== T.FUNGUS) continue;
        const d = w.motherDist[i];
        if (d < nearDist) { nearDist = d; nearIdx = i; }
        if (d > farDist) { farDist = d; farIdx = i; }
      }
      if (nearIdx < 0) return;

      /* 在近端朝母体方向补一格：先四邻域，再八邻域 */
      const nx = nearIdx % w.cols, ny = (nearIdx / w.cols) | 0;
      let bestTarget = -1, bestDist = Infinity;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const tx = nx + dx, ty = ny + dy;
          if (!w.inBounds(tx, ty)) continue;
          const ti = w.idx(tx, ty);
          if (w.type[ti] !== T.EMPTY) continue;
          if (this.discCells.has(ti)) continue;
          const d = w.motherDist[ti];
          if (d < bestDist) { bestDist = d; bestTarget = ti; }
        }
      }
      /* 补不进去就不删远端，避免只缩不移 */
      if (bestTarget < 0) return;
      if (bestTarget >= 0) {
        w.type[bestTarget] = T.FUNGUS;
        w.hp[bestTarget] = this.cfg.FUNGUS_HP;
        this.fungusCount++;
        this.discCells.add(bestTarget);
        w.markDirty();
        w.markMotherDirty();
      }

      /* 在远端删一格 */
      if (farIdx >= 0 && farIdx !== bestTarget && w.type[farIdx] === T.FUNGUS) {
        w.type[farIdx] = T.EMPTY;
        w.hp[farIdx] = 0;
        this.fungusCount--;
        this.discCells.delete(farIdx);
        w.markDirty();
        w.markMotherDirty();
      }
      this.invalidateFrontier();
    }

    /** 断连消亡：只扣当前距母体最远的一层，外圈死完再下一层 */
    decayDisconnected() {
      const w = this.world;
      w.ensureMotherDist();
      const list = [];
      for (const i of this.discCells) {
        if (w.type[i] === T.FUNGUS) list.push(i);
      }
      if (!list.length) return;

      let maxD = -1;
      for (const i of list) maxD = Math.max(maxD, w.motherDist[i]);

      for (const i of list) {
        if (w.motherDist[i] !== maxD) continue;
        if (w.type[i] !== T.FUNGUS) continue;
        w.hp[i] -= 1;
        if (w.hp[i] <= 0) {
          w.hp[i] = 0;
          w.type[i] = T.EMPTY;
          w.burning[i] = 0;
          this.fungusCount--;
          this.discCells.delete(i);
          w.markDirty();
          w.markMotherDirty();
        }
      }
      this.invalidateFrontier();
    }

    /**
     * 断连块诞生新母体：
     * 在断连区域几何中心附近选一格变为新母体，初始血量 50，
     * 继承来源母体的记忆和 Q 表快照；此后该连通块归新母体，不再断连消亡。
     */
    spawnNewMother(disconnected) {
      const c = this.cfg, w = this.world;
      if (!disconnected.size) return;

      /* 几何中心 */
      let sx = 0, sy = 0, cnt = 0;
      for (const i of disconnected) {
        sx += i % w.cols; sy += (i / w.cols) | 0; cnt++;
      }
      const cx = sx / cnt, cy = sy / cnt;

      let target = -1, bestD = Infinity;
      for (const i of disconnected) {
        const x = i % w.cols, y = (i / w.cols) | 0;
        const d = Math.hypot(x - cx, y - cy);
        if (d < bestD) { bestD = d; target = i; }
      }
      if (target < 0) return;

      const x = target % w.cols, y = (target / w.cols) | 0;

      /* 继承来源母体的记忆与 Q 表快照（来源 = 离该位置最近的母体） */
      w.ensureMotherDist();
      let srcBrain = null;
      let srcMi = -1, srcD = Infinity;
      for (let mi = 0; mi < w.mothers.length; mi++) {
        const m = w.mothers[mi];
        if (!m.alive) continue;
        const d = Math.max(Math.abs(m.x - x), Math.abs(m.y - y));
        if (d < srcD) { srcD = d; srcMi = mi; }
      }
      if (srcMi >= 0 && w.mothers[srcMi].brain) {
        srcBrain = w.mothers[srcMi].brain.clone();
      } else {
        srcBrain = new FG.Brain(c, w.n, this.agent.stateCount);
      }

      /* 该格变为母体 */
      w.type[target] = T.MOTHER;
      w.hp[target] = c.MOTHER_HP_NEW;
      w.burning[target] = 0;
      this.fungusCount++;
      w.addMother(x, y, c.MOTHER_HP_NEW, srcBrain);

      this.discCells = new Set();
      this.discTimer = 0;
      w.markDirty();
      w.markMotherDirty();

      /* 立即让新母体接管周围菌格并观测一次，避免迟缓 */
      this.cellOwner = null;
      this._ownerAge = 0;
      this.analyzeConnectivity();
      this.invalidateFrontier();
      this._frontierCache = null;
      if (srcBrain) srcBrain._fieldDirty = true;
      this.updatePerception();

      this.pushLog(`[断连] 断连区域诞生了新母体（${x},${y}），血量 ${c.MOTHER_HP_NEW}`, 'log-special');
      this.emit('newmother', { x, y });
      this.growPulse(false);/* 新母体立即生长一次，避免出生后第一拍显得迟缓 */
    }

    /**
     * 母体连接检测与共享：
     *   · 两个母体的菌块重新连上 → 进入 3 秒连接窗口
     *   · 连接处菌格显示 "！"，生长速度 2 倍、选点大幅倾向连接处
     *   · 玩家清除全部连接处菌格 → 断开，取消 2 倍与倾向
     *   · 3 秒未清除 → 两母体共享视野与 Q 表知识，整体 1.5 倍，血量提升至 150
     */
    checkLink() {
      const c = this.cfg, w = this.world;
      const { connected, linkCells, perMother } = this.analyzeConnectivity();

      if (!connected.length) {
        /* 没有连接 */
        if (this.linkActive) {
          this.linkActive = false;
          this.linkTimer = 0;
          this.linkCells = new Set();
          this.pushLog('[连接] 母体连接已被切断', 'log-special');
          this.emit('link', { active: false, shared: false, cells: this.linkCells, timer: 0 });
        }
        /* 断开 → 清空本次连接会话，下次再连才重新提示 */
        this.linkSessionActive.clear();
        /* 合体后被切断 → 各自保留共同知识，之后独立学习 */
        if (this.sharedGroups.length) this.checkSharedCut(perMother);
        return;
      }

      /* 生成母体对 key，用于判断同一段连接是否已经提示过 */
      const pairKey = connected
        .map(p => p.slice().sort((x, y) => x - y).join('-'))
        .join('|');

      /* 已连接 */
      if (!this.linkActive) {
        /* 同一会话已经提示/建立过 → 不重复弹窗、不重开倒计时 */
        if (this.linkSessionActive.has(pairKey)) {
          this.linkCells = linkCells;
          return;
        }
        this.linkSessionActive.add(pairKey);
        this.linkActive = true;
        this.linkTimer = c.LINK_WINDOW;
        this.linkCells = linkCells;
        this.linkAttempted = true;
        this.pushLog(
          `[连接] 母体连接已形成！请在 ${c.LINK_WINDOW} 秒内清除全部连接处菌体`,
          'log-warn'
        );
        this.emit('link', { active: true, shared: false, cells: this.linkCells, timer: this.linkTimer });
        return;
      }

      /* 更新连接处菌格（玩家清除后集合会缩小） */
      this.linkCells = linkCells;

      this.linkTimer -= c.LINK_CHECK_INTERVAL;
      if (this.linkTimer <= 0) {
        this.shareMothers(connected);
      } else {
        this.emit('link', { active: true, shared: false, cells: this.linkCells, timer: this.linkTimer });
      }
    }

    /** 两母体共享视野与 Q 表知识 */
    shareMothers(connected) {
      const c = this.cfg, w = this.world;
      const [a, b] = connected[0];
      const ma = w.mothers[a], mb = w.mothers[b];
      if (!ma || !mb || !ma.alive || !mb.alive) return;

      /* 共享：合并两个 Brain（视野 + Q 表），之后指向同一个 Brain */
      if (!ma.brain) ma.brain = new FG.Brain(c, w.n, this.agent.stateCount);
      if (!mb.brain) mb.brain = new FG.Brain(c, w.n, this.agent.stateCount);
      ma.brain.mergeWith(mb.brain);
      mb.brain = ma.brain;

      /* 血量提升至 150 */
      ma.hp = c.MOTHER_HP_SHARED;
      mb.hp = c.MOTHER_HP_SHARED;
      w.hp[w.idx(ma.x, ma.y)] = c.MOTHER_HP_SHARED;
      w.hp[w.idx(mb.x, mb.y)] = c.MOTHER_HP_SHARED;

      this.sharedGroups.push([a, b]);
      this._hasSharedBefore = true;

      this.linkActive = false;
      this.linkTimer = 0;
      this.linkCells = new Set();

      this.pushLog('[连接] 母体已合体：共享视野与知识，整体生长提速', 'log-special');
      this.emit('link', { active: false, shared: true, cells: this.linkCells, timer: 0 });
      this.invalidateFrontier();
    }

    /** 合体后被切断 → 各自保留共同知识，之后独立学习 */
    checkSharedCut(perMother) {
      const w = this.world;
      const still = [];
      for (const [a, b] of this.sharedGroups) {
        const ma = w.mothers[a], mb = w.mothers[b];
        if (!ma || !mb || !ma.alive || !mb.alive) continue;
        const sa = perMother.get(a), sb = perMother.get(b);
        let overlap = false;
        if (sa && sb) {
          for (let i = 0; i < w.n; i++) if (sa[i] && sb[i]) { overlap = true; break; }
        }
        if (overlap) { still.push([a, b]); continue; }
        /* 被切断 → 各自保留共同知识，之后独立学习（各自一份 Brain） */
        if (ma.brain) {
          ma.brain = ma.brain.clone();
          mb.brain = ma.brain.clone();
        }
        this.pushLog('[连接] 合体被切断，两母体各自保留共同知识并独立学习', 'log-special');
      }
      this.sharedGroups = still;
    }

    /* ==================== 生长脉冲 ==================== */
    /**
     * 计算某生长点「可以往哪几个方向长」的位掩码（bit a = 动作 a 合法）。
     *
     * 无效动作掩码：长进自己的身体 / 越界在物理上不可能，
     * 不是策略选择，让 Q 表去学这些纯属浪费样本
     * （实测未加掩码时 97% 的决策是"撞菌体"）。
     *
     * 注意「火」不算非法 —— 踩火是真实的策略选择，
     * 要靠 -8 的惩罚让智能体学会避开。
     */
    legalMask(site) {
      const w = this.world;
      let mask = 0;
      for (let a = 0; a < 4; a++) {
        const nx = site.x + DIRV[a][0], ny = site.y + DIRV[a][1];
        if (!w.inBounds(nx, ny)) continue;
        const j = w.idx(nx, ny);
        const t = w.type[j];
        if (t === T.FUNGUS || t === T.MOTHER) continue;   /* 长进自己身体 → 非法 */
        mask |= (1 << a);
      }
      return mask;
    }

    growPulse(silent) {
      const c = this.cfg, w = this.world;
      const sites = this.collectFrontier();
      if (!sites.length) return null;

      /* 刷新记忆（菌体自身的感知），让状态里的"水源方位"是最新的 */
      this.updatePerception(sites);

      let result = null;
      for (let k = 0; k < c.GROWTH_PER_PULSE; k++) {
        result = this.growOnce(sites, silent);
        if (!result) break;
        this.invalidateFrontier();
      }
      return result;
    }

    growOnce(sites, silent) {
      const c = this.cfg, w = this.world;

      /* --- 选生长点 ---
       * 评分 = 已学习的 Q 值 + 趋水邻近度 + 连接处加权
       */
      const sample = [];
      const maxSample = 60;
      if (sites.length <= maxSample) sample.push(...sites);
      else {
        for (let k = 0; k < maxSample; k++) {
          sample.push(sites[Math.floor(Math.random() * sites.length)]);
        }
      }

      let best = null, bestScore = -Infinity;
      for (const s of sample) {
        const brain = this.brainFor(s);
        if (!brain) continue;
        const mask = this.legalMask(s);
        if (!mask) continue;
        const st = this.agent.encode(w, s, brain);
        /* 只在合法方向里取最大 Q 值 —— 非法方向的 Q 值没有意义 */
        let v = -Infinity;
        for (let a = 0; a < 4; a++) {
          if (!(mask & (1 << a))) continue;
          const q = brain.q[st * 4 + a];
          if (q > v) v = q;
        }
        let score = v + this.agent.waterProximity(w, s, brain);
        /* 连接处大幅加权 —— AI 会主动往连接处生长 */
        if (this.linkCells.size && this.linkCells.has(w.idx(s.x, s.y))) {
          score += c.LINK_SITE_BIAS;
        }
        if (score > bestScore) { bestScore = score; best = { site: s, state: st, brain }; }
      }
      if (!best) return null;

      /* ε-greedy：多数时候选最优的少数几个点，偶尔全随机（保证探索） */
      if (Math.random() >= this.agent.epsilon && sample.length > 1) {
        const ranked = [];
        for (const s of sample) {
          const brain = this.brainFor(s);
          if (!brain) continue;
          const mask = this.legalMask(s);
          if (!mask) continue;
          const st = this.agent.encode(w, s, brain);
          let v = -Infinity;
          for (let a = 0; a < 4; a++) {
            if (!(mask & (1 << a))) continue;
            const q = brain.q[st * 4 + a];
            if (q > v) v = q;
          }
          v += this.agent.waterProximity(w, s, brain);
          if (this.linkCells.size && this.linkCells.has(w.idx(s.x, s.y))) v += c.LINK_SITE_BIAS;
          ranked.push({ s, st, brain, v, mask });
        }
        ranked.sort((a, b) => b.v - a.v);
        if (ranked.length) {
          const pick = ranked[Math.floor(Math.random() * Math.min(3, ranked.length))];
          best = { site: pick.s, state: pick.st, brain: pick.brain, mask: pick.mask };
        }
      }

      const site = best.site;
      const state = best.state;
      const brain = best.brain;
      const mask = best.mask !== undefined ? best.mask : this.legalMask(site);

      /* --- 选方向（只在合法方向里选） --- */
      const chosen = this.agent.chooseAction(brain, state, mask);
      const action = chosen.action;
      const explore = chosen.explore;

      const d = DIRV[action];
      const nx = site.x + d[0], ny = site.y + d[1];

      let reward = c.R_TIME;
      let event = '';
      let nextSite = site;

      const inB = w.inBounds(nx, ny);
      const targetIdx = inB ? w.idx(nx, ny) : -1;
      const memKind = targetIdx >= 0 ? this.memKindOf(brain, targetIdx) : -1;

      /* 是否在连接处生长 —— 连接处 2 倍生长 + 高正反馈 */
      const atLink = this.linkCells.size > 0 && this.linkCells.has(targetIdx);

      if (!inB) {
        reward += c.R_OUT_OF_BOUNDS;
        event = '撞边界';
      } else if (w.fireLevel[targetIdx] > 0) {
        reward += c.R_HIT_FIRE;
        event = '撞火';
      } else if (w.type[targetIdx] === T.FUNGUS || w.type[targetIdx] === T.MOTHER) {
        reward += c.R_BLOCKED;
        event = '撞菌体';
      } else {
        /* --- 成功扩展 --- */
        const tgt = w.type[targetIdx];
        if (tgt === T.WATER) {
          reward += c.R_WATER;
          event = '碰水回血';
          w.type[targetIdx] = T.FUNGUS;
          w.hp[targetIdx] = c.FUNGUS_HP;
          const pid = w.poolId[targetIdx];
          w.poolId[targetIdx] = -1;
          w.waterBudget[targetIdx] = 0;
          if (pid > 0) {
            const pool = w.pools.get(pid);
            if (pool) { pool.alive--; pool.covered++; if (pool.alive <= 0) w.pools.delete(pid); }
          }
          this.fungusCount++;
          const k = this.waterList.indexOf(targetIdx);
          if (k >= 0) this.waterList.splice(k, 1);
        } else if (tgt === T.WOOD) {
          reward += c.R_WOOD;
          event = '扩展到木';
          if (w.isHot(nx, ny)) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const sx = nx + dx, sy = ny + dy;
                if (!w.inBounds(sx, sy)) continue;
                const si = w.idx(sx, sy);
                w.smoke[si] = Math.max(w.smoke[si], c.SMOKE_TIME);
              }
            }
            w.type[targetIdx] = T.EMPTY;
            this.fungusCount--;
            reward += c.R_SMOKE;
            event = '燃木造烟';
          } else {
            w.type[targetIdx] = T.FUNGUS;
            w.hp[targetIdx] = c.FUNGUS_HP;
            this.fungusCount++;
          }
        } else {
          reward += c.R_GROW;
          event = '正常扩展';
          w.type[targetIdx] = T.FUNGUS;
          w.hp[targetIdx] = c.FUNGUS_HP;
          this.fungusCount++;
        }

        nextSite = { x: nx, y: ny };

        /* 连接处生长 → 高正反馈（首次连接最强，再次尝试为中等） */
        if (atLink) {
          const linkReward = this._hasSharedBefore ? c.R_LINK_RETRY : c.R_LINK_FIRST;
          reward += linkReward;
          event += ' + 连接处生长';
        }

        /* 趋水正反馈 */
        const distBefore = this.agent.waterDistance(w, site, brain);
        const distAfter = this.agent.waterDistance(w, nextSite, brain);
        if (distBefore > 0 && distAfter > 0 && distAfter < distBefore) {
          reward += c.R_APPROACH;
          event += ' + 趋近水源';
        }

        /* 朝热源 */
        if (w.isHot(nx, ny)) {
          reward += c.R_TOWARD_HEAT;
          event += ' + 朝热源';
        }
        /* 记忆扑空 */
        if (memKind === FG.T.WATER && tgt !== T.WATER) {
          reward += c.R_STALE;
          event += ' + 记忆扑空';
        }
        /* 新视野 */
        if (targetIdx >= 0 && !brain.memSeen[targetIdx]) {
          reward += c.R_DISCOVER;
          event += ' + 发现新地';
        }

        w.markDirty();
        w.markMotherDirty();
        this.invalidateFrontier();
      }

      /* 母体受威胁惩罚 */
      if (this.motherThreatened()) {
        reward += c.R_THREAT;
        event += ' + 母体受威胁';
      }

      /* 势函数塑形 */
      reward += this.agent.shaping(w, site, nextSite, brain);

      const nextState = this.agent.encode(w, nextSite, brain);
      const dq = this.agent.learn(brain, state, action, reward, nextState);

      this.emit('decision', {
        site: { x: site.x, y: site.y },
        next: { x: nextSite.x, y: nextSite.y },
        action, explore, reward, dq, event,
        state, nextState,
      });

      if (!silent) {
        const arrow = ['↑', '↓', '←', '→'][action];
        const cls = reward > 0 ? 'log-pos' : reward < 0 ? 'log-neg' : '';
        const expTag = explore ? '<span class="log-explore">[探索]</span>' : '[利用]';
        const text =
          `#${this.agent.steps} (${site.x},${site.y})${arrow}→(${nextSite.x},${nextSite.y}) ` +
          `R=${reward.toFixed(1)} ΔQ=${dq.toFixed(3)} | ${event}`;
        this.pushLog(text, cls);
        this.emit('log', { text, cls });
      }

      /* 连接处 2 倍生长：同一生长点额外再长一次 */
      if (atLink && event && !event.startsWith('撞')) {
        this.growOnce(sites, silent);
      }

      return { reward, event };
    }

    /** 取该生长点所属母体的 Brain */
    brainFor(site) {
      const w = this.world;
      const mi = w.motherOf[w.idx(site.x, site.y)];
      if (mi >= 0 && w.mothers[mi] && w.mothers[mi].brain) return w.mothers[mi].brain;
      /* 普通菌格 → 找最近的存活母体所属的 Brain */
      let best = null, bestD = Infinity;
      for (let i = 0; i < w.mothers.length; i++) {
        const m = w.mothers[i];
        if (!m.alive || !m.brain) continue;
        const d = Math.max(Math.abs(m.x - site.x), Math.abs(m.y - site.y));
        if (d < bestD) { bestD = d; best = m.brain; }
      }
      return best;
    }

    memKindOf(brain, i) {
      if (brain.memFire[i]) return 5;
      return brain.memType[i];
    }

    motherThreatened() {
      const w = this.world;
      for (const m of w.mothers) {
        if (!m.alive) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const nx = m.x + dx, ny = m.y + dy;
            if (!w.inBounds(nx, ny)) continue;
            if (w.fireLevel[w.idx(nx, ny)] > 0) return true;
          }
        }
      }
      return false;
    }

    /**
     * 可扩展的前沿格（有至少一个可扩展邻居的菌格）
     * 断连菌格不作为候选（不能继续扩张）。支持多母体。
     */
    collectFrontier() {
      /* 归属信息来自连通性分析，先确保它是最新的 */
      this.ensureOwnership();
      if (this._frontierCache && !this._frontierDirty) return this._frontierCache;
      const w = this.world;
      const out = [];
      for (let i = 0; i < w.n; i++) {
        const t = w.type[i];
        if (t !== T.FUNGUS && t !== T.MOTHER) continue;
        /* 断连菌格不扩张 */
        if (this.discCells.size && this.discCells.has(i)) continue;
        const x = i % w.cols, y = (i / w.cols) | 0;
        for (let a = 0; a < 4; a++) {
          const nx = x + DIRV[a][0], ny = y + DIRV[a][1];
          if (!w.inBounds(nx, ny)) continue;
          const j = w.idx(nx, ny);
          const tt = w.type[j];
          if (tt === T.EMPTY || tt === T.WATER || tt === T.WOOD) {
            /* 归属母体：优先用连通性分析的结果；
               新长出、尚未并入任何连通块的格子 → 归给最近的存活母体 */
            let owner = this.cellOwner ? this.cellOwner[i] : -1;
            if (owner < 0) owner = this.nearestAliveMother(x, y);
            out.push({ x, y, mi: owner });
            break;
          }
        }
      }
      this._frontierCache = out;
      this._frontierDirty = false;
      return out;
    }

    /** 最近的存活母体索引（找不到返回 -1） */
    nearestAliveMother(x, y) {
      const w = this.world;
      let best = -1, bestD = Infinity;
      for (let i = 0; i < w.mothers.length; i++) {
        const m = w.mothers[i];
        if (!m.alive) continue;
        const d = Math.max(Math.abs(m.x - x), Math.abs(m.y - y));
        if (d < bestD) { bestD = d; best = i; }
      }
      return best;
    }

    /** 菌体形态变化后调用，使前沿缓存失效 */
    invalidateFrontier() { this._frontierDirty = true; }

    /**
     * 确保格子归属（cellOwner）是最新的。
     * 归属由连通性分析得出 —— 缓存一小段时间即可，
     * 因为归属变化远慢于菌体形态变化。
     */
    ensureOwnership() {
      if (this._ownerAge === undefined) this._ownerAge = 0;
      this._ownerAge += this.cfg.DISCONNECT_CHECK_INTERVAL;
      if (this.cellOwner && this._ownerAge < this.cfg.DISCONNECT_CHECK_INTERVAL) return;
      this._ownerAge = 0;
      this.analyzeConnectivity();
    }

    /**
     * 记忆更新：每个存活母体只能感知「自己」和「自己菌块前沿」周围 8 格。
     * 这是信息不对等的关键 —— AI 看不到全图。
     *
     * 分组依据是「格子归属」（cellOwner，来自连通性分析）：
     *   每个菌格属于某个母体的连通块，只有该母体能观测它。
     */
    updatePerception(sites) {
      const c = this.cfg, w = this.world;
      for (const m of w.mothers) {
        if (!m.alive || !m.brain) continue;
        w.observeInto(m.brain, m.x, m.y, c.SIGHT);
      }
      if (sites && sites.length) {
        /* 按归属母体分组，各自观测自己菌块的前沿 */
        const byMother = new Map();
        for (const s of sites) {
          const mi = s.mi;
          if (mi < 0) continue;
          if (!byMother.has(mi)) byMother.set(mi, []);
          byMother.get(mi).push(s);
        }
        for (const [mi, list] of byMother) {
          const m = w.mothers[mi];
          if (!m || !m.alive || !m.brain) continue;
          const MAX_CENTERS = 24;
          if (list.length <= MAX_CENTERS) {
            for (const s of list) w.observeInto(m.brain, s.x, s.y, c.SIGHT);
          } else {
            const step = list.length / MAX_CENTERS;
            for (let k = 0; k < MAX_CENTERS; k++) {
              const s = list[Math.floor(k * step)];
              w.observeInto(m.brain, s.x, s.y, c.SIGHT);
            }
          }
        }
      }
    }

    pushLog(text, cls) {
      this.log.push({ text, cls });
      if (this.log.length > this.logLimit) this.log.shift();
    }
  }

  FG.Sim = Sim;
  if (typeof module !== 'undefined' && module.exports) module.exports = FG.Sim;
})(typeof globalThis !== 'undefined' ? globalThis : this);
