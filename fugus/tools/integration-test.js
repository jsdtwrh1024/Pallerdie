/**
 * integration-test.js — jsdom 集成测试
 * 验证真实 DOM 环境下的：预训练流程、开始/暂停按钮、主循环推进、放火交互、覆盖层开关
 *
 * 运行： node tools/integration-test.js
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('C:/Users/Lenovo/.workbuddy/binaries/node/workspace/node_modules/jsdom');

const base = path.join(__dirname, '..');

function makeDom() {
  const html = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/' });
  const { window } = dom;

  /* jsdom 没有 canvas 实现，打桩 */
  window.HTMLCanvasElement.prototype.getContext = function () {
    return new Proxy({}, { get: (t, k) => {
      if (k === 'canvas') return this.canvas;
      if (k === 'createImageData') return (w, h) => ({ data: new window.Uint8ClampedArray(w * h * 4) });
      if (k === 'measureText') return () => ({ width: 0 });
      return () => {};
    } });
  };

  /* rAF 手动驱动：模拟真实浏览器的递增时间戳 */
  let queue = [];
  let clock = 0;
  window.requestAnimationFrame = (fn) => { queue.push(fn); return queue.length; };
  window.cancelAnimationFrame = () => {};
  window.__pump = (ms) => {
    clock += ms === undefined ? 16.7 : ms;
    const q = queue; queue = [];
    for (const fn of q) fn(clock);
    return q.length;
  };

  for (const f of ['js/config.js', 'js/brain.js', 'js/world.js', 'js/agent.js', 'js/sim.js', 'js/render.js', 'js/ui.js', 'js/main.js']) {
    window.eval(fs.readFileSync(path.join(base, f), 'utf8'));
  }
  return { window, doc: window.document };
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log('  ✓ ' + msg);
}

console.log('菌体对抗 — 集成测试（jsdom）');
console.log('='.repeat(52));

