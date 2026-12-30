/**
 * config.js — 全部可调参数集中在这里
 * 改数值不需要动逻辑代码。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.FG = root.FG || {}; root.FG.CFG = factory(); }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  return {
    /* ---------------- 网格与渲染 ---------------- */
    COLS: 100,            // 100 × 75 格
    ROWS: 75,
    CELL: 8,              // 每格 8px → 画布 800×600

    /* ---------------- 对局节奏 ---------------- */
    GAME_TIME: 300,       // 默认对局时长（秒）
    TIME_OPTIONS: [
      { label: '300 秒', value: 300 },
      { label: '600 秒', value: 600 },
      { label: '不限时', value: 0 },   // 0 = 不限时
    ],
    TICK: 0.1,            // 逻辑步长（秒）

    /* ---------------- 胜负条件 ----------------
       平衡依据（无头测试实测，生长速度已提为原先 4 倍）：
         · 初始覆盖率约 1.5%（近似圆形初始菌落）
         · 无干扰时 5 分钟峰值覆盖率约 22%，总学习决策数约 4000
         · 失控线取 50%（可达，但需要玩家不干预）
         · 压制线必须低于初始覆盖率，取 1%（需要玩家持续施压才可能达到）
       改 GROWTH_PER_PULSE / GROWTH_INTERVAL 后建议重跑 tools/headless-test.js 校准 */
    LOSE_COVER: 0.50,     // 失控线：菌体覆盖 ≥ 50% → AI 胜
    WIN_COVER: 0.015,      // 压制线：菌体覆盖 ≤ 1.5% → 玩家胜（需持续 PRESS_HOLD 秒）
    PRESS_HOLD: 10,       // 压制需持续时间，防止"擦一下就赢"

    /* ---------------- 菌体生长 ----------------
       基础生长速度为原先的 4 倍：1.5s → 0.375s，3.0s → 0.75s。
       连接处 2 倍、合体后整体 1.5 倍都在这个基础上额外乘算（见 sim.js）。 */
    GROWTH_INTERVAL: 0.525,      // 生长脉冲间隔（秒）
    GROWTH_INTERVAL_HEAL: 0.75,  // 母体回血期间扩张减慢
    GROWTH_PER_PULSE: 5,        // 每个脉冲同时生长几个点（菌丝多点蔓延）
    INIT_RADIUS: 6,             // 初始菌落半径（格）—— 只允许近似圆形
    PRE_EXPAND_PULSES: 0,       // 开局静默预扩张脉冲数（0 = 禁止预扩张）

    /* ---------------- 血量与燃烧 ---------------- */
    MOTHER_HP: 100,       // 母体初始血量
    MOTHER_HP_SHARED: 150,// 合体（共享）后各母体血量提升至 150
    MOTHER_HP_NEW: 50,    // 断连块诞生的新母体初始血量
    FUNGUS_HP: 3,         // 普通菌格血量（浮点，支持火焰蔓延的递减伤害系数）
    BURN_TICK: 1.5,       // 燃烧每 1.5 秒扣一次
    BURN_RAMP_TIME: 20,   // 烧满 20 秒后每次扣 2
    BURN_RAMP_DMG: 2,

    /* ---------------- 玩家火系统 ---------------- */
    FIRE_STOCK_MAX: 5,    // 火库存上限
    FIRE_REGEN: 0.75,      // 每 0.75 秒回 1 个火
    FIRE_NORMAL_TIME: 4,  // 常规火持续 4 秒
    FIRE_EMBER_TIME: 2,   // 之后进入"火星状态"再 2 秒熄灭
    FIRE_DMG: [0, 1, 1, 2], // 各等级每次燃烧伤害（索引 = 等级）
    FIRE_RADIUS: [0, 1, 1, 2],// 各等级影响半径（切比雪夫）
    FIRE_LIFE: [0, 4, 5, 6], // 各等级常规燃烧时长（秒）
    EMBER_REIGNITE: true, // 火星状态接触菌体 → 复燃
    /* 火焰蔓延：点燃菌体时 50% 概率向周围相邻菌体蔓延，
       每蔓延一代伤害减半，最多 3 代（1/2、1/4、1/8 封顶） */
    FIRE_SPREAD_CHANCE: 1 / 2,
    FIRE_SPREAD_MAX_GEN: 3,

    /* ---------------- 母体保护圈与放火 ----------------
       放火新规则：
         · 目标为非菌体非母体（空地/水/木）→ 允许
         · 目标为菌体格 → 允许，但须在母体保护圈之外
         · 母体格本身 → 禁止
         · 任一母体的 MOTHER_SAFE_RADIUS 格保护圈内 → 禁止
       保护圈用「切比雪夫距离」判定：到最近存活母体 ≤ 半径 即禁止。
       多母体时对全部存活母体取最小距离（任何一个母体的保护圈都能拦住）。 */
    MOTHER_SAFE_RADIUS: 3,   // 母体保护半径（切比雪夫格数）

    /* ---------------- 水系统 ---------------- */
    WATER_HP: 5,          // 单个水格最多提供 5 点回血，耗尽则消失
    WATER_HEAL_RATE: 1,   // 每秒回 1 点
    WATER_ABSORB_DELAY: 1,// 水面被完全覆盖后 1 秒，水全部消失

    /* ---------------- 烟与雾 ---------------- */
    SMOKE_TIME: 6,        // 木+火 → 烟，持续 6 秒（不易消散）
    FOG_TIME: 4,          // 水+火 → 雾，持续 4 秒

    /* ---------------- AI 视野与记忆 ---------------- */
    SIGHT: 8,             // 切比雪夫视野半径 8 格（17×17 方形）

    /* ---------------- Q-Learning ---------------- */
    ALPHA: 0.15,
    GAMMA: 0.9,
    EPS_START: 0.30,
    EPS_END: 0.05,
    EPS_DECAY_GAMES: 6,   // 每局结束后 ε 线性下降一档
    PRETRAIN_EPISODES: 12,// 预训练局数（开局前静默跑，热 Q 表）
    PRETRAIN_TIME: 300,   // 每局预训练时长（秒）

    /* ---------------- 奖励塑形（势函数） ----------------
       Φ(s) = W_WATER·log(1+D/d_water) + W_FIRE·log(1+D/d_fire) + W_EXPLORE·log(1+D/d_unknown)
       塑形奖励 = γ·Φ(s′) − Φ(s)。用对数距离而非绝对距离，
       保证"每靠近一格"获得近似恒定梯度，AI 才能稳定学会趋水避火。 */
    SHAPE_WATER: 2.5,
    SHAPE_FIRE: 2.0,
    SHAPE_WATER_MAX: 30,
    SHAPE_FIRE_MAX: 12,
    SHAPE_EXPLORE: 0.8,
    SHAPE_EXPLORE_MAX: 20,

    /* ---------------- 奖励表 ---------------- */
    R_GROW: 1,            // 扩展成功
    R_WATER: 10,          // 覆盖水格
    R_WOOD: 1,            // 覆盖木格
    R_SMOKE: 3,           // 点燃木格造烟
    R_HIT_FIRE: -8,       // 目标格是火
    R_TOWARD_HEAT: -10,   // 朝热源方向扩展
    R_OUT_OF_BOUNDS: -1,  // 撞边界
    R_BLOCKED: -0.5,      // 目标格已被菌体占据
    R_STALE: -3,          // 记忆扑空（记忆里有水，实际没有）
    R_APPROACH: 3.0,      // 每靠近已知水源 1 格的正反馈
    R_DISCOVER: 0.8,      // 发现未探索区域的小额正奖励
    R_THREAT: -5,         // 母体受火威胁
    R_TIME: -0.5,         // 每脉冲的时间成本
    R_WIN: 50,            // 终局：失控
    R_LOSE: -50,          // 终局：母体全部死亡
    /* 母体连接处的奖励权重：
       首次连接（尚未尝试过）用 R_LINK_FIRST（高），
       再次尝试连接用 R_LINK_RETRY（中，弱于高、强于普通扩张 R_GROW） */
    R_LINK_FIRST: 30,
    R_LINK_RETRY: 8,

    /* ---------------- 目标选择（高层引导） ----------------
       GUIDE_WATER 只做「选哪个点生长」的弱引导（决定生长点位置），
       刻意保持较小 —— 让 Q 表主导「往哪个方向长」这个核心决策。 */
    GUIDE_WATER: 0.6,
    GUIDE_FIRE: -0.8,

    /* ---------------- 断连机制 ----------------
       连通性：以所有存活母体为根做四邻域 BFS，
       无法连回任意母体的菌格集合 = 断连菌格。 */
    DISCONNECT_CHECK_INTERVAL: 0.5,  // 断连检测间隔（秒）
    DISCONNECT_MOVE_INTERVAL: 0.5,  // 断连块向母体靠拢的间隔（秒）
    DISCONNECT_REJOIN_WINDOW: 8.0,   // 断连后 8 秒内连回 → 取消断连状态
    DISCONNECT_DECAY_INTERVAL: 1.0,  // 断连消亡：每秒扣 1 血
    DISCONNECT_NEW_MOTHER_SIZE: 50,  // 断连块格数 > 50 才可能诞生新母体
    DISCONNECT_NEW_MOTHER_CHANCE: 0.20, // 每 2 秒判定一次，33% 概率
    DISCONNECT_NEW_MOTHER_INTERVAL: 2.0,

    /* ---------------- 母体连接（重连）机制 ----------------
       两个母体的菌块重新连上时：
         · 连接处显示「!」
         · 连接处生长速度 2 倍、选点大幅倾向连接处（高正反馈）
         · 3 秒内玩家未清除全部连接处菌格 → 两母体共享视野与 Q 表知识，
           整体生长 1.5 倍，各母体血量提升至 150 */
    LINK_WINDOW: 3.0,        // 连接窗口时长（秒）
    LINK_CHECK_INTERVAL: 0.25,// 连接状态检测间隔（秒）
    LINK_GROWTH_MULT: 2.0,   // 连接处生长速度倍率（叠加在基础 4 倍之上）
    LINK_SHARED_GROWTH_MULT: 1.5, // 合体后整体生长倍率
    LINK_SITE_BIAS: 40,      // 选点时对连接处的权重加成（大幅倾向）
  };
});
