/**
 * brain.js — 智能体的「大脑」：记忆 + 距离场 + Q 表
 *
 * 为什么要抽成独立对象？
 *   规则第十四/十五条要求「两个母体共享各自所有视野与所有 Q 表知识」，
 *   并且「已共享后若再次被切断，各自保留截至切断时的共同知识，之后独立学习」。
 *   —— 这意味着每个母体必须持有**自己的**记忆与 Q 表，
 *      共享时合并、切断时再分叉，否则无法实现"共享后独立学习"。
 *
 * Brain 持有：
 *   · 记忆（memType / memFire / memSeen）—— AI 看到的地图（可陈旧）
 *   · 距离场（到水源/火源/未知区域的距离与方位）—— 由记忆派生
 *   · Q 表 —— 该母体自己的策略知识
 */
(function (root) {
  const FG = root.FG = root.FG || {};

  class Brain {
    constructor(cfg, n, stateCount) {
      this.cfg = cfg;
      this.n = n;
      this.stateCount = stateCount;

      /* 记忆 */
      this.memType = new Uint8Array(n);
      this.memFire = new Uint8Array(n);
      this.memSeen = new Uint8Array(n);
      this.memAge = new Float32Array(n);
      this.memVersion = 0;

      /* 距离场（由记忆派生，脏时重建） */
      this.waterDist = new Int16Array(n);
      this.waterDir = new Uint8Array(n);
      this.fireDist = new Int16Array(n);
      this.fireDir = new Uint8Array(n);
      this.unknownDist = new Int16Array(n);
      this.unknownDir = new Uint8Array(n);
      this._fieldDirty = true;
      this._fieldVersion = -1;
      this._queue = new Int32Array(n);

      /* Q 表 */
      this.q = new Float64Array(stateCount * 4);
    }

    /** 清空记忆（保留 Q 表）—— 新一局时用 */
    resetMemory() {
      this.memType.fill(0);
      this.memFire.fill(0);
      this.memSeen.fill(0);
      this.memAge.fill(0);
      this.memVersion++;
      this._fieldDirty = true;
    }

    /**
     * 复制：切断连接时，两个母体各自保留"截至切断时的共同知识"，
     * 但之后各自独立学习 —— 所以要复制（深拷贝），而不是继续共用同一个对象。
     */
    clone() {
      const b = new Brain(this.cfg, this.n, this.stateCount);
      b.memType.set(this.memType);
      b.memFire.set(this.memFire);
      b.memSeen.set(this.memSeen);
      b.memAge.set(this.memAge);
      b.memVersion = this.memVersion;
      b.q.set(this.q);
      b._fieldDirty = true;
      return b;
    }

    /**
     * 合并（共享）：两个母体的视野与知识合而为一。
     * · 记忆：任一方见过的格子，另一方也能看到（seen 取并集，类型取"更新的"）
     * · Q 表：逐格取较大值（保留两者学到的最好经验）
     */
    mergeWith(other) {
      const n = this.n;
      for (let i = 0; i < n; i++) {
        if (!this.memSeen[i] && other.memSeen[i]) {
          this.memType[i] = other.memType[i];
          this.memFire[i] = other.memFire[i];
          this.memSeen[i] = 1;
        }
        /* 都见过时保留 memAge 较小者（更新鲜的观测） */
        if (this.memSeen[i] && other.memSeen[i] && other.memAge[i] < this.memAge[i]) {
          this.memType[i] = other.memType[i];
          this.memFire[i] = other.memFire[i];
          this.memAge[i] = other.memAge[i];
        }
      }
      this.memVersion++;
      this._fieldDirty = true;

      const q = this.q, oq = other.q;
      for (let i = 0; i < q.length; i++) if (oq[i] > q[i]) q[i] = oq[i];
      return this;
    }
  }

  FG.Brain = Brain;
  if (typeof module !== 'undefined' && module.exports) module.exports = FG.Brain;
})(typeof globalThis !== 'undefined' ? globalThis : this);