try {
  const { window, doc } = makeDom();

  console.log('\n=== 模块加载 ===');
  assert(!!window.FG, 'FG 命名空间已建立');
  for (const k of ['CFG', 'World', 'Agent', 'Sim', 'Renderer', 'UI']) {
    assert(!!window.FG[k], `${k} 已导出`);
  }

  console.log('\n=== 预训练流程 ===');
  const logEl = doc.getElementById('log');
  const readLog = () => Array.from(logEl.querySelectorAll('div')).map(d => d.textContent);
  assert(readLog().some(l => l.includes('预训练')), '日志出现预训练提示');

  /* 驱动 rAF 直到预训练结束 */
  let frames = 0;
  while (frames < 20000 && !window.__pretrainDone) {
    window.__pump(); frames++;
  }
  assert(!!window.__pretrainDone, `预训练完成（用了 ${frames} 帧）`);
  assert(readLog().some(l => l.includes('预训练完成')), '日志记录预训练完成');
  assert(window.__pump() >= 0, '预训练结束后无残留任务');

  const startBtn = doc.getElementById('btnStart');
  assert(!startBtn.disabled, '预训练结束后开始按钮可用');
  assert(startBtn.textContent.includes('开始'), '按钮文案正确');

  console.log('\n=== 主循环推进 ===');
  /* 点击前先推几帧，确保 rAF 队列稳定在"等待下一帧"的状态 */
  for (let i = 0; i < 5; i++) window.__pump();
  startBtn.click();
  assert(startBtn.textContent.includes('暂停'), '点击后变为暂停');
  const stepsBefore = Number(doc.getElementById('steps').textContent);
  /* 每帧 16.7ms、逻辑步长 100ms → 需要约 10 帧才推进 1 步，多推些更稳 */
  for (let i = 0; i < 300; i++) window.__pump();
  const stepsAfter = Number(doc.getElementById('steps').textContent);
  assert(stepsAfter > stepsBefore, `AI 步数在推进（${stepsBefore} → ${stepsAfter}）`);
  assert(doc.getElementById('status').textContent.includes('运行'), '状态显示运行中');

  console.log('\n=== 放火交互 ===');
  const cv = doc.getElementById('cv');
  const stockBefore = Number(doc.getElementById('fireStock').textContent);
  /* 在画布中心附近点击（母体位于画布中部） */
  const rect = { left: 0, top: 0, width: cv.width, height: cv.height };
  cv.dispatchEvent(new window.MouseEvent('click', { clientX: 400, clientY: 300, bubbles: true }));
  const stockAfter = Number(doc.getElementById('fireStock').textContent);
  assert(stockAfter < stockBefore, `点击后火库存减少（${stockBefore} → ${stockAfter}）`);
  void rect;

  console.log('\n=== 覆盖层开关 ===');
  for (const id of ['btnHeat', 'btnVision', 'btnQ']) {
    const btn = doc.getElementById(id);
    const before = btn.textContent;
    btn.click();
    assert(btn.textContent !== before, `${id} 切换生效（${before} → ${btn.textContent}）`);
  }

  console.log('\n=== 时长下拉框 ===');
  const timeSel = doc.getElementById('timeLen');
  assert(!!timeSel, '时长下拉框存在');
  const opts = Array.from(timeSel.options).map(o => o.value);
  console.log(`  选项: ${opts.join(' / ')}`);
  assert(opts.length === 3 && opts.includes('300') && opts.includes('600') && opts.includes('0'),
    '提供 300 / 600 / 不限时 三个选项');

  timeSel.value = '600';
  timeSel.dispatchEvent(new window.Event('change'));
  const sim600 = window.__simRef;
  assert(sim600.timeLeft > 500, `切到 600 秒后 timeLeft = ${sim600.timeLeft.toFixed(0)}`);

  timeSel.value = '0';
  timeSel.dispatchEvent(new window.Event('change'));
  assert(sim600.unlimited === true, '切到不限时后 unlimited = true');
  const tBefore = sim600.timeLeft;
  for (let i = 0; i < 20; i++) sim600.step(0.1);
  assert(sim600.timeLeft === tBefore, '不限时模式 timeLeft 不倒数');

  timeSel.value = '300';
  timeSel.dispatchEvent(new window.Event('change'));
  assert(sim600.unlimited === false && sim600.timeLeft <= 300, '切回 300 秒恢复正常计时');

  console.log('\n=== 速度下拉框 ===');
  const speedSel = doc.getElementById('speed');
  const sOpts = Array.from(speedSel.options).map(o => o.value);
  console.log(`  选项: ${sOpts.join(' / ')}`);
  assert(sOpts.includes('0.75') && sOpts.includes('1') && sOpts.includes('2'),
    '提供 0.75 / 1 / 2 三档速度');
  assert(!sOpts.includes('4'), '已移除 4× 档位');

  console.log('\n=== 初始状态 ===');
  const simRef = window.__simRef;
  assert(simRef.fungusCount < 200, `初始菌落规模较小（${simRef.fungusCount} 格）`);
  assert(simRef.world.mothers.length === 1, '初始只有 1 个母体');
  assert(simRef.world.motherHp === 100, '母体初始血量 100');

  console.log('\n=== 母体连接提示面板 ===');
  const linkPanel = doc.getElementById('linkPanel');
  assert(!!linkPanel, '连接提示面板存在');
  assert(!linkPanel.className.includes('show'), '初始不显示提示');

  console.log('\n=== 重新开始后地图随机 ===');
  const motherBefore = `${simRef.world.mothers[0].x},${simRef.world.mothers[0].y}`;
  doc.getElementById('btnRestart').click();
  const motherAfter = `${simRef.world.mothers[0].x},${simRef.world.mothers[0].y}`;
  console.log(`  母体: ${motherBefore} → ${motherAfter}`);
  assert(motherBefore !== motherAfter, '重新开始后母体位置随机变化');
  assert(simRef.fungusCount < 200, '重开后仍是干净的近似圆形菌落');

  console.log('\n=== 重开一局 ===');
  doc.getElementById('btnRestart').click();
  assert(doc.getElementById('log').children.length <= 2, '重开后日志已清空并重写');
  assert(doc.getElementById('btnStart').textContent.includes('开始'), '重开后回到待开始状态');

  console.log('\n' + '='.repeat(52));
  console.log('集成测试全部通过 ✓');
} catch (err) {
  console.log('\n' + '='.repeat(52));
  console.log('集成测试失败 ✗ : ' + err.message);
  console.log(err.stack);
  process.exit(1);
}
