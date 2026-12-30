/* 固定学习项目卡片依次为 MLP、Agent 展示、AI 生图评估、菌体对抗；它们独立于文章数据。 */
(function () {
  "use strict";
  var box = document.querySelector('[data-list="study"]');
  if (!box) return;

  function makeCard(marker, href, title, meta, excerpt, tags) {
    var card = document.createElement("a");
    card.className = "post post--mlp";
    card.href = href;
    card.setAttribute(marker, "");
    card.innerHTML = '<h2 class="post__title">' + title + '</h2>' +
      '<div class="post__meta"><span class="meta">' + meta + '</span></div>' +
      '<p class="post__excerpt">' + excerpt + '</p>' +
      '<div class="post__tags">' + tags + '</div>' +
      '<span class="post__arrow post__arrow--big" aria-hidden="true">›</span>';
    return card;
  }

  function ensureStudyCards() {
    var mlp = box.querySelector('a[href="mlp/index.html"]');
    var agent = box.querySelector("[data-agent-lab-card]");
    var imageEval = box.querySelector("[data-ai-image-card]");
    var fungus = box.querySelector("[data-fungus-card]");

    if (!agent) agent = makeCard(
      "data-agent-lab-card",
      "agent-lab.html",
      "Agent 使用展示",
      "项目展示 · JavaScript",
      "从建站、功能开发到测试与部署，看看 Agent 如何参与一个个人网站的完整制作过程。",
      '<span class="tag">#Agent</span><span class="tag">#项目复盘</span>'
    );

    if (!imageEval) imageEval = makeCard(
      "data-ai-image-card",
      "ai-evaluation.html",
      "AI 生图能力评估",
      "项目展示 · AI 绘图",
      "一张画、六种画法、三个指标：用压缩、编码、加噪去噪和风格迁移，观察 AI 记住了什么、丢掉了什么。",
      '<span class="tag">#生成式AI</span><span class="tag">#图像评估</span>'
    );

    if (!fungus) fungus = makeCard(
      "data-fungus-card",
      "fungus/index.html",
      "菌体对抗 · Q-Learning 小游戏",
      "项目展示 · 强化学习",
      "Q-Learning 驱动的菌体实时生长，玩家用火、水、木、烟与 AI 对抗，包含记忆偏差、多母体、断连与连接等机制。",
      '<span class="tag">#Q-Learning</span><span class="tag">#强化学习</span>'
    );

    if (mlp) {
      if (mlp.nextElementSibling !== agent) mlp.insertAdjacentElement("afterend", agent);
      if (agent.nextElementSibling !== imageEval) agent.insertAdjacentElement("afterend", imageEval);
      if (imageEval.nextElementSibling !== fungus) imageEval.insertAdjacentElement("afterend", fungus);
    } else {
      if (box.firstElementChild !== agent) box.insertBefore(agent, box.firstChild);
      if (agent.nextElementSibling !== imageEval) agent.insertAdjacentElement("afterend", imageEval);
      if (imageEval.nextElementSibling !== fungus) imageEval.insertAdjacentElement("afterend", fungus);
    }
  }

  ensureStudyCards();
  new MutationObserver(ensureStudyCards).observe(box, { childList: true });
})();
