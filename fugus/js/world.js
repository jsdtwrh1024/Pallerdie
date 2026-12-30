/**
 * world.js — 网格世界：地图生成、格子状态、距离场、多母体
 * 不依赖 DOM，可在 Node 中直接跑（用于无头测试）。
 */
(function (root) {
  const FG = root.FG = root.FG || {};

  const T = { EMPTY: 0, FUNGUS: 1, WATER: 2, WOOD: 3, MOTHER: 4 };
  FG.T = T;

  /* ---------- 可复现随机数 ---------- */
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  FG.mulberry32 = mulberry32;

  /* ---------- 格子哈希：给每格稳定的随机纹理 ---------- */
  function hash2(x, y) {
    let h = x * 374761393 + y * 668265263;
    h = (h ^ (h >> 13)) * 1274126177;
    return ((h ^ (h >> 16)) >>> 0) / 4294967296;
  }
  FG.hash2 = hash2;

  class World {
    constructor(cfg, seed) {
      this.cfg = cfg;
      this.cols = cfg.COLS;
      this.rows = cfg.ROWS;
      this.n = this.cols * this.rows;
      this.rnd = mulberry32(seed >>> 0);

      /* 基础地形 */
      this.type = new Uint8Array(this.n);
      /* 浮点血量：火焰蔓延的伤害系数为 1/2、1/4、1/8，需要小数精度 */
      this.hp = new Float32Array(this.n);
      /* 燃烧 */
      this.burning = new Uint8Array(this.n);
      this.burnAge = new Float32Array(this.n);
      this.burnAcc = new Float32Array(this.n);
      /* 火焰蔓延代数：0 = 直接被火点燃，1/2/3 = 蔓延代数（伤害逐代减半） */
      this.burnGen = new Uint8Array(this.n);
      /* 火源 */
      this.fireLevel = new Uint8Array(this.n);
      this.fireLife = new Float32Array(this.n);
      this.firePhase = new Uint8Array(this.n);
      /* 覆盖物 */
      this.smoke = new Float32Array(this.n);
      this.fog = new Float32Array(this.n);
      /* 水池 */
      this.poolId = new Int16Array(this.n);
      this.waterBudget = new Int16Array(this.n);
      this.pools = new Map();
      /* 母体列表（支持多母体） */
      this.mothers = [];                        // [{x, y, hp, alive, brain}]
      this.motherOf = new Int16Array(this.n).fill(-1); // 格 → 母体索引
      /* 距离场 */
      this._distDirty = true;
      this._motherDistDirty = true;
      this.distToFungus = new Int16Array(this.n);
      this.depthFromEdge = new Int16Array(this.n);
      this.motherDist = new Int16Array(this.n); // 到最近存活母体的切比雪夫距离

      this.generate();
    }

    idx(x, y) { return y * this.cols + x; }
    inBounds(x, y) { return x >= 0 && x < this.cols && y >= 0 && y < this.rows; }
    get(x, y) { return this.type[y * this.cols + x]; }

    /* ================= 母体 ================= */
    get mother() { return this.mothers[0] || null; }
    get motherHp() { return this.mothers.length ? this.mothers[0].hp : 0; }
    get aliveMothers() { return this.mothers.filter(m => m.alive); }

    /**
     * 新增一个母体。
     * @param {number} x @param {number} y @param {number} hp
     * @param {object} brain 该母体的 Brain（可为 null，之后再挂）
     */
    addMother(x, y, hp, brain) {
      const m = { x, y, hp, alive: true, brain: brain || null };
      const idx = this.mothers.length;
      this.mothers.push(m);
      const i = this.idx(x, y);
      this.type[i] = T.MOTHER;
      this.hp[i] = hp;
      this.motherOf[i] = idx;
      this.markDirty();
      this.markMotherDirty();
      return m;
    }

    /** 母体死亡：格子变为空地 */
    killMother(mi) {
      const m = this.mothers[mi];
      if (!m) return;
      m.alive = false;
      const i = this.idx(m.x, m.y);
      this.type[i] = T.EMPTY;
      this.hp[i] = 0;
      this.motherOf[i] = -1;
      this.burning[i] = 0;
      this.markDirty();
      this.markMotherDirty();
    }

    /* ================= 地图生成 ================= */
    generate() {
      const c = this.cfg;
      this.type.fill(T.EMPTY);
      this.poolId.fill(-1);
      this.waterBudget.fill(0);
      this.mothers = [];
      this.motherOf.fill(-1);
      this.pools.clear();

      /* 母体位置随机（但不在地图边缘，留出生长空间） */
      const mcx = 12 + Math.floor(this.rnd() * (this.cols - 24));
      const mcy = 10 + Math.floor(this.rnd() * (this.rows - 20));

      /* 水：聚集成若干水池，形状不规则，避开母体与初始菌落 */
      const poolCount = 10;
      const minDist = c.INIT_RADIUS + 11;
      for (let i = 0; i < poolCount; i++) {
        let cx, cy, tries = 0;
        do {
          cx = 8 + Math.floor(this.rnd() * (this.cols - 16));
          cy = 8 + Math.floor(this.rnd() * (this.rows - 16));
          tries++;
        } while (tries < 60 && Math.hypot(cx - mcx, cy - mcy) < minDist);
        const radius = 4 + Math.floor(this.rnd() * 6);
        const id = this.pools.size + 1;
        const cells = [];
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            const x = cx + dx, y = cy + dy;
            if (!this.inBounds(x, y)) continue;
            const i2 = this.idx(x, y);
            if (this.type[i2] !== T.EMPTY) continue;
            const dist = Math.hypot(dx, dy) + (this.rnd() - 0.5) * 1.8;
            if (dist > radius) continue;
            this.type[i2] = T.WATER;
            this.poolId[i2] = id;
            this.waterBudget[i2] = c.WATER_HP;
            cells.push(i2);
          }
        }
        if (cells.length) {
          this.pools.set(id, { total: cells.length, alive: cells.length, covered: 0, absorbT: -1 });
        }
      }

      /* 木：随机散落，5px(≈1 格) 内小概率长出第二棵 */
      for (let i = 0; i < 120; i++) {
        const x = Math.floor(this.rnd() * this.cols);
        const y = Math.floor(this.rnd() * this.rows);
        const i2 = this.idx(x, y);
        if (this.type[i2] !== T.EMPTY) continue;
        this.type[i2] = T.WOOD;
        if (this.rnd() < 0.35) {
          const nx = x + (this.rnd() < 0.5 ? 1 : -1);
          const ny = y + (this.rnd() < 0.5 ? 1 : -1);
          if (this.inBounds(nx, ny)) {
            const i3 = this.idx(nx, ny);
            if (this.type[i3] === T.EMPTY) this.type[i3] = T.WOOD;
          }
        }
      }

      /* 母体 + 初始菌落（只允许近似圆形，不做预扩张、不预碰水） */
      this.addMother(mcx, mcy, c.MOTHER_HP, null);
      for (let dy = -c.INIT_RADIUS; dy <= c.INIT_RADIUS; dy++) {
        for (let dx = -c.INIT_RADIUS; dx <= c.INIT_RADIUS; dx++) {
          const x = mcx + dx, y = mcy + dy;
          if (!this.inBounds(x, y)) continue;
          const i2 = this.idx(x, y);
          if (this.type[i2] !== T.EMPTY) continue;
          /* 轻微不规则（±0.35 格），保证轮廓仍近似圆 */
          const dist = Math.hypot(dx, dy) + (this.rnd() - 0.5) * 0.7;
          if (dist > c.INIT_RADIUS) continue;
          this.type[i2] = T.FUNGUS;
          this.hp[i2] = c.FUNGUS_HP;
        }
      }
      this.markDirty();
    }

    /**
     * 把中心点周围 sight 半径内的真实情况写入某个 Brain 的记忆。
     * 每个母体有独立的 Brain，因此"谁在观测"决定"谁能看到什么"。
     */
    observeInto(brain, cx, cy, sight) {
      if (!brain) return;
      let changed = false;
      for (let dy = -sight; dy <= sight; dy++) {
        for (let dx = -sight; dx <= sight; dx++) {
          const x = cx + dx, y = cy + dy;
          if (!this.inBounds(x, y)) continue;
          const i = this.idx(x, y);
          const t = this.type[i];
          const newType = t === T.MOTHER ? T.FUNGUS : t;
          const newFire = this.fireLevel[i] > 0 ? 1 : 0;
          /* 只有内容真的变了才记为变化 —— 避免频繁触发距离场重建 */
          if (!brain.memSeen[i] || brain.memType[i] !== newType || brain.memFire[i] !== newFire) {
            changed = true;
          }
          brain.memType[i] = newType;
          brain.memFire[i] = newFire;
          brain.memSeen[i] = 1;
          brain.memAge[i] = 0;
        }
      }
      if (changed) {
        brain.memVersion++;
        brain._fieldDirty = true;
      }
    }

    /* ================= 距离场 ================= */
    markDirty() { this._distDirty = true; }
    markMotherDirty() { this._motherDistDirty = true; }

    ensureDistances() {
      this.ensureMotherDist();
      if (!this._distDirty) return;
      this._distDirty = false;
      const { cols, rows, n } = this;

      /* 1) 多源 BFS：到最近菌体格的切比雪夫距离（8 邻域） */
      const dist = this.distToFungus;
      dist.fill(-1);
      const queue = new Int32Array(n);
      let head = 0, tail = 0;
      for (let i = 0; i < n; i++) {
        const t = this.type[i];
        if (t === T.FUNGUS || t === T.MOTHER) { dist[i] = 0; queue[tail++] = i; }
      }
      if (tail === 0) {
        dist.fill(9999);
      } else {
        while (head < tail) {
          const i = queue[head++];
          const x = i % cols, y = (i / cols) | 0;
          const d = dist[i];
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (!dx && !dy) continue;
              const nx = x + dx, ny = y + dy;
              if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
              const j = ny * cols + nx;
              if (dist[j] !== -1) continue;
              dist[j] = d + 1;
              queue[tail++] = j;
            }
          }
        }
        for (let i = 0; i < n; i++) if (dist[i] === -1) dist[i] = 9999;
      }

      /* 2) 内深度：从菌体外缘向内数层（母体在最深处） */
      const depth = this.depthFromEdge;
      depth.fill(-1);
      const inner = new Int32Array(n);
      let h2 = 0, t2 = 0;
      for (let i = 0; i < n; i++) {
        const t = this.type[i];
        if (t !== T.FUNGUS && t !== T.MOTHER) continue;
        const x = i % cols, y = (i / cols) | 0;
        let isEdge = false;
        for (let dy = -1; dy <= 1 && !isEdge; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (!this.inBounds(nx, ny)) { isEdge = true; break; }
            const j = this.idx(nx, ny);
            const tt = this.type[j];
            if (tt !== T.FUNGUS && tt !== T.MOTHER) { isEdge = true; break; }
          }
        }
        if (isEdge) { depth[i] = 0; inner[t2++] = i; }
      }
      while (h2 < t2) {
        const i = inner[h2++];
        const x = i % cols, y = (i / cols) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (!this.inBounds(nx, ny)) continue;
            const j = this.idx(nx, ny);
            const tt = this.type[j];
            if (tt !== T.FUNGUS && tt !== T.MOTHER) continue;
            if (depth[j] !== -1) continue;
            depth[j] = depth[i] + 1;
            inner[t2++] = j;
          }
        }
      }
      for (let i = 0; i < n; i++) if (depth[i] === -1) depth[i] = 9999;

      /* 3) 到最近存活母体的切比雪夫距离（保护圈判断用） */
      this.ensureMotherDist();
    }

    /** 只重算母体距离场（断连判定高频调用，避免连带重算其他场） */
    ensureMotherDist() {
      if (!this._motherDistDirty) return;
      this._motherDistDirty = false;
      const { cols, rows, n } = this;
      const md = this.motherDist;
      md.fill(9999);
      const alive = this.aliveMothers;
      if (!alive.length) return;
      /* 切比雪夫距离 = max(|dx|,|dy|)，八邻域 BFS 即可求出 */
      const queue = new Int32Array(n);
      let head = 0, tail = 0;
      for (const m of alive) {
        const i = this.idx(m.x, m.y);
        md[i] = 0;
        queue[tail++] = i;
      }
      while (head < tail) {
        const i = queue[head++];
        const x = i % cols, y = (i / cols) | 0;
        const d = md[i];
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
            const j = ny * cols + nx;
            if (md[j] <= d + 1) continue;
            md[j] = d + 1;
            queue[tail++] = j;
          }
        }
      }
    }

    /* ================= 查询 ================= */
    isFungus(i) { const t = this.type[i]; return t === T.FUNGUS || t === T.MOTHER; }

    /** 火源等级对应的作用形状（相对火源中心的偏移集合） */
    fireShape(level) {
      switch (level) {
        case 1: return [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]];
        case 2:
        case 3: return [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1],
                         [-1, -1], [1, -1], [-1, 1], [1, 1]];
        default: return [];
      }
    }

    /** 某个火源作用到的格子（含额外外扩 extra） */
    fireHits(x, y, extra) {
      const out = [];
      const seen = new Set();
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const sx = x + dx, sy = y + dy;
          if (!this.inBounds(sx, sy)) continue;
          const si = this.idx(sx, sy);
          const lv = this.fireLevel[si];
          if (!lv) continue;
          for (const [ox, oy] of this.fireShape(lv)) {
            const hx = sx + ox, hy = sy + oy;
            if (!this.inBounds(hx, hy)) continue;
            const hi = this.idx(hx, hy);
            if (seen.has(hi)) continue;
            if (extra) {
              for (let ey = -extra; ey <= extra; ey++) {
                for (let ex = -extra; ex <= extra; ex++) {
                  const gx = hx + ex, gy = hy + ey;
                  if (!this.inBounds(gx, gy)) continue;
                  const gi = this.idx(gx, gy);
                  if (!seen.has(gi)) { seen.add(gi); out.push(gi); }
                }
              }
            } else {
              seen.add(hi); out.push(hi);
            }
          }
        }
      }
      return out;
    }

    /** 火源是否影响到 (x,y) */
    fireAffects(x, y, extra) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const sx = x + dx, sy = y + dy;
          if (!this.inBounds(sx, sy)) continue;
          const lv = this.fireLevel[this.idx(sx, sy)];
          if (!lv) continue;
          for (const [ox, oy] of this.fireShape(lv)) {
            const hx = sx + ox, hy = sy + oy;
            if (!this.inBounds(hx, hy)) continue;
            if (extra) {
              if (Math.max(Math.abs(hx - x), Math.abs(hy - y)) <= extra) return true;
            } else if (hx === x && hy === y) return true;
          }
        }
      }
      return false;
    }

    /** 该格是否是"热区"：火作用区外扩 1 格 */
    isHot(x, y) { return this.fireAffects(x, y, 1); }

    /**
     * 目标格到最近存活母体的切比雪夫距离。
     *
     * 直接遍历全部存活母体计算，不依赖距离场缓存 ——
     * 距离场在母体增删后需要重算，直接算保证判定永远准确。
     */
    motherSafeDistance(x, y) {
      let best = Infinity;
      for (const m of this.mothers) {
        if (!m.alive) continue;
        const d = Math.max(Math.abs(x - m.x), Math.abs(y - m.y));
        if (d < best) best = d;
      }
      return best;
    }

    /**
     * 放火范围判定（新规则）
     *   a) 非菌体非母体（空地/水/木）→ 允许
     *   b) 菌体格 → 允许，但必须在母体保护圈外
     *   c) 母体格本身 → 禁止
     *   d) 到任一存活母体的切比雪夫距离 ≤ MOTHER_SAFE_RADIUS → 禁止
     * 保护圈以「所有存活母体」为准（支持多母体，逐个判断）。
     */
    canPlaceFire(x, y) {
      if (!this.inBounds(x, y)) return false;
      const i = this.idx(x, y);

      /* 母体格本身禁止 */
      if (this.type[i] === T.MOTHER) return false;

      /* 母体保护圈：只有保护圈内仍有菌体（含目标格/邻域）时才禁止；
         玩家烧出破口后，该缺口允许放火 */
      for (const m of this.mothers) {
        if (!m.alive) continue;
        const d = Math.max(Math.abs(x - m.x), Math.abs(y - m.y));
        if (d > this.cfg.MOTHER_SAFE_RADIUS) continue;

        if (this.type[i] === T.FUNGUS) return false;
        if (this.hasFungusNear(x, y, 1)) return false;
      }

      /* 菌体内部（8 邻域全被菌体/母体包围）不允许直接放火，
         只能从外缘普通紫色表层点火 */
      if (this.type[i] === T.FUNGUS) {
        let surrounded = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (!this.inBounds(nx, ny)) continue;
            const t = this.type[this.idx(nx, ny)];
            if (t === T.FUNGUS || t === T.MOTHER) surrounded++;
          }
        }
        if (surrounded >= 8) return false;
      }

      /* 其他位置：菌体外空地/水/木可放，菌体格在保护圈外且非内部纹理可放 */
      return true;
    }

    hasFungusNear(x, y, r) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx, ny = y + dy;
          if (!this.inBounds(nx, ny)) continue;
          const t = this.type[this.idx(nx, ny)];
          if (t === T.FUNGUS || t === T.MOTHER) return true;
        }
      }
      return false;
    }
  }

  FG.World = World;
  if (typeof module !== 'undefined' && module.exports) module.exports = FG.World;
})(typeof globalThis !== 'undefined' ? globalThis : this);
