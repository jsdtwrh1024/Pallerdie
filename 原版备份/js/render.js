/**
 * render.js — Canvas 像素渲染
 * 100×75 逻辑格，每格 8px，画布 800×600。
 * 用离屏 canvas 做像素化放大，保持 image-rendering: pixelated 的锐利感。
 */
(function (root) {
  const FG = root.FG = root.FG || {};
  const T = FG.T;

  /* 调色板：暗色系，菌体用紫、母体用红、水用蓝、火用橙 */
  const C = {
    bg: '#0c0e13',
    ground: '#161a22',
    groundAlt: '#1a1f28',
    fungus: '#8b5cf6',
    fungusDark: '#6d3fd4',
    fungusLight: '#a78bfa',
    mother: '#ef4444',
    motherGlow: '#fca5a5',
    water: '#2b7fc4',
    waterLight: '#4aa3e8',
    wood: '#7c5230',
    woodLight: '#9a6b42',
    fire1: '#ff7300',
    fire2: '#eb690ddd',
    fire3: '#ef4444',
    ember: '#f89a15',
    smoke: '#5b616d',       // 烟 = 灰色
    fog: '#ffffff',         // 雾 = 白色
    heat: '#7c2d12',
    motherHp: '#22c55e',
    link: '#fbbf24',        // 母体连接处标记「！」
    linkText: '#1c1917',
  };

  class Renderer {
    constructor(canvas, cfg) {
      this.cfg = cfg;
      this.cv = canvas;
      this.ctx = canvas.getContext('2d');
      this.ctx.imageSmoothingEnabled = false;
      this.W = cfg.COLS * cfg.CELL;
      this.H = cfg.ROWS * cfg.CELL;

      /* 离屏画布：按格绘制，再放大 —— 保证像素锐利 */
      this.off = document.createElement('canvas');
      this.off.width = cfg.COLS;
      this.off.height = cfg.ROWS;
      this.octx = this.off.getContext('2d');
      this.octx.imageSmoothingEnabled = false;

      this.showHeat = false;
      this.showVision = false;
      this.showQ = false;
      this.time = 0;
    }

    setFlags(f) { Object.assign(this, f); }

    /** 主绘制 */
    draw(sim) {
      const w = sim.world;
      const g = this.octx;
      const COLS = this.cfg.COLS, ROWS = this.cfg.ROWS;

      /* --- 底层：地形 --- */
      g.fillStyle = C.bg;
      g.fillRect(0, 0, COLS, ROWS);

      for (let y = 0; y < ROWS; y++) {
        for (let x = 0; x < COLS; x++) {
          const t = w.type[y * COLS + x];
          if (t === T.WATER) {
            /* 水面带轻微波纹起伏 */
            const wave = Math.sin((x * 0.4) + (y * 0.25) + this.time * 1.6);
            g.fillStyle = wave > 0.3 ? C.waterLight : C.water;
          } else if (t === T.WOOD) {
            g.fillStyle = (x + y) % 3 === 0 ? C.woodLight : C.wood;
          } else if (t === T.EMPTY) {
            g.fillStyle = (x * 7 + y * 13) % 11 === 0 ? C.groundAlt : C.ground;
          } else {
            continue;
          }
          g.fillRect(x, y, 1, 1);
        }
      }

      /* --- 菌体 --- */
      for (let y = 0; y < ROWS; y++) {
        for (let x = 0; x < COLS; x++) {
          const i = y * COLS + x;
          if (w.type[i] !== T.FUNGUS) continue;

          const edge = this.isEdge(w, x, y);
          const h = (x * 31 + y * 17) % 7;

          if (edge) {
            /* 外缘 = 最普通的紫色，可直接放火 */
            g.fillStyle = C.fungus;
          } else {
            /* 内部 = 纹理深浅紫，不可直接放火 */
            g.fillStyle = h < 3 ? C.fungusDark : C.fungusLight;
          }
          g.fillRect(x, y, 1, 1);

          if (sim.discCells && sim.discCells.has(i)) {
            g.fillStyle = 'rgba(251,191,36,0.45)';
            g.fillRect(x, y, 1, 1);
          }
        }
      }

      /* --- 母体（支持多母体） --- */
      for (const m of w.mothers) {
        if (!m.alive) continue;
        const mi = w.idx(m.x, m.y);
        if (w.type[mi] !== T.MOTHER) continue;
        const pulse = 0.5 + 0.5 * Math.sin(this.time * 3);
        g.fillStyle = C.mother;
        g.fillRect(m.x, m.y, 1, 1);
        /* 呼吸光晕 */
        if (pulse > 0.4) {
          g.fillStyle = C.motherGlow;
          g.fillRect(m.x - 1, m.y, 1, 1);
          g.fillRect(m.x + 1, m.y, 1, 1);
          g.fillRect(m.x, m.y - 1, 1, 1);
          g.fillRect(m.x, m.y + 1, 1, 1);
        }
      }

      /* --- 母体保护圈（可视化，玩家才知道哪里不能放火） --- */
      if (this.showSafe) {
        g.fillStyle = 'rgba(239,68,68,0.20)';
        for (const m of w.mothers) {
          if (!m.alive) continue;
          for (let dy = -this.cfg.MOTHER_SAFE_RADIUS; dy <= this.cfg.MOTHER_SAFE_RADIUS; dy++) {
            for (let dx = -this.cfg.MOTHER_SAFE_RADIUS; dx <= this.cfg.MOTHER_SAFE_RADIUS; dx++) {
              const nx = m.x + dx, ny = m.y + dy;
              if (nx < 0 || nx >= COLS || ny < 0 || ny >= ROWS) continue;
              g.fillRect(nx, ny, 1, 1);
            }
          }
        }
      }

      /* --- 火 --- */
      for (let i = 0; i < w.n; i++) {
        const lv = w.fireLevel[i];
        if (!lv) continue;
        const x = i % COLS, y = (i / COLS) | 0;
        const ember = w.firePhase[i] === 1;
        const flicker = (x * 13 + y * 7 + Math.floor(this.time * 12)) % 3 === 0;
        let col;
        if (ember) col = C.ember;
        else if (lv === 1) col = flicker ? C.fire1 : C.fire2;
        else if (lv === 2) col = C.fire2;
        else col = C.fire3;
        g.globalAlpha = 0.72;
        g.fillStyle = col;
        /* 强火是 3×3，绘制时把周围 8 格也涂上 */
        if (lv === 3) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx, ny = y + dy;
              if (nx >= 0 && nx < COLS && ny >= 0 && ny < ROWS) g.fillRect(nx, ny, 1, 1);
            }
          }
        } else {
          g.fillRect(x, y, 1, 1);
        }
        g.globalAlpha = 1;
      }

      /* --- 烟与雾（遮挡玩家视野） --- */
      for (let i = 0; i < w.n; i++) {
        if (w.smoke[i] > 0) {
          const x = i % COLS, y = (i / COLS) | 0;
          g.fillStyle = C.smoke;
          g.fillRect(x, y, 1, 1);
        } else if (w.fog[i] > 0) {
          const x = i % COLS, y = (i / COLS) | 0;
          g.fillStyle = C.fog;
          g.fillRect(x, y, 1, 1);
        }
      }

      /* --- 覆盖层：热区 / AI视野 / Q值热力图 --- */
      if (this.showHeat) {
        for (let y = 0; y < ROWS; y++) {
          for (let x = 0; x < COLS; x++) {
            if (w.isHot(x, y)) {
              g.fillStyle = C.heat;
              g.fillRect(x, y, 1, 1);
            }
          }
        }
      }

      if (this.showVision) {
        /* AI 视野外压暗，直观展示信息不对等。
           多母体时：任一母体见过的格子都不压暗（各自视野不同）。 */
        const seen = this._seenUnion || (this._seenUnion = new Uint8Array(w.n));
        seen.fill(0);
        for (const m of w.mothers) {
          if (!m.alive || !m.brain) continue;
          const b = m.brain.memSeen;
          for (let i = 0; i < w.n; i++) if (b[i]) seen[i] = 1;
        }
        g.globalCompositeOperation = 'multiply';
        for (let y = 0; y < ROWS; y++) {
          for (let x = 0; x < COLS; x++) {
            if (!seen[y * COLS + x]) {
              g.fillStyle = '#40465a';
              g.fillRect(x, y, 1, 1);
            }
          }
        }
        g.globalCompositeOperation = 'source-over';
      }

      if (this.showQ) {
        /* Q 值热力图：按格子的最大 Q 值映射到色阶（用所属母体的 Brain） */
        const a = sim.agent;
        for (let y = 0; y < ROWS; y++) {
          for (let x = 0; x < COLS; x++) {
            const i = y * COLS + x;
            const t = w.type[i];
            if (t !== T.FUNGUS && t !== T.MOTHER) continue;
            const brain = sim.brainFor({ x, y });
            if (!brain) continue;
            const st = a.encode(w, { x, y }, brain);
            let maxQ = -Infinity;
            for (let k = 0; k < 4; k++) maxQ = Math.max(maxQ, brain.q[st * 4 + k]);
            if (!isFinite(maxQ)) continue;
            const norm = Math.max(-2, Math.min(6, maxQ));
            const hue = 240 - (norm + 2) / 8 * 240;
            g.fillStyle = `hsla(${hue},70%,55%,0.55)`;
            g.fillRect(x, y, 1, 1);
          }
        }
      }

      /* --- 母体连接处标记「！」 --- */
      if (sim.linkCells && sim.linkCells.size) {
        for (const i of sim.linkCells) {
          const x = i % COLS, y = (i / COLS) | 0;
          /* 黄色高亮底 */
          g.fillStyle = C.link;
          g.fillRect(x, y, 1, 1);
        }
      }

      /* --- 放大到主画布 --- */
      const ctx = this.ctx;
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, this.W, this.H);
      ctx.drawImage(this.off, 0, 0, COLS, ROWS, 0, 0, this.W, this.H);

      /* --- 母体连接处的「！」标记（画在放大后的主画布上才看得清） --- */
      if (sim.linkCells && sim.linkCells.size) {
        const cell = this.cfg.CELL;
        ctx.font = `bold ${Math.round(cell * 0.95)}px monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const blink = Math.sin(this.time * 12) > -0.3;
        for (const i of sim.linkCells) {
          const x = (i % COLS) * cell + cell / 2;
          const y = ((i / COLS) | 0) * cell + cell / 2;
          /* 深色描边，保证在任何底色上都清晰 */
          ctx.strokeStyle = C.linkText;
          ctx.lineWidth = 2;
          ctx.strokeText('!', x, y);
          ctx.fillStyle = blink ? '#ffffff' : C.link;
          ctx.fillText('!', x, y);
        }
      }
    }

    isEdge(w, x, y) {
      const COLS = this.cfg.COLS;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= COLS || ny < 0 || ny >= this.cfg.ROWS) return true;
          const t = w.type[ny * COLS + nx];
          if (t !== T.FUNGUS) return true;
        }
      }
      return false;
    }
  }

  FG.Renderer = Renderer;
})(typeof globalThis !== 'undefined' ? globalThis : this);
