/**
 * ui.js — 界面层：状态面板、学习日志、交互绑定
 */
(function (root) {
  const FG = root.FG = root.FG || {};

  const $ = (id) => document.getElementById(id);

  class UI {
    constructor(sim, renderer, cfg) {
      this.sim = sim;
      this.rd = renderer;
      this.cfg = cfg;
      this.logEl = $('log');
      this.autoScroll = true;
      this.logLines = [];

      this.bind();
      sim.on('log', (d) => this.pushLog(d.text, d.cls));
      sim.on('over', (r) => this.onOver(r));
      sim.on('fire', (f) => this.onFire(f));
      sim.on('link', (d) => this.onLink(d));
      sim.on('newmother', (d) => this.onNewMother(d));
    }

    /**
     * 设置对局时长。
     * @param {number} seconds 0 表示不限时
     * @param {boolean} silent 不重置对局（初始化时用）
     */
    setDuration(seconds, silent) {
      this.duration = seconds;
      const unlimited = !seconds || seconds <= 0;
      this.sim.unlimited = unlimited;
      this.sim.timeLeft = unlimited ? Infinity : seconds;
      if (!silent) this.updateInfo();
    }

    bind() {
      const self = this;

      $('btnStart').onclick = () => self.toggleRun();
      $('btnRestart').onclick = () => self.restart();
      $('btnHeat').onclick = () => {
        self.rd.showHeat = !self.rd.showHeat;
        $('btnHeat').textContent = '热区显示：' + (self.rd.showHeat ? '开' : '关');
      };
      $('btnVision').onclick = () => {
        self.rd.showVision = !self.rd.showVision;
        $('btnVision').textContent = 'AI视野：' + (self.rd.showVision ? '开' : '关');
      };
      $('btnQ').onclick = () => {
        self.rd.showQ = !self.rd.showQ;
        $('btnQ').textContent = 'Q热力图：' + (self.rd.showQ ? '开' : '关');
      };
      $('btnClearLog').onclick = () => self.clearLog();
      $('btnScroll').onclick = () => {
        self.autoScroll = !self.autoScroll;
        $('btnScroll').textContent = '自动滚动：' + (self.autoScroll ? '开' : '关');
      };
      $('speed').onchange = (e) => { self.speed = Number(e.target.value); };

      /* 对局时长下拉框 */
      $('timeLen').onchange = (e) => {
        const v = Number(e.target.value);
        self.setDuration(v);
        /* 切换时长后按新时长重置一局 */
        self.restart();
      };
      self.setDuration(self.cfg.GAME_TIME, true);

      /* 画布点击放火 */
      const cv = $('cv');
      cv.addEventListener('click', (e) => {
        const x = self.cellAt(e);
        if (x) self.tryPlaceFire(x.x, x.y);
      });

      /* 悬停预览：显示该格能否放火 */
      cv.addEventListener('mousemove', (e) => {
        const c = self.cellAt(e);
        self.hover = c;
      });
      cv.addEventListener('mouseleave', () => { self.hover = null; });
    }

    /**
     * 鼠标坐标 → 格子坐标。
     * 注意：rect 宽高可能为 0（元素未布局 / 隐藏），
     * 这时 scale 会变成 Infinity 导致坐标为 NaN，必须做防御。
     */
    cellAt(e) {
      const cv = $('cv');
      const rect = cv.getBoundingClientRect();
      const rw = rect.width || cv.width;
      const rh = rect.height || cv.height;
      if (!rw || !rh) return null;
      const scaleX = cv.width / rw;
      const scaleY = cv.height / rh;
      const x = Math.floor((e.clientX - rect.left) * scaleX / this.cfg.CELL);
      const y = Math.floor((e.clientY - rect.top) * scaleY / this.cfg.CELL);
      if (!isFinite(x) || !isFinite(y)) return null;
      if (x < 0 || y < 0 || x >= this.cfg.COLS || y >= this.cfg.ROWS) return null;
      return { x, y };
    }

    tryPlaceFire(x, y) {
      const res = this.sim.placeFire(x, y);
      if (!res.ok) {
        this.pushLog(`[玩家] 放火失败：${res.reason}`, 'log-warn');
        this.flashMsg(res.reason);
      } else {
        /* 立即刷新面板，让玩家马上看到火库存变化 */
        this.updateInfo();
      }
    }

    flashMsg(text) {
      const el = $('msg');
      el.textContent = text;
      el.classList.add('show');
      clearTimeout(this._msgTimer);
      this._msgTimer = setTimeout(() => el.classList.remove('show'), 2200);
    }

    onFire(f) {
      const lvName = ['', '常规火', '大火', '强火(3×3)'][f.level] || '火';
      this.pushLog(`[玩家] 在 (${f.x},${f.y}) 放置 ${lvName}`, 'log-special');
    }

    /** 母体连接状态变化 → 更新操作提示面板 */
    onLink(d) {
      const el = $('linkPanel');
      if (!el) return;
      if (d.shared) {
        el.className = 'link-panel shared show';
        el.innerHTML = '<b>母体已合体</b><br>两母体共享视野与知识，整体生长提速。烧断连接后它们将各自独立学习。';
        return;
      }
      if (d.active) {
        const t = Math.max(0, d.timer || 0);
        el.className = 'link-panel warn show';
        el.innerHTML =
          '<b>母体连接已形成！</b><br>' +
          '请在 <span class="countdown">' + t.toFixed(1) + 's</span> 内清除<b>全部</b>连接处菌格（标记「!」）。<br>' +
          '任意残留都不算打断；超时后两母体将共享视野与知识。';
        return;
      }
      el.className = 'link-panel';
      el.innerHTML = '';
    }

    /** 断连块诞生新母体 → 提示 */
    onNewMother(d) {
      this.flashMsg('断连区域诞生了新母体！');
      void d;
    }

    onOver(r) {
      const names = { player: '玩家胜利', ai: 'AI 胜利', draw: '平局' };
      const el = $('result');
      el.textContent = `${names[r.winner] || r.winner} — ${r.reason}`;
      el.className = 'result ' + r.winner;
      el.style.display = 'block';
      this.running = false;
      this.updateButtons();
    }

    pushLog(text, cls) {
      const div = document.createElement('div');
      if (cls) div.className = cls;
      div.innerHTML = text;
      this.logEl.appendChild(div);
      while (this.logEl.childNodes.length > 400) this.logEl.removeChild(this.logEl.firstChild);
      if (this.autoScroll) this.logEl.scrollTop = this.logEl.scrollHeight;
    }

    clearLog() { this.logEl.innerHTML = ''; }

    toggleRun() {
      this.running ? this.pause() : this.start();
    }

    start() {
      if (this.running || this.sim.over || this.busy) return;
      this.running = true;
      this.lastTs = 0;
      this.acc = 0;
      this._lastWall = undefined;
      this.updateButtons();
      this.rafId = requestAnimationFrame((ts) => this.loop(ts));
    }

    pause() {
      this.running = false;
      this.acc = 0;
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.updateButtons();
    }

    updateButtons() {
      const busy = this.busy;
      $('btnStart').textContent = busy ? '⏳ 预训练中…' : (this.running ? '⏸ 暂停' : '▶ 开始');
      $('btnStart').disabled = busy;
      $('btnStart').classList.toggle('primary', !busy && !this.running);
      $('status').textContent = busy ? '预训练中' : (this.sim.over ? '对局结束' : (this.running ? '运行中' : '已暂停'));
    }

    /** 标记预训练状态（期间禁止开始对局） */
    setBusy(b) {
      this.busy = b;
      this.updateButtons();
    }

    restart() {
      this.pause();
      $('result').style.display = 'none';
      /* sim.reset() 会重建 world（新的随机地图/水/木/母体位置），
         并清空火、烟、雾、燃烧、水池、记忆、前沿缓存、断连与连接状态 */
      this.sim.reset();
      /* 保留当前选择的时长 */
      this.setDuration(this.duration, true);
      this.clearLog();
      const lp = $('linkPanel');
      if (lp) { lp.className = 'link-panel'; lp.innerHTML = ''; }
      this.pushLog('已重置 · 新地图 · 点击「开始」让菌体自动生长', 'log-special');
      this.updateInfo();
    }

    loop(ts) {
      if (!this.running) return;
      try {
        /* 时间戳兜底：
           某些环境（后台标签页节流、测试桩）里 rAF 的 ts 可能不前进，
           若完全依赖 ts 会导致 dt=0 → 模拟永不推进 → 画面"卡住不动"。
           这里用真实时钟做下限保护，确保游戏一定会往前走。 */
        const now = performance.now();
        if (!this.lastTs) this.lastTs = ts;
        let dt = (ts - this.lastTs) / 1000;
        if (!isFinite(dt) || dt <= 0) {
          dt = this._lastWall === undefined ? 0 : (now - this._lastWall) / 1000;
        }
        if (!isFinite(dt) || dt <= 0) dt = 0.016;
        dt = Math.min(0.25, dt);
        this.lastTs = ts;
        this._lastWall = now;
        this.rd.time += dt;

        const speed = this.speed || 1;
        /* 累积器必须跨帧保留 —— 若每帧重置，
           单帧 dt(16.7ms) 永远小于逻辑步长(100ms)，模拟将永不推进。 */
        this.acc = (this.acc || 0) + dt * speed;
        const step = this.cfg.TICK;
        let guard = 0;
        while (this.acc >= step && guard < 40) {
          this.sim.step(step);
          this.acc -= step;
          guard++;
          if (this.sim.over) break;
        }
        /* 防止长时间暂停后累积出巨大的待补帧数 */
        if (this.acc > step * 40) this.acc = 0;

        this.rd.draw(this.sim);
        this.uiAcc = (this.uiAcc || 0) + dt;
        if (this.uiAcc >= 0.15) { this.uiAcc = 0; this.updateInfo(); }
      } catch (err) {
        this.pause();
        $('err').textContent = '运行错误：' + err.message + '\n' + (err.stack || '');
        console.error(err);
        return;
      }
      if (this.running) this.rafId = requestAnimationFrame((t) => this.loop(t));
    }

    updateInfo() {
      const s = this.sim, c = this.cfg;
      const cover = s.coverage * 100;
      $('mhp').textContent = Math.max(0, Math.ceil(s.motherHp));
      $('mhpMax').textContent = s.sharedGroups.length ? c.MOTHER_HP_SHARED : c.MOTHER_HP;
      const maxHp = s.sharedGroups.length ? c.MOTHER_HP_SHARED : c.MOTHER_HP;
      $('mhpbar').style.width = Math.max(0, Math.min(100, s.motherHp / maxHp * 100)) + '%';
      $('cov').textContent = cover.toFixed(2);
      $('covbar').style.width = Math.min(100, (cover / (c.LOSE_COVER * 100)) * 100) + '%';
      $('time').textContent = s.unlimited ? '∞' : Math.max(0, Math.ceil(s.timeLeft));
      $('fireStock').textContent = s.fireStock;
      /* 火回复倒计时：库存未满时显示距下一个火的剩余时间（1.00s → 0.00s），
         库存存满时停止并归零，文本转为灰色 */
      const cdEl = $('fireCd');
      cdEl.textContent = s.fireRegenLeft.toFixed(2);
      const stockFull = s.fireStock >= c.FIRE_STOCK_MAX;
      cdEl.style.color = stockFull ? 'var(--dim)' : '';
      $('eps').textContent = s.agent.epsilon.toFixed(2);
      $('qsize').textContent = s.agent.stateCount;
      $('steps').textContent = s.agent.steps;
      $('fungus').textContent = s.fungusCount;
      /* 母体数量（多母体支持） */
      const alive = s.world.aliveMothers.length;
      const total = s.world.mothers.length;
      $('mothers').textContent = total > 1 ? `${alive} / ${total}` : String(alive);
      $('status').textContent = s.over ? '对局结束' : (this.running ? '运行中' : '已暂停');
            $('linkState').textContent = s.linkActive
        ? ('连接中 ' + s.linkTimer.toFixed(1) + 's')
        : (s.sharedGroups.length ? '已合体' : '无');
      $('discCount').textContent = s.discCells ? s.discCells.size : 0;
    }
  }

  FG.UI = UI;
})(typeof globalThis !== 'undefined' ? globalThis : this);
