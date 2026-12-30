/**
 * main.js — 启动入口：装配模拟、渲染、界面，并执行开局预训练
 */
(function (root) {
  const FG = root.FG = root.FG || {};

  function boot() {
    const cfg = FG.CFG;
    const sim = new FG.Sim(cfg, (Math.random() * 1e9) | 0);
    const renderer = new FG.Renderer(document.getElementById('cv'), cfg);
    const ui = new FG.UI(sim, renderer, cfg);

    root.__simRef = sim;   // 便于在控制台观察游戏状态
    ui.pushLog('正在预训练 AI（静默模拟，不渲染）…', 'log-special');
    ui.setBusy(true);
    ui.updateInfo();

    /* 预训练分片执行：每帧做一小段，避免长时间阻塞页面。
       关键：预训练用一个"影子 sim"进行，绝不触碰真实对局的 world，
       预训练结束后才把训练好的 Q 表灌入真实 sim 并开一局全新随机地图。 */
    const EPISODES = cfg.PRETRAIN_EPISODES;
    const STEPS_PER_EPISODE = Math.floor(cfg.PRETRAIN_TIME / cfg.TICK);
    const train = new FG.Sim(cfg, (Math.random() * 1e9) | 0);
    let ep = 0, step = 0;
    const t0 = performance.now();

    function slice() {
      const sliceStart = performance.now();
      /* 每帧固定跑一批模拟步，同时用时间做上限保护。
         步数是主驱动（某些环境计时器不前进），时间只防止单帧过载。 */
      const MAX_STEPS_PER_SLICE = 300;
      let steps = 0;
      while (ep < EPISODES && steps < MAX_STEPS_PER_SLICE) {
        train.step(cfg.TICK);
        step++;
        steps++;
        if (steps > 20 && (performance.now() - sliceStart) >= 120) break;
        if (train.over || step >= STEPS_PER_EPISODE) {
          train.reset();
          train.agent.epsilon = Math.max(
            cfg.EPS_END,
            cfg.EPS_START - (ep + 1) * (cfg.EPS_START - cfg.EPS_END) / EPISODES
          );
          ep++; step = 0;
        }
      }
      const now = performance.now();
      const pct = Math.round((ep / EPISODES) * 100);
      ui.pushLog(
        `预训练 ${ep}/${EPISODES} 局（${pct}%）· 累计 ${train.agent.steps} 次学习 · ` +
        `${Math.round(now - t0)}ms`,
        'log-special'
      );
      if (ep < EPISODES) {
        requestAnimationFrame(slice);
      } else {
        finishPretrain(now - t0);
      }
    }

    function finishPretrain(ms) {
      /* 把预训练得到的 Q 表与学习步数灌入真实对局。
         Q 表按母体序号对应拷贝 —— 多个母体各自继承一份。 */
      const srcBrains = train.world.mothers.map(m => m.brain).filter(Boolean);
      sim.reset();          // ← 全新随机地图（初始近似圆形菌落，不预扩张）
      for (let mi = 0; mi < sim.world.mothers.length; mi++) {
        const dst = sim.world.mothers[mi].brain;
        const src = srcBrains[mi] || srcBrains[0];
        if (dst && src) dst.q.set(src.q);
      }
      sim.agent.epsilon = cfg.EPS_START;
      sim.agent.steps = train.agent.steps;

      renderer.draw(sim);
      ui.updateInfo();
      ui.setBusy(false);
      ui.pushLog(
        `预训练完成 · ${EPISODES} 局 / ${Math.round(ms)}ms / ` +
        `Q 表 ${sim.agent.stateCount} 状态 · ${sim.agent.steps} 次学习`,
        'log-special'
      );
      ui.pushLog('点击「▶ 开始」后菌体自动生长；左键放火（母体 3 格保护圈内不可放）', 'log-special');
      ui.updateButtons();
      /* 供自动化测试判断预训练是否结束 */
      root.__pretrainDone = true;
    }

    requestAnimationFrame(slice);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
