(() => {
  "use strict";

  const STORAGE_KEYS = {
    theme: "ccna200301_theme",
    bookmarks: "ccna200301_bookmarks",
    mistakes: "ccna200301_mistakes",
    history: "ccna200301_history",
    activeExam: "ccna200301_active_exam",
  };

  const DATA = window.EXAM_DATA;
  if (!DATA || !Array.isArray(DATA.questions)) {
    document.getElementById("hero-subtitle").textContent =
      "Ошибка: файл базы вопросов data/questions.js не найден.";
    return;
  }

  const ALL_QUESTIONS = DATA.questions;
  const QUESTION_BY_ID = new Map(ALL_QUESTIONS.map((q) => [q.id, q]));

  // ==================== PERSISTENT STATE ====================
  const loadJSON = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };

  const saveJSON = (key, val) => {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {
      // Ignore quota errors
    }
  };

  const store = {
    bookmarks: new Set(loadJSON(STORAGE_KEYS.bookmarks, [])),
    mistakes: new Set(loadJSON(STORAGE_KEYS.mistakes, [])),
    history: loadJSON(STORAGE_KEYS.history, []),
  };

  const persistBookmarks = () => saveJSON(STORAGE_KEYS.bookmarks, [...store.bookmarks]);
  const persistMistakes = () => saveJSON(STORAGE_KEYS.mistakes, [...store.mistakes]);
  const persistHistory = () => saveJSON(STORAGE_KEYS.history, store.history.slice(0, 50));

  // ==================== UI CONFIG STATE ====================
  const config = {
    mode: "exam", // 'exam' | 'study'
    pool: "choice", // 'choice' | 'all' | 'single' | 'multi' | 'drag_drop' | 'simulation' | 'mistakes' | 'bookmarks'
    count: "50", // '20' | '50' | '100' | 'all'
    rangeFrom: 1,
    rangeTo: ALL_QUESTIONS.length,
    keyword: "",
    shuffleQuestions: true,
    shuffleOptions: false,
    instantCheck: false,
    timerMinutes: 0,
    studyLayout: "card", // 'card' | 'list'
    studyShuffle: false,
  };

  // ==================== ACTIVE SESSION STATE ====================
  let examSession = null;
  let examTimerInterval = null;

  let studySession = {
    questions: [],
    filtered: [],
    layout: "card",
    index: 0,
    listPage: 0,
    pageSize: 20,
    revealAnswers: true,
    search: "",
    revealedIds: new Set(),
    ddPractice: {}, // qId -> { active: bool, placements: {}, checked: bool }
  };

  let ddSelectedTile = null; // { boardKey, tileId }
  let ddPeekBoards = new Set(); // boardKey

  let lastResults = null;

  // ==================== HELPERS ====================
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function shuffleArray(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
  }

  function typeLabel(q) {
    if (q.type === "single") return "Один ответ";
    if (q.type === "multi") return `Несколько ответов (${q.chooseCount || q.correctAnswer.length})`;
    if (q.type === "drag_drop") return "Drag & Drop";
    if (q.type === "simulation") return "Simulation Lab";
    return q.type;
  }

  function typePillClass(q) {
    if (q.type === "single") return "pill-blue";
    if (q.type === "multi") return "pill-purple";
    if (q.type === "drag_drop") return "pill-amber";
    return "pill-neutral";
  }

  function isChoiceQuestion(q) {
    return q.type === "single" || q.type === "multi";
  }

  function isInteractiveDD(q) {
    return Boolean(
      q &&
        q.type === "drag_drop" &&
        q.dragDrop &&
        Array.isArray(q.dragDrop.tiles) &&
        q.dragDrop.tiles.length > 0 &&
        Array.isArray(q.dragDrop.slots) &&
        q.dragDrop.slots.length > 0
    );
  }

  function getExhibitImages(q) {
    if (!q.images || q.images.length === 0) return [];
    if (isInteractiveDD(q)) {
      // Last image is the interactive Select & Place board; earlier images (if any) are exhibits/topologies
      return q.images.slice(0, -1);
    }
    return q.images;
  }

  function buildCorrectPlacements(dd) {
    const out = {};
    dd.slots.forEach((s) => {
      out[s.id] = s.correctTile;
    });
    return out;
  }

  function evaluateDragDrop(q, placements) {
    const dd = q.dragDrop;
    const pl = placements || {};
    const slotStatuses = {};
    let filledCount = 0;
    let correctCount = 0;

    // Group slots by group id so order inside a category container doesn't matter
    const groups = new Map();
    dd.slots.forEach((s) => {
      if (!groups.has(s.group)) groups.set(s.group, []);
      groups.get(s.group).push(s);
    });

    groups.forEach((slots) => {
      const expected = new Map();
      slots.forEach((s) => {
        expected.set(s.correctTile, (expected.get(s.correctTile) || 0) + 1);
      });
      slots.forEach((s) => {
        const placed = pl[s.id];
        if (placed === undefined || placed === null) {
          slotStatuses[s.id] = "empty";
        } else {
          filledCount++;
          const rem = expected.get(placed) || 0;
          if (rem > 0) {
            expected.set(placed, rem - 1);
            slotStatuses[s.id] = "correct";
            correctCount++;
          } else {
            slotStatuses[s.id] = "wrong";
          }
        }
      });
    });

    const totalSlots = dd.slots.length;
    const status = filledCount === 0 ? "skipped" : correctCount === totalSlots ? "correct" : "wrong";
    return { status, slotStatuses, filledCount, correctCount, totalSlots };
  }

  function hasResponseAnswer(q, r) {
    if (!r) return false;
    if (isChoiceQuestion(q)) return Array.isArray(r.selected) && r.selected.length > 0;
    if (isInteractiveDD(q)) return r.placements && Object.keys(r.placements).length > 0;
    return Boolean(r.selfGrade);
  }

  function renderDragDropBoardHtml(q, placements, opts = {}) {
    const dd = q.dragDrop;
    const pl = placements || {};
    const {
      boardKey = `dd_${q.id}`,
      context = "exam", // 'exam' | 'study' | 'review'
      readonly = false,
      graded = false,
      extraToolbarHtml = "",
    } = opts;

    const W = dd.width;
    const H = dd.height;
    const maxW = Math.min(920, Math.round(W * 1.15));
    const evalRes = graded ? evaluateDragDrop(q, pl) : null;
    const placedTileIds = new Set(Object.values(pl).filter((v) => v !== undefined && v !== null));
    const filledCount = placedTileIds.size > 0 ? Object.keys(pl).filter((k) => pl[k] !== undefined && pl[k] !== null).length : 0;
    const isPeeking = ddPeekBoards.has(boardKey);

    const tilesHtml = dd.tiles
      .map((t) => {
        const isPlaced = placedTileIds.has(t.id);
        const isSel =
          !readonly &&
          ddSelectedTile &&
          ddSelectedTile.boardKey === boardKey &&
          ddSelectedTile.tileId === t.id;
        let cls = "dd-tile";
        if (readonly) cls += " dd-readonly";
        if (isPlaced) cls += " dd-tile-placed";
        if (isSel) cls += " dd-tile-selected";

        const style = `left:${(t.x / W) * 100}%;top:${(t.y / H) * 100}%;width:${(t.w / W) * 100}%;height:${(t.h / H) * 100}%;`;
        return `<div class="${cls}" style="${style}" data-dd-tile="${t.id}" data-dd-board="${escapeHtml(boardKey)}" data-dd-ctx="${context}" data-dd-qid="${q.id}" title="${readonly ? "" : "Перетащите или кликните"}"></div>`;
      })
      .join("");

    const tileById = new Map(dd.tiles.map((t) => [t.id, t]));
    const slotsHtml = dd.slots
      .map((s) => {
        const placedId = pl[s.id];
        const tile = placedId !== undefined && placedId !== null ? tileById.get(placedId) : null;
        let cls = "dd-slot";
        if (readonly) cls += " dd-readonly";
        if (tile) cls += " dd-slot-filled";
        let badgeHtml = "";
        if (graded && evalRes) {
          const st = evalRes.slotStatuses[s.id];
          if (st === "correct") {
            cls += " dd-slot-ok";
            badgeHtml = `<span class="dd-slot-badge">✓</span>`;
          } else {
            cls += " dd-slot-err";
            badgeHtml = `<span class="dd-slot-badge">✕</span>`;
          }
        }

        let innerHtml = "";
        if (tile) {
          const imgW = (W / tile.w) * 100;
          const imgH = (H / tile.h) * 100;
          const imgL = -(tile.x / tile.w) * 100;
          const imgT = -(tile.y / tile.h) * 100;
          innerHtml = `
            <div class="dd-crop-box">
              <img src="${escapeHtml(dd.boardImage)}" draggable="false" alt="" style="width:${imgW}%;height:${imgH}%;left:${imgL}%;top:${imgT}%;" />
            </div>
            ${!readonly ? `<button type="button" class="dd-remove-btn" data-dd-remove-slot="${s.id}" data-dd-board="${escapeHtml(boardKey)}" data-dd-ctx="${context}" data-dd-qid="${q.id}" title="Убрать">×</button>` : ""}
          `;
        }

        const style = `left:${(s.x / W) * 100}%;top:${(s.y / H) * 100}%;width:${(s.w / W) * 100}%;height:${(s.h / H) * 100}%;`;
        return `<div class="${cls}" style="${style}" data-dd-slot="${s.id}" data-dd-placed="${tile ? tile.id : ""}" data-dd-board="${escapeHtml(boardKey)}" data-dd-ctx="${context}" data-dd-qid="${q.id}">${innerHtml}${badgeHtml}</div>`;
      })
      .join("");

    const hintText = readonly
      ? graded && evalRes
        ? `Результат: <strong>${evalRes.correctCount} из ${evalRes.totalSlots}</strong> ячеек верно`
        : `Правильное расположение (${dd.slots.length} ячеек)`
      : `Перетащите блоки слева в ячейки справа (или кликните блок → ячейку) · Заполнено: <strong>${filledCount} / ${dd.slots.length}</strong>`;

    return `
      <div class="dd-wrap" data-dd-wrap="${escapeHtml(boardKey)}">
        <div class="dd-toolbar">
          <div class="dd-toolbar-left">${hintText}</div>
          <div class="dd-toolbar-right">
            ${filledCount > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-dd-peek="${escapeHtml(boardKey)}">${isPeeking ? "👁 Показать блоки" : "👁 Подсмотреть слоты"}</button>` : ""}
            ${!readonly && filledCount > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-dd-reset="${escapeHtml(boardKey)}" data-dd-ctx="${context}" data-dd-qid="${q.id}">Сбросить</button>` : ""}
            ${extraToolbarHtml}
          </div>
        </div>
        <div class="dd-board ${isPeeking ? "dd-peek" : ""}" style="max-width:${maxW}px" data-dd-board-el="${escapeHtml(boardKey)}" data-dd-ctx="${context}" data-dd-qid="${q.id}">
          <img class="dd-board-bg" src="${escapeHtml(dd.boardImage)}" draggable="false" alt="Drag and Drop" />
          ${tilesHtml}
          ${slotsHtml}
        </div>
      </div>
    `;
  }

  function prepareExamQuestion(q, doShuffleOptions) {
    if (!isChoiceQuestion(q) || !doShuffleOptions) {
      return {
        id: q.id,
        optionOrder: q.options.map((o) => o.letter),
      };
    }
    return {
      id: q.id,
      optionOrder: shuffleArray(q.options.map((o) => o.letter)),
    };
  }

  function getOrderedOptions(q, optionOrder) {
    const letters = ["A", "B", "C", "D", "E", "F", "G", "H"];
    const order = optionOrder && optionOrder.length ? optionOrder : q.options.map((o) => o.letter);
    const byLetter = new Map(q.options.map((o) => [o.letter, o]));
    return order
      .map((origLetter, idx) => {
        const opt = byLetter.get(origLetter);
        if (!opt) return null;
        return {
          ...opt,
          origLetter: opt.letter,
          displayLetter: letters[idx] || opt.letter,
        };
      })
      .filter(Boolean);
  }

  function evaluateQuestion(q, response) {
    if (isChoiceQuestion(q)) {
      const picked = Array.isArray(response?.selected) ? [...response.selected].sort() : [];
      if (picked.length === 0) return "skipped";
      const correct = [...q.correctAnswer].sort();
      if (picked.length === correct.length && picked.every((v, i) => v === correct[i])) {
        return "correct";
      }
      return "wrong";
    }
    if (isInteractiveDD(q)) {
      return evaluateDragDrop(q, response?.placements || {}).status;
    }
    // Non-interactive Drag & drop / Simulation self-grade
    if (response?.selfGrade === "correct") return "correct";
    if (response?.selfGrade === "wrong") return "wrong";
    return "skipped";
  }

  function renderCommunityVotesHtml(q, orderedOptions) {
    if (!q.communityVotes || q.communityVotes.length === 0) return "";

    // Map original letters to display letters if shuffled
    const origToDisplay = new Map();
    if (orderedOptions) {
      orderedOptions.forEach((o) => origToDisplay.set(o.origLetter, o.displayLetter));
    }
    const isShuffled = orderedOptions && orderedOptions.some((o) => o.origLetter !== o.displayLetter);

    const mapAnswerLabel = (ans) => {
      if (ans === "Other" || !isShuffled) return ans;
      return ans
        .split("")
        .map((ch) => origToDisplay.get(ch) || ch)
        .sort()
        .join("");
    };

    const segs = q.communityVotes
      .map((v, i) => {
        const lbl = mapAnswerLabel(v.answer);
        const cls = `vote-seg vote-seg-${Math.min(i, 3)}`;
        const showText = v.percent >= 12 ? `${escapeHtml(lbl)} (${v.percent}%)` : "";
        return `<div class="${cls}" style="width:${v.percent}%" title="${escapeHtml(lbl)}: ${v.percent}%">${showText}</div>`;
      })
      .join("");

    const legend = q.communityVotes
      .map((v) => {
        const lbl = mapAnswerLabel(v.answer);
        const origHint = isShuffled && v.answer !== "Other" ? ` <span class="muted">(ориг. ${escapeHtml(v.answer)})</span>` : "";
        return `<span><strong>${escapeHtml(lbl)}</strong>${origHint}: ${v.percent}%</span>`;
      })
      .join("");

    const disagreeNote =
      q.communityAnswer &&
      q.communityAnswer.length > 0 &&
      q.correctAnswer.join("") !== q.communityAnswer.join("")
        ? `<span class="pill pill-amber">Мнение сообщества отличается от ключа ExamTopics</span>`
        : "";

    return `
      <div class="votes-box">
        <div class="votes-title">
          <span>Голоса сообщества ExamTopics</span>
          ${disagreeNote}
        </div>
        <div class="votes-bar">${segs}</div>
        <div class="votes-legend">${legend}</div>
      </div>
    `;
  }

  function renderImagesHtml(images, captionPrefix = "Схема") {
    if (!images || images.length === 0) return "";
    return `
      <div class="q-images">
        ${images
          .map(
            (src, idx) => `
          <div class="q-image-wrap" data-lightbox-src="${escapeHtml(src)}" data-lightbox-cap="${escapeHtml(captionPrefix)} ${idx + 1}">
            <img src="${escapeHtml(src)}" loading="lazy" alt="${escapeHtml(captionPrefix)}" />
            <span class="zoom-hint">🔍 Увеличить</span>
          </div>`
          )
          .join("")}
      </div>
    `;
  }

  // ==================== THEME ====================
  function initTheme() {
    const saved = localStorage.getItem(STORAGE_KEYS.theme) || "light";
    document.documentElement.setAttribute("data-theme", saved);
    $("theme-icon").textContent = saved === "dark" ? "☀️" : "🌙";
  }

  $("btn-theme").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem(STORAGE_KEYS.theme, next);
    $("theme-icon").textContent = next === "dark" ? "☀️" : "🌙";
  });

  // ==================== LIGHTBOX ====================
  let lightboxZoom = 1;

  function openLightbox(src, caption) {
    lightboxZoom = 1;
    $("lightbox-img").src = src;
    $("lightbox-img").style.transform = "scale(1)";
    $("lightbox-caption").textContent = caption || "Изображение";
    $("zoom-label").textContent = "100%";
    $("lightbox").classList.remove("hidden");
  }

  function closeLightbox() {
    $("lightbox").classList.add("hidden");
    $("lightbox-img").src = "";
  }

  function setLightboxZoom(z) {
    lightboxZoom = Math.min(3, Math.max(0.5, z));
    $("lightbox-img").style.transform = `scale(${lightboxZoom})`;
    $("zoom-label").textContent = `${Math.round(lightboxZoom * 100)}%`;
  }

  $("btn-zoom-in").addEventListener("click", () => setLightboxZoom(lightboxZoom + 0.25));
  $("btn-zoom-out").addEventListener("click", () => setLightboxZoom(lightboxZoom - 0.25));
  $("btn-zoom-reset").addEventListener("click", () => setLightboxZoom(1));
  $("btn-lightbox-close").addEventListener("click", closeLightbox);
  $("lightbox-stage").addEventListener("click", (e) => {
    if (e.target === $("lightbox-stage")) closeLightbox();
  });
  $("lightbox-stage").addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      setLightboxZoom(lightboxZoom + (e.deltaY < 0 ? 0.15 : -0.15));
    },
    { passive: false }
  );

  // Delegate image click -> lightbox
  document.addEventListener("click", (e) => {
    const wrap = e.target.closest("[data-lightbox-src]");
    if (wrap) {
      e.stopPropagation();
      openLightbox(wrap.getAttribute("data-lightbox-src"), wrap.getAttribute("data-lightbox-cap"));
    }
  });

  // ==================== VIEW ROUTER ====================
  function showView(name) {
    ["view-home", "view-exam", "view-study", "view-results"].forEach((id) => {
      $(id).classList.toggle("hidden", id !== `view-${name}`);
    });
    $("btn-back-home").classList.toggle("hidden", name === "home");
    if (name !== "exam") {
      stopExamTimer();
      $("topbar-session-info").innerHTML = "";
    }
    if (name === "home") {
      renderHome();
    }
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function goHomeWithConfirm() {
    if (!$("view-exam").classList.contains("hidden") && examSession) {
      saveActiveExam();
    }
    showView("home");
  }

  $("btn-home-logo").addEventListener("click", goHomeWithConfirm);
  $("btn-back-home").addEventListener("click", goHomeWithConfirm);

  // ==================== POOL FILTERING ====================
  function getPoolQuestions(poolKey) {
    switch (poolKey) {
      case "choice":
        return ALL_QUESTIONS.filter(isChoiceQuestion);
      case "single":
        return ALL_QUESTIONS.filter((q) => q.type === "single");
      case "multi":
        return ALL_QUESTIONS.filter((q) => q.type === "multi");
      case "drag_drop":
        return ALL_QUESTIONS.filter((q) => q.type === "drag_drop");
      case "simulation":
        return ALL_QUESTIONS.filter((q) => q.type === "simulation");
      case "mistakes":
        return ALL_QUESTIONS.filter((q) => store.mistakes.has(q.id));
      case "bookmarks":
        return ALL_QUESTIONS.filter((q) => store.bookmarks.has(q.id));
      case "all":
      default:
        return ALL_QUESTIONS;
    }
  }

  function getFilteredConfigQuestions() {
    const base = getPoolQuestions(config.pool);
    const from = Math.max(1, parseInt(config.rangeFrom, 10) || 1);
    const to = Math.min(ALL_QUESTIONS.length, parseInt(config.rangeTo, 10) || ALL_QUESTIONS.length);
    const kw = (config.keyword || "").trim().toLowerCase();

    return base.filter((q) => {
      if (q.id < from || q.id > to) return false;
      if (kw) {
        const hay = [
          `#${q.id}`,
          q.prompt,
          ...q.options.map((o) => o.text),
          q.answerText || "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }

  // ==================== HOME VIEW ====================
  function renderHome() {
    const counts = DATA.counts || {};
    const choiceTotal = (counts.single || 0) + (counts.multi || 0);
    $("hero-subtitle").textContent =
      `Полный пул из ${DATA.totalQuestions.toLocaleString("ru-RU")} вопросов ExamTopics (включая схемы, Drag & Drop и Simulation labs).`;

    $("hero-stats").innerHTML = `
      <div class="stat-chip">
        <strong>${DATA.totalQuestions}</strong>
        <span>Всего вопросов</span>
      </div>
      <div class="stat-chip">
        <strong style="color:var(--red)">${store.mistakes.size}</strong>
        <span>В банке ошибок</span>
      </div>
      <div class="stat-chip">
        <strong style="color:var(--amber)">${store.bookmarks.size}</strong>
        <span>В избранном</span>
      </div>
      <div class="stat-chip">
        <strong style="color:var(--primary)">${store.history.length}</strong>
        <span>Пройдено тестов</span>
      </div>
    `;

    // Resume banner
    const savedExam = loadJSON(STORAGE_KEYS.activeExam, null);
    if (savedExam && Array.isArray(savedExam.items) && savedExam.items.length > 0) {
      const answered = Object.keys(savedExam.responses || {}).length;
      $("resume-meta").textContent =
        `Отвечено ${answered} из ${savedExam.items.length} · Вопрос ${savedExam.currentIndex + 1}`;
      $("resume-banner").classList.remove("hidden");
    } else {
      $("resume-banner").classList.add("hidden");
    }

    // Pool pills
    const pools = [
      { key: "choice", label: "Тестовые (A/B/C/D)", count: choiceTotal },
      { key: "all", label: "Все вопросы", count: DATA.totalQuestions },
      { key: "single", label: "Один ответ", count: counts.single || 0 },
      { key: "multi", label: "Несколько ответов", count: counts.multi || 0 },
      { key: "drag_drop", label: "Drag & Drop", count: counts.drag_drop || 0 },
      { key: "simulation", label: "Simulation", count: counts.simulation || 0 },
      { key: "mistakes", label: "Мои ошибки", count: store.mistakes.size },
      { key: "bookmarks", label: "Избранное", count: store.bookmarks.size },
    ];

    $("pool-pills").innerHTML = pools
      .map(
        (p) => `
      <button type="button" class="chip ${config.pool === p.key ? "active" : ""}" data-pool="${p.key}">
        ${escapeHtml(p.label)}
        <span class="chip-count">${p.count}</span>
      </button>`
      )
      .join("");

    // Mode panels
    $("exam-options-panel").classList.toggle("hidden", config.mode !== "exam");
    $("study-options-panel").classList.toggle("hidden", config.mode !== "study");
    document.querySelectorAll(".mode-card").forEach((el) => {
      el.classList.toggle("active", el.dataset.mode === config.mode);
    });

    updateMatchSummary();
    renderHistory();
  }

  function updateMatchSummary() {
    const matched = getFilteredConfigQuestions();
    const n = matched.length;
    const requested = config.count === "all" ? n : Math.min(n, parseInt(config.count, 10) || n);

    const btn = $("btn-start");
    btn.disabled = n === 0;

    if (n === 0) {
      $("match-summary").innerHTML =
        `<strong style="color:var(--red)">По текущим фильтрам вопросов не найдено.</strong> Измените категорию, диапазон или поиск.`;
    } else if (config.mode === "study") {
      $("match-summary").innerHTML =
        `Найдено <strong>${n}</strong> вопр. → откроется <strong>${requested}</strong> в режиме обучения (правильные ответы видны сразу).`;
      btn.textContent = `Открыть обучение (${requested}) →`;
    } else {
      $("match-summary").innerHTML =
        `Найдено <strong>${n}</strong> вопр. → в пробник попадёт <strong>${requested}</strong>.`;
      btn.textContent = `Начать пробник (${requested}) →`;
    }
  }

  function renderHistory() {
    const list = $("history-list");
    $("btn-clear-mistakes").classList.toggle("hidden", store.mistakes.size === 0);
    $("btn-clear-history").classList.toggle("hidden", store.history.length === 0);

    if (store.history.length === 0) {
      list.innerHTML = `<div class="muted">Вы ещё не завершили ни одного пробника. Выберите настройки выше и начните первый тест!</div>`;
      return;
    }

    list.innerHTML = store.history
      .slice(0, 15)
      .map((h, idx) => {
        const pass = h.percent >= 82;
        return `
          <div class="history-item">
            <div class="history-left">
              <span class="history-score ${pass ? "pass" : "fail"}">${h.percent}%</span>
              <div>
                <div>
                  <strong>${h.correct} / ${h.total}</strong> верно
                  ${h.wrong > 0 ? `· <span style="color:var(--red)">${h.wrong} ош.</span>` : ""}
                  ${h.skipped > 0 ? `· <span class="muted">${h.skipped} проп.</span>` : ""}
                </div>
                <div class="muted">${escapeHtml(h.date)} · ${formatDuration(h.durationSec)} · ${escapeHtml(h.poolLabel || "")}</div>
              </div>
            </div>
            <div>
              ${
                h.wrongIds && h.wrongIds.length > 0
                  ? `<button class="btn btn-secondary btn-sm" data-retry-history="${idx}" type="button">Пересдать ошибки (${h.wrongIds.length})</button>`
                  : `<span class="pill pill-green">Без ошибок!</span>`
              }
            </div>
          </div>`;
      })
      .join("");
  }

  // Home event bindings
  document.querySelectorAll(".mode-card").forEach((card) => {
    card.addEventListener("click", () => {
      config.mode = card.dataset.mode;
      if (config.mode === "study" && config.count === "50") {
        // Keep user choice or make it seamless
      }
      renderHome();
    });
  });

  $("pool-pills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pool]");
    if (!btn) return;
    config.pool = btn.dataset.pool;
    renderHome();
  });

  $("count-pills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-count]");
    if (!btn) return;
    config.count = btn.dataset.count;
    $("count-pills")
      .querySelectorAll(".chip")
      .forEach((c) => c.classList.toggle("active", c === btn));
    updateMatchSummary();
  });

  $("timer-pills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-timer]");
    if (!btn) return;
    config.timerMinutes = parseInt(btn.dataset.timer, 10) || 0;
    $("timer-pills")
      .querySelectorAll(".chip")
      .forEach((c) => c.classList.toggle("active", c === btn));
  });

  $("study-layout-pills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-layout]");
    if (!btn) return;
    config.studyLayout = btn.dataset.layout;
    $("study-layout-pills")
      .querySelectorAll(".chip")
      .forEach((c) => c.classList.toggle("active", c === btn));
  });

  $("input-range-from").addEventListener("input", (e) => {
    config.rangeFrom = e.target.value;
    updateMatchSummary();
  });

  $("input-range-to").addEventListener("input", (e) => {
    config.rangeTo = e.target.value;
    updateMatchSummary();
  });

  $("input-keyword").addEventListener("input", (e) => {
    config.keyword = e.target.value;
    updateMatchSummary();
  });

  $("chk-shuffle-q").addEventListener("change", (e) => (config.shuffleQuestions = e.target.checked));
  $("chk-shuffle-opt").addEventListener("change", (e) => (config.shuffleOptions = e.target.checked));
  $("chk-instant-check").addEventListener("change", (e) => (config.instantCheck = e.target.checked));
  $("chk-study-shuffle").addEventListener("change", (e) => (config.studyShuffle = e.target.checked));

  $("btn-clear-history").addEventListener("click", () => {
    if (!confirm("Очистить всю историю пройденных попыток?")) return;
    store.history = [];
    persistHistory();
    renderHome();
  });

  $("btn-clear-mistakes").addEventListener("click", () => {
    if (!confirm("Очистить накопленный банк ошибок?")) return;
    store.mistakes.clear();
    persistMistakes();
    renderHome();
  });

  $("history-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-retry-history]");
    if (!btn) return;
    const h = store.history[parseInt(btn.dataset.retryHistory, 10)];
    if (!h || !h.wrongIds || !h.wrongIds.length) return;
    const qs = h.wrongIds.map((id) => QUESTION_BY_ID.get(id)).filter(Boolean);
    startExamWithQuestions(qs, "Работа над ошибками", {
      shuffleQuestions: true,
      shuffleOptions: config.shuffleOptions,
      instantCheck: config.instantCheck,
      timerMinutes: 0,
    });
  });

  $("btn-resume-exam").addEventListener("click", () => {
    const saved = loadJSON(STORAGE_KEYS.activeExam, null);
    if (!saved) return;
    examSession = saved;
    examSession.lastResumedAt = Date.now();
    showView("exam");
    startExamTimer();
    renderExam();
  });

  $("btn-discard-exam").addEventListener("click", () => {
    localStorage.removeItem(STORAGE_KEYS.activeExam);
    renderHome();
  });

  $("btn-start").addEventListener("click", () => {
    let qs = getFilteredConfigQuestions();
    if (qs.length === 0) return;

    const poolNames = {
      choice: "Тестовые (A/B/C/D)",
      all: "Все вопросы",
      single: "Один ответ",
      multi: "Несколько ответов",
      drag_drop: "Drag & Drop",
      simulation: "Simulation",
      mistakes: "Мои ошибки",
      bookmarks: "Избранное",
    };

    if (config.mode === "study") {
      if (config.studyShuffle) qs = shuffleArray(qs);
      if (config.count !== "all") {
        qs = qs.slice(0, parseInt(config.count, 10) || qs.length);
      }
      startStudyMode(qs);
    } else {
      if (config.shuffleQuestions) qs = shuffleArray(qs);
      if (config.count !== "all") {
        qs = qs.slice(0, parseInt(config.count, 10) || qs.length);
      }
      startExamWithQuestions(qs, poolNames[config.pool] || "Пробник", {
        shuffleQuestions: config.shuffleQuestions,
        shuffleOptions: config.shuffleOptions,
        instantCheck: config.instantCheck,
        timerMinutes: config.timerMinutes,
      });
    }
  });

  // ==================== EXAM MODE ====================
  function saveActiveExam() {
    if (!examSession) return;
    const elapsedNow = examSession.elapsedSec + Math.floor((Date.now() - examSession.lastResumedAt) / 1000);
    saveJSON(STORAGE_KEYS.activeExam, {
      ...examSession,
      elapsedSec: elapsedNow,
      lastResumedAt: Date.now(),
    });
  }

  function startExamWithQuestions(qs, poolLabel, opts) {
    examSession = {
      poolLabel,
      items: qs.map((q) => prepareExamQuestion(q, opts.shuffleOptions)),
      responses: {}, // qId -> { selected: [], checked: bool, revealed: bool, selfGrade: 'correct'|'wrong'|null }
      flags: {}, // qId -> true
      currentIndex: 0,
      instantCheck: !!opts.instantCheck,
      timerTotalSec: (opts.timerMinutes || 0) * 60,
      elapsedSec: 0,
      lastResumedAt: Date.now(),
    };
    saveActiveExam();
    showView("exam");
    startExamTimer();
    renderExam();
  }

  function stopExamTimer() {
    if (examTimerInterval) {
      clearInterval(examTimerInterval);
      examTimerInterval = null;
    }
  }

  function getExamElapsedSec() {
    if (!examSession) return 0;
    return examSession.elapsedSec + Math.floor((Date.now() - examSession.lastResumedAt) / 1000);
  }

  function updateTopbarExamInfo() {
    if (!examSession) return;
    const elapsed = getExamElapsedSec();
    const answered = examSession.items.filter((it) => {
      const q = QUESTION_BY_ID.get(it.id);
      return hasResponseAnswer(q, examSession.responses[it.id]);
    }).length;

    let timerHtml = `<span class="session-pill">⏱ ${formatDuration(elapsed)}</span>`;
    if (examSession.timerTotalSec > 0) {
      const left = Math.max(0, examSession.timerTotalSec - elapsed);
      const warn = left <= 300 ? "timer-warn" : "";
      timerHtml = `<span class="session-pill ${warn}">⏳ Осталось ${formatDuration(left)}</span>`;
      if (left === 0) {
        stopExamTimer();
        finishExam(true);
        return;
      }
    }

    $("topbar-session-info").innerHTML = `
      <span class="session-pill">Вопрос ${examSession.currentIndex + 1} / ${examSession.items.length}</span>
      <span class="session-pill">Отвечено: ${answered}</span>
      ${timerHtml}
    `;
  }

  function startExamTimer() {
    stopExamTimer();
    updateTopbarExamInfo();
    examTimerInterval = setInterval(updateTopbarExamInfo, 1000);
  }

  function renderExam() {
    if (!examSession) return;
    const item = examSession.items[examSession.currentIndex];
    const q = QUESTION_BY_ID.get(item.id);
    const resp = examSession.responses[q.id] || {
      selected: [],
      checked: false,
      revealed: false,
      selfGrade: null,
    };
    const isFlagged = !!examSession.flags[q.id];
    const isStarred = store.bookmarks.has(q.id);
    const orderedOpts = isChoiceQuestion(q) ? getOrderedOptions(q, item.optionOrder) : [];

    // Progress bar
    const pct = ((examSession.currentIndex + 1) / examSession.items.length) * 100;
    $("exam-progress-fill").style.width = `${pct}%`;
    updateTopbarExamInfo();

    // Build question card HTML
    let bodyHtml = "";

    if (isChoiceQuestion(q)) {
      const isMulti = q.type === "multi";
      const needCount = q.chooseCount || q.correctAnswer.length;
      const instruction = isMulti
        ? `Выберите ${needCount} варианта ответа (выбрано: ${resp.selected.length})`
        : "Выберите 1 правильный ответ";

      const optsHtml = orderedOpts
        .map((opt) => {
          const isSelected = resp.selected.includes(opt.origLetter);
          const isCorrect = q.correctAnswer.includes(opt.origLetter);
          let cls = "option-item";
          const badges = [];

          if (resp.checked) {
            cls += " static";
            if (isCorrect) {
              cls += " correct";
              badges.push(
                isSelected
                  ? `<span class="pill pill-green">Ваш ответ ✓</span>`
                  : `<span class="pill pill-green">Правильный ответ</span>`
              );
            } else if (isSelected) {
              cls += " wrong";
              badges.push(`<span class="pill pill-red">Ваш ответ (ошибка)</span>`);
            }
          } else if (isSelected) {
            cls += " selected";
          }

          const imgsHtml = (opt.images || [])
            .map(
              (src) =>
                `<img class="option-img-thumb" src="${escapeHtml(src)}" data-lightbox-src="${escapeHtml(src)}" data-lightbox-cap="Вариант ${opt.displayLetter}" alt="Вариант ${opt.displayLetter}" />`
            )
            .join("");

          return `
            <button type="button" class="${cls}" data-opt-orig="${opt.origLetter}" ${resp.checked ? "disabled" : ""}>
              <span class="option-letter">${opt.displayLetter}</span>
              <span class="option-content">
                ${opt.text ? `<span class="option-text">${escapeHtml(opt.text)}</span>` : ""}
                ${imgsHtml}
                ${badges.length ? `<span class="option-badges">${badges.join("")}</span>` : ""}
              </span>
            </button>
          `;
        })
        .join("");

      bodyHtml = `
        <div class="q-instruction">${instruction}</div>
        <div class="options-list">${optsHtml}</div>
        ${resp.checked ? renderCommunityVotesHtml(q, orderedOpts) : ""}
      `;
    } else if (isInteractiveDD(q)) {
      const boardKey = `exam_${q.id}`;
      const pl = resp.placements || {};
      const boardHtml = renderDragDropBoardHtml(q, pl, {
        boardKey,
        context: "exam",
        readonly: !!resp.checked,
        graded: !!resp.checked,
      });
      let checkedSolutionHtml = "";
      if (resp.checked) {
        const ddEval = evaluateDragDrop(q, pl);
        if (ddEval.status === "correct") {
          checkedSolutionHtml = `
            <div class="solution-box">
              <div class="solution-box-head">
                <strong>✓ Всё расставлено верно (${ddEval.correctCount} из ${ddEval.totalSlots})!</strong>
              </div>
            </div>`;
        } else {
          checkedSolutionHtml = `
            <div class="solution-box">
              <div class="solution-box-head">
                <strong>Эталонное решение (верно ${ddEval.correctCount} из ${ddEval.totalSlots})</strong>
              </div>
              ${renderImagesHtml(q.answerImages, `Решение #${q.id}`)}
            </div>`;
        }
      }
      bodyHtml = `${boardHtml}${checkedSolutionHtml}`;
    } else {
      // Non-interactive Drag & Drop or Simulation
      const revealBlock = resp.revealed
        ? `
          <div class="solution-box">
            <div class="solution-box-head">
              <strong>Эталонное решение (${typeLabel(q)})</strong>
            </div>
            ${renderImagesHtml(q.answerImages, "Эталонное решение")}
            ${q.answerText ? `<pre class="solution-text">${escapeHtml(q.answerText)}</pre>` : ""}
          </div>
          <div class="self-grade-panel">
            <strong>Оцените свой ответ для итоговой статистики и разбора ошибок:</strong>
            <div class="self-grade-actions">
              <button type="button" class="btn ${resp.selfGrade === "correct" ? "btn-success" : "btn-secondary"}" data-self-grade="correct">
                ✓ Я ответил(а) верно
              </button>
              <button type="button" class="btn ${resp.selfGrade === "wrong" ? "btn-danger" : "btn-secondary"}" data-self-grade="wrong">
                ✕ Была ошибка / не знал(а)
              </button>
            </div>
          </div>
        `
        : `
          <div class="self-grade-panel">
            <span class="muted">Это задание формата <strong>${typeLabel(q)}</strong>. Продумайте решение, затем откройте эталонный ответ и отметьте результат.</span>
            <div>
              <button type="button" class="btn btn-primary" id="btn-reveal-interactive">Показать эталонный ответ</button>
            </div>
          </div>
        `;
      bodyHtml = revealBlock;
    }

    $("exam-question-card").innerHTML = `
      <div class="q-header">
        <div class="q-meta">
          <span class="q-num">Вопрос ${examSession.currentIndex + 1} из ${examSession.items.length}</span>
          <span class="pill pill-neutral">База #${q.id}</span>
          <span class="pill ${typePillClass(q)}">${typeLabel(q)}</span>
        </div>
        <div class="q-actions">
          <button type="button" class="icon-toggle ${isFlagged ? "active-flag" : ""}" id="btn-flag-q">
            🚩 ${isFlagged ? "Отмечен" : "Флаг"}
          </button>
          <button type="button" class="icon-toggle ${isStarred ? "active-star" : ""}" id="btn-star-q">
            ${isStarred ? "★ В избранном" : "☆ В избранное"}
          </button>
        </div>
      </div>
      ${q.prompt ? `<div class="q-prompt">${escapeHtml(q.prompt)}</div>` : ""}
      ${renderImagesHtml(getExhibitImages(q), `Вопрос #${q.id}`)}
      ${bodyHtml}
    `;

    // Footer buttons
    $("btn-exam-prev").disabled = examSession.currentIndex === 0;
    const isLast = examSession.currentIndex === examSession.items.length - 1;
    $("btn-exam-next").textContent = isLast ? "Завершить тест ✓" : "Далее →";

    const canInstantCheck = isChoiceQuestion(q) || isInteractiveDD(q);
    const showCheckBtn =
      examSession.instantCheck && canInstantCheck && !resp.checked && hasResponseAnswer(q, resp);
    $("btn-exam-check").classList.toggle("hidden", !showCheckBtn);

    renderExamNavigator();
  }

  function renderExamNavigator() {
    if (!examSession) return;
    let answeredCount = 0;
    const html = examSession.items
      .map((it, idx) => {
        const q = QUESTION_BY_ID.get(it.id);
        const r = examSession.responses[it.id];
        const hasAns = hasResponseAnswer(q, r);
        if (hasAns) answeredCount++;

        let cls = "nav-btn";
        if (idx === examSession.currentIndex) cls += " current";
        if (r?.checked || r?.selfGrade) {
          const res = evaluateQuestion(q, r);
          cls += res === "correct" ? " checked-ok" : " checked-err";
        } else if (hasAns) {
          cls += " answered";
        }
        if (examSession.flags[it.id]) cls += " flagged";
        return `<button type="button" class="${cls}" data-nav-idx="${idx}">${idx + 1}</button>`;
      })
      .join("");

    $("exam-nav-grid").innerHTML = html;
    $("nav-answered-count").textContent = `${answeredCount} / ${examSession.items.length}`;
  }

  // Exam card event delegation
  $("exam-question-card").addEventListener("click", (e) => {
    if (!examSession) return;
    const item = examSession.items[examSession.currentIndex];
    const q = QUESTION_BY_ID.get(item.id);

    if (e.target.closest("#btn-flag-q")) {
      if (examSession.flags[q.id]) delete examSession.flags[q.id];
      else examSession.flags[q.id] = true;
      saveActiveExam();
      renderExam();
      return;
    }

    if (e.target.closest("#btn-star-q")) {
      if (store.bookmarks.has(q.id)) store.bookmarks.delete(q.id);
      else store.bookmarks.add(q.id);
      persistBookmarks();
      renderExam();
      return;
    }

    if (e.target.closest("#btn-reveal-interactive")) {
      const resp = examSession.responses[q.id] || { selected: [], checked: false, revealed: false, selfGrade: null };
      resp.revealed = true;
      examSession.responses[q.id] = resp;
      saveActiveExam();
      renderExam();
      return;
    }

    const sgBtn = e.target.closest("[data-self-grade]");
    if (sgBtn) {
      const resp = examSession.responses[q.id] || { selected: [], checked: false, revealed: true, selfGrade: null };
      resp.selfGrade = sgBtn.dataset.selfGrade;
      resp.revealed = true;
      examSession.responses[q.id] = resp;
      saveActiveExam();
      renderExam();
      return;
    }

    const optBtn = e.target.closest("[data-opt-orig]");
    if (optBtn && !optBtn.disabled) {
      // If user clicked directly on an option image to zoom, don't toggle option
      if (e.target.closest("[data-lightbox-src]")) return;
      const orig = optBtn.dataset.optOrig;
      const resp = examSession.responses[q.id] || { selected: [], checked: false, revealed: false, selfGrade: null };
      if (q.type === "single") {
        resp.selected = [orig];
      } else {
        const idx = resp.selected.indexOf(orig);
        if (idx >= 0) resp.selected.splice(idx, 1);
        else resp.selected.push(orig);
      }
      examSession.responses[q.id] = resp;
      saveActiveExam();
      renderExam();
    }
  });

  $("exam-nav-grid").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-nav-idx]");
    if (!btn || !examSession) return;
    examSession.currentIndex = parseInt(btn.dataset.navIdx, 10);
    saveActiveExam();
    renderExam();
  });

  $("btn-exam-prev").addEventListener("click", () => {
    if (!examSession || examSession.currentIndex <= 0) return;
    examSession.currentIndex--;
    saveActiveExam();
    renderExam();
  });

  $("btn-exam-check").addEventListener("click", () => {
    if (!examSession) return;
    const qId = examSession.items[examSession.currentIndex].id;
    const q = QUESTION_BY_ID.get(qId);
    const resp = examSession.responses[qId];
    if (!hasResponseAnswer(q, resp)) return;
    resp.checked = true;
    saveActiveExam();
    renderExam();
  });

  $("btn-exam-next").addEventListener("click", () => {
    if (!examSession) return;
    if (examSession.currentIndex < examSession.items.length - 1) {
      examSession.currentIndex++;
      saveActiveExam();
      renderExam();
      window.scrollTo({ top: 0, behavior: "smooth" });
    } else {
      finishExam(false);
    }
  });

  $("btn-exam-finish").addEventListener("click", () => finishExam(false));

  $("btn-toggle-nav").addEventListener("click", () => {
    $("exam-sidebar").classList.toggle("open");
  });

  function finishExam(forcedByTimer) {
    if (!examSession) return;
    const total = examSession.items.length;
    const unanswered = examSession.items.filter((it) => {
      const q = QUESTION_BY_ID.get(it.id);
      return evaluateQuestion(q, examSession.responses[it.id]) === "skipped";
    }).length;

    if (!forcedByTimer && unanswered > 0) {
      const ok = confirm(
        `У вас осталось ${unanswered} неотвеченных вопросов из ${total}. Завершить тест и посмотреть разбор ошибок?`
      );
      if (!ok) return;
    }

    stopExamTimer();
    const durationSec = getExamElapsedSec();

    let correct = 0;
    let wrong = 0;
    let skipped = 0;
    const wrongIds = [];

    const details = examSession.items.map((it, idx) => {
      const q = QUESTION_BY_ID.get(it.id);
      const resp = examSession.responses[it.id] || { selected: [], selfGrade: null };
      const status = evaluateQuestion(q, resp);
      if (status === "correct") {
        correct++;
        // Remove from mistake bank once solved correctly!
        store.mistakes.delete(q.id);
      } else if (status === "wrong") {
        wrong++;
        wrongIds.push(q.id);
        store.mistakes.add(q.id);
      } else {
        skipped++;
        wrongIds.push(q.id);
      }
      return { idx: idx + 1, item: it, q, resp, status };
    });

    persistMistakes();

    const percent = total > 0 ? Math.round((correct / total) * 100) : 0;
    const nowStr = new Date().toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

    store.history.unshift({
      date: nowStr,
      poolLabel: examSession.poolLabel,
      total,
      correct,
      wrong,
      skipped,
      percent,
      durationSec,
      wrongIds,
    });
    persistHistory();

    lastResults = {
      poolLabel: examSession.poolLabel,
      total,
      correct,
      wrong,
      skipped,
      percent,
      durationSec,
      details,
      filter: wrong + skipped > 0 ? "mistakes" : "all",
    };

    examSession = null;
    localStorage.removeItem(STORAGE_KEYS.activeExam);

    showView("results");
    renderResults();
  }

  // ==================== RESULTS & MISTAKES REVIEW ====================
  function renderResults() {
    if (!lastResults) return;
    const r = lastResults;
    const pass = r.percent >= 82;
    const circumference = 2 * Math.PI * 48;
    const dashOffset = circumference * (1 - r.percent / 100);
    const strokeColor = pass ? "var(--green)" : r.percent >= 60 ? "var(--amber)" : "var(--red)";
    const mistakeCount = r.wrong + r.skipped;

    $("results-hero").innerHTML = `
      <div class="results-left">
        <div class="score-ring">
          <svg viewBox="0 0 112 112">
            <circle cx="56" cy="56" r="48" fill="none" stroke="var(--border)" stroke-width="10"></circle>
            <circle cx="56" cy="56" r="48" fill="none" stroke="${strokeColor}" stroke-width="10"
              stroke-linecap="round"
              stroke-dasharray="${circumference.toFixed(1)}"
              stroke-dashoffset="${dashOffset.toFixed(1)}"></circle>
          </svg>
          <div class="score-ring-text">
            <strong>${r.percent}%</strong>
            <span>${r.correct} / ${r.total}</span>
          </div>
        </div>

        <div class="results-summary">
          <h2>${pass ? "Отличный результат! Уровень сдачи CCNA" : "Тест завершён — разберите ошибки ниже"}</h2>
          <div class="muted">${escapeHtml(r.poolLabel)} · Время: ${formatDuration(r.durationSec)} · Порог CCNA ≈ 82%</div>
          <div class="results-stats-row">
            <span class="pill pill-green">✓ Правильно: ${r.correct}</span>
            <span class="pill pill-red">✕ Ошибки: ${r.wrong}</span>
            <span class="pill pill-amber">○ Пропущено: ${r.skipped}</span>
          </div>
        </div>
      </div>

      <div class="results-cta">
        ${
          mistakeCount > 0
            ? `<button class="btn btn-primary" id="btn-retry-mistakes" type="button">Пересдать только ошибки (${mistakeCount})</button>`
            : `<button class="btn btn-success" id="btn-new-exam-from-res" type="button">Идеально! Начать новый тест</button>`
        }
        ${
          mistakeCount > 0
            ? `<button class="btn btn-secondary" id="btn-study-mistakes" type="button">Открыть ошибки в режиме обучения</button>`
            : ""
        }
        <button class="btn btn-ghost" id="btn-results-home" type="button">← На главную</button>
      </div>
    `;

    // Filter tabs
    const tabs = [
      { key: "mistakes", label: `Только ошибки и пропуски (${mistakeCount})` },
      { key: "wrong", label: `Только неверные (${r.wrong})` },
      { key: "all", label: `Все вопросы (${r.total})` },
      { key: "correct", label: `Правильные (${r.correct})` },
    ];

    $("review-tabs").innerHTML = tabs
      .map(
        (t) =>
          `<button type="button" class="chip ${r.filter === t.key ? "active" : ""}" data-res-filter="${t.key}">${t.label}</button>`
      )
      .join("");

    // Bind CTA
    const retryBtn = $("btn-retry-mistakes");
    if (retryBtn) {
      retryBtn.addEventListener("click", () => {
        const qs = r.details.filter((d) => d.status !== "correct").map((d) => d.q);
        startExamWithQuestions(qs, "Работа над ошибками", {
          shuffleQuestions: true,
          shuffleOptions: config.shuffleOptions,
          instantCheck: config.instantCheck,
          timerMinutes: 0,
        });
      });
    }
    const studyErrBtn = $("btn-study-mistakes");
    if (studyErrBtn) {
      studyErrBtn.addEventListener("click", () => {
        const qs = r.details.filter((d) => d.status !== "correct").map((d) => d.q);
        startStudyMode(qs);
      });
    }
    const newBtn = $("btn-new-exam-from-res");
    if (newBtn) newBtn.addEventListener("click", () => showView("home"));
    $("btn-results-home").addEventListener("click", () => showView("home"));

    renderReviewCards();
  }

  function renderReviewCards() {
    if (!lastResults) return;
    const f = lastResults.filter;
    const filtered = lastResults.details.filter((d) => {
      if (f === "mistakes") return d.status !== "correct";
      if (f === "wrong") return d.status === "wrong";
      if (f === "correct") return d.status === "correct";
      return true;
    });

    if (filtered.length === 0) {
      $("review-list").innerHTML = `
        <div class="card empty-state">
          <strong>В этой категории вопросов нет.</strong>
        </div>`;
      return;
    }

    $("review-list").innerHTML = filtered
      .map((d) => {
        const { q, resp, status, item, idx } = d;
        const isStarred = store.bookmarks.has(q.id);
        const statusBadge =
          status === "correct"
            ? `<span class="pill pill-green">✓ Правильно</span>`
            : status === "wrong"
            ? `<span class="pill pill-red">✕ Ошибка</span>`
            : `<span class="pill pill-amber">○ Пропущено</span>`;

        const cardCls =
          status === "correct"
            ? "review-card-correct"
            : status === "wrong"
            ? "review-card-wrong"
            : "review-card-skipped";

        let bodyHtml = "";
        if (isChoiceQuestion(q)) {
          const orderedOpts = getOrderedOptions(q, item.optionOrder);
          const picked = resp.selected || [];

          const optsHtml = orderedOpts
            .map((opt) => {
              const isSelected = picked.includes(opt.origLetter);
              const isCorrect = q.correctAnswer.includes(opt.origLetter);
              let cls = "option-item static";
              const badges = [];
              if (isCorrect && isSelected) {
                cls += " correct";
                badges.push(`<span class="pill pill-green">Ваш ответ ✓</span>`);
              } else if (isCorrect) {
                cls += " correct";
                badges.push(`<span class="pill pill-green">Правильный ответ</span>`);
              } else if (isSelected) {
                cls += " wrong";
                badges.push(`<span class="pill pill-red">Ваш ответ (ошибка)</span>`);
              }

              const imgsHtml = (opt.images || [])
                .map(
                  (src) =>
                    `<img class="option-img-thumb" src="${escapeHtml(src)}" data-lightbox-src="${escapeHtml(src)}" data-lightbox-cap="Вариант ${opt.displayLetter}" alt="Вариант ${opt.displayLetter}" />`
                )
                .join("");

              return `
                <div class="${cls}">
                  <span class="option-letter">${opt.displayLetter}</span>
                  <span class="option-content">
                    ${opt.text ? `<span class="option-text">${escapeHtml(opt.text)}</span>` : ""}
                    ${imgsHtml}
                    ${badges.length ? `<span class="option-badges">${badges.join("")}</span>` : ""}
                  </span>
                </div>`;
            })
            .join("");

          bodyHtml = `
            <div class="options-list">${optsHtml}</div>
            ${renderCommunityVotesHtml(q, orderedOpts)}
          `;
        } else if (isInteractiveDD(q)) {
          const pl = resp.placements || {};
          const userBoardHtml = renderDragDropBoardHtml(q, pl, {
            boardKey: `rev_${q.id}`,
            context: "review",
            readonly: true,
            graded: true,
          });
          const solutionHtml =
            status !== "correct"
              ? `
              <div class="solution-box">
                <div class="solution-box-head">
                  <strong>✓ Правильный ответ (эталон)</strong>
                </div>
                ${renderImagesHtml(q.answerImages, `Решение #${q.id}`)}
              </div>`
              : "";
          bodyHtml = `${userBoardHtml}${solutionHtml}`;
        } else {
          bodyHtml = `
            <div class="solution-box">
              <div class="solution-box-head">
                <strong>Эталонное решение (${typeLabel(q)})</strong>
              </div>
              ${renderImagesHtml(q.answerImages, `Решение #${q.id}`)}
              ${q.answerText ? `<pre class="solution-text">${escapeHtml(q.answerText)}</pre>` : ""}
            </div>
          `;
        }

        return `
          <article class="question-card ${cardCls}">
            <div class="q-header">
              <div class="q-meta">
                ${statusBadge}
                <span class="q-num">№${idx} в тесте</span>
                <span class="pill pill-neutral">База #${q.id}</span>
                <span class="pill ${typePillClass(q)}">${typeLabel(q)}</span>
              </div>
              <div class="q-actions">
                <button type="button" class="icon-toggle ${isStarred ? "active-star" : ""}" data-review-star="${q.id}">
                  ${isStarred ? "★ В избранном" : "☆ В избранное"}
                </button>
              </div>
            </div>
            ${q.prompt ? `<div class="q-prompt">${escapeHtml(q.prompt)}</div>` : ""}
            ${renderImagesHtml(getExhibitImages(q), `Вопрос #${q.id}`)}
            ${bodyHtml}
          </article>
        `;
      })
      .join("");
  }

  $("review-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-res-filter]");
    if (!btn || !lastResults) return;
    lastResults.filter = btn.dataset.resFilter;
    $("review-tabs")
      .querySelectorAll(".chip")
      .forEach((c) => c.classList.toggle("active", c === btn));
    renderReviewCards();
  });

  $("review-list").addEventListener("click", (e) => {
    const starBtn = e.target.closest("[data-review-star]");
    if (!starBtn) return;
    const id = parseInt(starBtn.dataset.reviewStar, 10);
    if (store.bookmarks.has(id)) store.bookmarks.delete(id);
    else store.bookmarks.add(id);
    persistBookmarks();
    renderReviewCards();
  });

  // ==================== STUDY MODE (ANSWERS SHOWN INITIALLY) ====================
  function startStudyMode(qs) {
    studySession = {
      questions: qs,
      filtered: qs,
      layout: config.studyLayout || "card",
      index: 0,
      listPage: 0,
      pageSize: 20,
      revealAnswers: true,
      search: "",
      revealedIds: new Set(),
      ddPractice: {},
    };
    $("study-search").value = "";
    $("chk-study-reveal").checked = true;
    $("study-view-switch")
      .querySelectorAll(".chip")
      .forEach((c) => c.classList.toggle("active", c.dataset.layout === studySession.layout));

    showView("study");
    renderStudy();
  }

  function applyStudySearch() {
    const raw = (studySession.search || "").trim().toLowerCase();
    if (!raw) {
      studySession.filtered = studySession.questions;
    } else if (/^#?\d+$/.test(raw)) {
      const targetId = parseInt(raw.replace("#", ""), 10);
      studySession.filtered = studySession.questions.filter((q) => q.id === targetId);
    } else {
      studySession.filtered = studySession.questions.filter((q) => {
        const hay = [q.prompt, ...q.options.map((o) => o.text), q.answerText || ""]
          .join(" ")
          .toLowerCase();
        return hay.includes(raw);
      });
    }
    studySession.index = 0;
    studySession.listPage = 0;
    renderStudy();
  }

  function renderStudyCardHtml(q, posIdx, totalCount) {
    const isStarred = store.bookmarks.has(q.id);
    const showAns = studySession.revealAnswers || studySession.revealedIds.has(q.id);

    let bodyHtml = "";
    if (isChoiceQuestion(q)) {
      const orderedOpts = getOrderedOptions(q, null);
      const optsHtml = orderedOpts
        .map((opt) => {
          const isCorrect = q.correctAnswer.includes(opt.origLetter);
          const cls = showAns && isCorrect ? "option-item static correct" : "option-item static";
          const badges = [];
          if (showAns && isCorrect) {
            badges.push(`<span class="pill pill-green">✓ Правильный ответ</span>`);
          }
          if (showAns && opt.mostVoted) {
            badges.push(`<span class="pill pill-blue">Most Voted</span>`);
          }
          const imgsHtml = (opt.images || [])
            .map(
              (src) =>
                `<img class="option-img-thumb" src="${escapeHtml(src)}" data-lightbox-src="${escapeHtml(src)}" data-lightbox-cap="Вариант ${opt.displayLetter}" alt="Вариант ${opt.displayLetter}" />`
            )
            .join("");

          return `
            <div class="${cls}">
              <span class="option-letter">${opt.displayLetter}</span>
              <span class="option-content">
                ${opt.text ? `<span class="option-text">${escapeHtml(opt.text)}</span>` : ""}
                ${imgsHtml}
                ${badges.length ? `<span class="option-badges">${badges.join("")}</span>` : ""}
              </span>
            </div>`;
        })
        .join("");

      const answerBanner = showAns
        ? `
          <div class="solution-box">
            <div class="solution-box-head">
              <strong>✓ Правильный ответ: ${escapeHtml(q.correctAnswer.join(", "))}</strong>
              ${
                q.communityAnswer && q.communityAnswer.length
                  ? `<span class="muted">Сообщество: ${escapeHtml(q.communityAnswer.join(", "))}</span>`
                  : ""
              }
            </div>
          </div>
          ${renderCommunityVotesHtml(q, orderedOpts)}
        `
        : `<div><button type="button" class="btn btn-primary btn-sm" data-study-reveal-one="${q.id}">Показать правильный ответ</button></div>`;

      bodyHtml = `
        <div class="options-list">${optsHtml}</div>
        ${answerBanner}
      `;
    } else if (isInteractiveDD(q)) {
      const prac = studySession.ddPractice[q.id];
      const inPractice = Boolean(prac?.active || !showAns);
      if (!inPractice) {
        // Show solved interactive board right from the start + button to try dragging yourself!
        const solvedPlacements = buildCorrectPlacements(q.dragDrop);
        bodyHtml = renderDragDropBoardHtml(q, solvedPlacements, {
          boardKey: `study_${q.id}`,
          context: "study",
          readonly: true,
          graded: true,
          extraToolbarHtml: `<button type="button" class="btn btn-secondary btn-sm" data-study-dd-try="${q.id}">Попробовать перетащить самому</button>`,
        });
      } else {
        const pl = prac?.placements || {};
        const isChecked = !!prac?.checked;
        const filled = Object.keys(pl).length > 0;
        const extraBtns = `
          ${!isChecked && filled ? `<button type="button" class="btn btn-primary btn-sm" data-study-dd-check="${q.id}">Проверить</button>` : ""}
          <button type="button" class="btn btn-secondary btn-sm" data-study-dd-show="${q.id}">Показать правильный ответ</button>
        `;
        bodyHtml = renderDragDropBoardHtml(q, pl, {
          boardKey: `study_${q.id}`,
          context: "study",
          readonly: isChecked,
          graded: isChecked,
          extraToolbarHtml: extraBtns,
        });
      }
    } else {
      bodyHtml = showAns
        ? `
          <div class="solution-box">
            <div class="solution-box-head">
              <strong>✓ Правильный ответ (${typeLabel(q)})</strong>
            </div>
            ${renderImagesHtml(q.answerImages, `Решение #${q.id}`)}
            ${q.answerText ? `<pre class="solution-text">${escapeHtml(q.answerText)}</pre>` : ""}
          </div>
        `
        : `<div><button type="button" class="btn btn-primary btn-sm" data-study-reveal-one="${q.id}">Показать эталонное решение</button></div>`;
    }

    return `
      <article class="question-card">
        <div class="q-header">
          <div class="q-meta">
            <span class="q-num">Вопрос ${posIdx + 1} из ${totalCount}</span>
            <span class="pill pill-neutral">База #${q.id}</span>
            <span class="pill ${typePillClass(q)}">${typeLabel(q)}</span>
            ${showAns && !(studySession.ddPractice[q.id]?.active) ? `<span class="pill pill-green">Ответ показан</span>` : ""}
          </div>
          <div class="q-actions">
            <button type="button" class="icon-toggle ${isStarred ? "active-star" : ""}" data-study-star="${q.id}">
              ${isStarred ? "★ В избранном" : "☆ В избранное"}
            </button>
          </div>
        </div>
        ${q.prompt ? `<div class="q-prompt">${escapeHtml(q.prompt)}</div>` : ""}
        ${renderImagesHtml(getExhibitImages(q), `Вопрос #${q.id}`)}
        ${bodyHtml}
      </article>
    `;
  }

  function renderStudy() {
    const list = studySession.filtered;
    const total = list.length;

    $("topbar-session-info").innerHTML = `
      <span class="session-pill">💡 Режим обучения</span>
      <span class="session-pill">Вопросов: ${total}</span>
    `;

    if (total === 0) {
      $("study-counter").textContent = "Ничего не найдено";
      $("study-content").innerHTML = `<div class="card empty-state">По вашему запросу вопросов не найдено.</div>`;
      $("study-pager").innerHTML = "";
      return;
    }

    if (studySession.layout === "card") {
      studySession.index = Math.max(0, Math.min(total - 1, studySession.index));
      const q = list[studySession.index];
      $("study-counter").textContent = `Показан ${studySession.index + 1} из ${total} (База #${q.id})`;
      $("study-content").innerHTML = renderStudyCardHtml(q, studySession.index, total);
      $("study-pager").innerHTML = `
        <button class="btn btn-secondary" id="btn-study-prev" type="button" ${studySession.index === 0 ? "disabled" : ""}>← Предыдущий</button>
        <span class="muted">${studySession.index + 1} / ${total}</span>
        <button class="btn btn-primary" id="btn-study-next" type="button" ${studySession.index >= total - 1 ? "disabled" : ""}>Следующий →</button>
      `;
    } else {
      const totalPages = Math.ceil(total / studySession.pageSize);
      studySession.listPage = Math.max(0, Math.min(totalPages - 1, studySession.listPage));
      const start = studySession.listPage * studySession.pageSize;
      const end = Math.min(total, start + studySession.pageSize);
      $("study-counter").textContent = `Показаны ${start + 1}–${end} из ${total} (стр. ${studySession.listPage + 1} из ${totalPages})`;

      const slice = list.slice(start, end);
      $("study-content").innerHTML = slice.map((q, i) => renderStudyCardHtml(q, start + i, total)).join("");
      $("study-pager").innerHTML = `
        <button class="btn btn-secondary" id="btn-study-prev" type="button" ${studySession.listPage === 0 ? "disabled" : ""}>← Пред. страница</button>
        <span class="muted">Страница ${studySession.listPage + 1} из ${totalPages}</span>
        <button class="btn btn-primary" id="btn-study-next" type="button" ${studySession.listPage >= totalPages - 1 ? "disabled" : ""}>След. страница →</button>
      `;
    }
  }

  $("study-search").addEventListener("input", (e) => {
    studySession.search = e.target.value;
    applyStudySearch();
  });

  $("study-view-switch").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-layout]");
    if (!btn) return;
    studySession.layout = btn.dataset.layout;
    if (studySession.layout === "list") {
      studySession.listPage = Math.floor(studySession.index / studySession.pageSize);
    } else {
      studySession.index = studySession.listPage * studySession.pageSize;
    }
    $("study-view-switch")
      .querySelectorAll(".chip")
      .forEach((c) => c.classList.toggle("active", c === btn));
    renderStudy();
  });

  $("chk-study-reveal").addEventListener("change", (e) => {
    studySession.revealAnswers = e.target.checked;
    if (studySession.revealAnswers) {
      studySession.ddPractice = {};
    } else {
      studySession.revealedIds.clear();
    }
    renderStudy();
  });

  $("btn-study-jump").addEventListener("click", () => {
    const val = parseInt($("study-jump-input").value, 10);
    if (!val || studySession.filtered.length === 0) return;
    // Try exact question #id first, else 1-based position
    let idx = studySession.filtered.findIndex((q) => q.id === val);
    if (idx < 0) idx = Math.max(0, Math.min(studySession.filtered.length - 1, val - 1));
    studySession.index = idx;
    studySession.listPage = Math.floor(idx / studySession.pageSize);
    renderStudy();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  $("study-content").addEventListener("click", (e) => {
    const starBtn = e.target.closest("[data-study-star]");
    if (starBtn) {
      const id = parseInt(starBtn.dataset.studyStar, 10);
      if (store.bookmarks.has(id)) store.bookmarks.delete(id);
      else store.bookmarks.add(id);
      persistBookmarks();
      renderStudy();
      return;
    }
    const revBtn = e.target.closest("[data-study-reveal-one]");
    if (revBtn) {
      studySession.revealedIds.add(parseInt(revBtn.dataset.studyRevealOne, 10));
      renderStudy();
      return;
    }
    const tryBtn = e.target.closest("[data-study-dd-try]");
    if (tryBtn) {
      const id = parseInt(tryBtn.dataset.studyDdTry, 10);
      studySession.ddPractice[id] = { active: true, placements: {}, checked: false };
      ddSelectedTile = null;
      renderStudy();
      return;
    }
    const chkBtn = e.target.closest("[data-study-dd-check]");
    if (chkBtn) {
      const id = parseInt(chkBtn.dataset.studyDdCheck, 10);
      if (!studySession.ddPractice[id]) {
        studySession.ddPractice[id] = { active: true, placements: {}, checked: false };
      }
      studySession.ddPractice[id].checked = true;
      ddSelectedTile = null;
      renderStudy();
      return;
    }
    const showBtn = e.target.closest("[data-study-dd-show]");
    if (showBtn) {
      const id = parseInt(showBtn.dataset.studyDdShow, 10);
      delete studySession.ddPractice[id];
      studySession.revealedIds.add(id);
      ddSelectedTile = null;
      renderStudy();
    }
  });

  // ==================== INTERACTIVE DRAG & DROP CONTROLLER ====================
  function getDDPlacementsContainer(ctx, qId) {
    if (ctx === "exam" && examSession) {
      if (!examSession.responses[qId]) {
        examSession.responses[qId] = {
          selected: [],
          checked: false,
          revealed: false,
          selfGrade: null,
          placements: {},
        };
      }
      if (!examSession.responses[qId].placements) {
        examSession.responses[qId].placements = {};
      }
      return examSession.responses[qId].placements;
    }
    if (ctx === "study") {
      if (!studySession.ddPractice[qId]) {
        studySession.ddPractice[qId] = { active: true, placements: {}, checked: false };
      }
      return studySession.ddPractice[qId].placements;
    }
    return null;
  }

  function rerenderDDContext(ctx) {
    if (ctx === "exam") {
      saveActiveExam();
      renderExam();
    } else if (ctx === "study") {
      renderStudy();
    } else if (ctx === "review") {
      renderReviewCards();
    }
  }

  function placeDDTile(ctx, qId, tileId, targetSlotId, fromSlotId) {
    const pl = getDDPlacementsContainer(ctx, qId);
    if (!pl) return;

    // Find if this tile is currently in another slot
    let existingSlot = fromSlotId !== null && fromSlotId !== undefined ? String(fromSlotId) : null;
    if (existingSlot === null) {
      for (const [k, v] of Object.entries(pl)) {
        if (v === tileId) {
          existingSlot = k;
          break;
        }
      }
    }

    const targetKey = String(targetSlotId);
    if (existingSlot === targetKey) return;

    const displacedTile = pl[targetKey];
    if (existingSlot !== null) {
      if (displacedTile !== undefined && displacedTile !== null) {
        pl[existingSlot] = displacedTile; // Swap
      } else {
        delete pl[existingSlot];
      }
    }
    pl[targetKey] = tileId;
    ddSelectedTile = null;
    rerenderDDContext(ctx);
  }

  function removeDDSlot(ctx, qId, slotId) {
    const pl = getDDPlacementsContainer(ctx, qId);
    if (!pl) return;
    delete pl[String(slotId)];
    ddSelectedTile = null;
    rerenderDDContext(ctx);
  }

  function resetDDBoard(ctx, qId) {
    if (ctx === "exam" && examSession && examSession.responses[qId]) {
      examSession.responses[qId].placements = {};
    } else if (ctx === "study" && studySession.ddPractice[qId]) {
      studySession.ddPractice[qId].placements = {};
      studySession.ddPractice[qId].checked = false;
    }
    ddSelectedTile = null;
    rerenderDDContext(ctx);
  }

  // Toolbar clicks (remove, reset, peek)
  document.addEventListener("click", (e) => {
    const rmBtn = e.target.closest("[data-dd-remove-slot]");
    if (rmBtn) {
      e.stopPropagation();
      removeDDSlot(rmBtn.dataset.ddCtx, parseInt(rmBtn.dataset.ddQid, 10), parseInt(rmBtn.dataset.ddRemoveSlot, 10));
      return;
    }

    const resetBtn = e.target.closest("[data-dd-reset]");
    if (resetBtn) {
      e.stopPropagation();
      resetDDBoard(resetBtn.dataset.ddCtx, parseInt(resetBtn.dataset.ddQid, 10));
      return;
    }

    const peekBtn = e.target.closest("[data-dd-peek]");
    if (peekBtn) {
      e.stopPropagation();
      const key = peekBtn.dataset.ddPeek;
      if (ddPeekBoards.has(key)) ddPeekBoards.delete(key);
      else ddPeekBoards.add(key);
      const boardEl = document.querySelector(`[data-dd-board-el="${CSS.escape(key)}"]`);
      if (boardEl) boardEl.classList.toggle("dd-peek", ddPeekBoards.has(key));
      peekBtn.textContent = ddPeekBoards.has(key) ? "👁 Показать блоки" : "👁 Подсмотреть слоты";
      return;
    }
  });

  // Unified Pointer Drag + Click-to-Place controller
  let activeDrag = null;

  function createDDGhost(q, tileId, rect) {
    const dd = q.dragDrop;
    const tile = dd.tiles.find((t) => t.id === tileId);
    if (!tile) return null;
    const ghost = document.createElement("div");
    ghost.className = "dd-ghost";
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    const imgW = (dd.width / tile.w) * 100;
    const imgH = (dd.height / tile.h) * 100;
    const imgL = -(tile.x / tile.w) * 100;
    const imgT = -(tile.y / tile.h) * 100;
    ghost.innerHTML = `<div class="dd-crop-box"><img src="${escapeHtml(dd.boardImage)}" draggable="false" alt="" style="width:${imgW}%;height:${imgH}%;left:${imgL}%;top:${imgT}%;" /></div>`;
    document.body.appendChild(ghost);
    return ghost;
  }

  document.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest("[data-dd-remove-slot]")) return;

    const tileEl = e.target.closest(".dd-tile:not(.dd-readonly)");
    const filledSlotEl = !tileEl ? e.target.closest(".dd-slot.dd-slot-filled:not(.dd-readonly)") : null;
    const emptySlotEl = !tileEl && !filledSlotEl ? e.target.closest(".dd-slot:not(.dd-readonly)") : null;

    // Click empty slot when a tile is selected
    if (emptySlotEl) {
      const boardKey = emptySlotEl.dataset.ddBoard;
      if (ddSelectedTile && ddSelectedTile.boardKey === boardKey) {
        e.preventDefault();
        placeDDTile(
          emptySlotEl.dataset.ddCtx,
          parseInt(emptySlotEl.dataset.ddQid, 10),
          ddSelectedTile.tileId,
          parseInt(emptySlotEl.dataset.ddSlot, 10),
          null
        );
      }
      return;
    }

    const srcEl = tileEl || filledSlotEl;
    if (!srcEl) return;

    const boardKey = srcEl.dataset.ddBoard;
    const ctx = srcEl.dataset.ddCtx;
    const qId = parseInt(srcEl.dataset.ddQid, 10);
    const q = QUESTION_BY_ID.get(qId);
    if (!q || !isInteractiveDD(q)) return;

    const tileId = tileEl ? parseInt(tileEl.dataset.ddTile, 10) : parseInt(filledSlotEl.dataset.ddPlaced, 10);
    const fromSlot = filledSlotEl ? parseInt(filledSlotEl.dataset.ddSlot, 10) : null;
    const rect = srcEl.getBoundingClientRect();

    e.preventDefault();
    activeDrag = {
      q,
      qId,
      ctx,
      boardKey,
      tileId,
      fromSlot,
      srcEl,
      rect,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      ghost: null,
      hoverSlotEl: null,
    };
  });

  document.addEventListener("pointermove", (e) => {
    if (!activeDrag) return;
    const dx = e.clientX - activeDrag.startX;
    const dy = e.clientY - activeDrag.startY;
    if (!activeDrag.moved && Math.hypot(dx, dy) >= 5) {
      activeDrag.moved = true;
      activeDrag.srcEl.classList.add("dd-tile-dragging");
      activeDrag.ghost = createDDGhost(activeDrag.q, activeDrag.tileId, activeDrag.rect);
    }
    if (!activeDrag.moved || !activeDrag.ghost) return;

    activeDrag.ghost.style.left = `${e.clientX - activeDrag.rect.width / 2}px`;
    activeDrag.ghost.style.top = `${e.clientY - activeDrag.rect.height / 2}px`;

    // Hit test slot underneath pointer
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const slotEl = hit ? hit.closest(".dd-slot:not(.dd-readonly)") : null;
    const validSlot = slotEl && slotEl.dataset.ddBoard === activeDrag.boardKey ? slotEl : null;

    if (activeDrag.hoverSlotEl !== validSlot) {
      if (activeDrag.hoverSlotEl) activeDrag.hoverSlotEl.classList.remove("dd-slot-over");
      activeDrag.hoverSlotEl = validSlot;
      if (validSlot) validSlot.classList.add("dd-slot-over");
    }
  });

  function finishActiveDrag(e) {
    if (!activeDrag) return;
    const d = activeDrag;
    activeDrag = null;

    d.srcEl.classList.remove("dd-tile-dragging");
    if (d.hoverSlotEl) d.hoverSlotEl.classList.remove("dd-slot-over");
    if (d.ghost) d.ghost.remove();

    if (d.moved) {
      const hit = e ? document.elementFromPoint(e.clientX, e.clientY) : null;
      const slotEl = hit ? hit.closest(".dd-slot:not(.dd-readonly)") : null;
      if (slotEl && slotEl.dataset.ddBoard === d.boardKey) {
        placeDDTile(d.ctx, d.qId, d.tileId, parseInt(slotEl.dataset.ddSlot, 10), d.fromSlot);
      } else if (d.fromSlot !== null) {
        // Dragged a placed tile out of its slot -> return it to the left pool
        removeDDSlot(d.ctx, d.qId, d.fromSlot);
      }
      return;
    }

    // Was a click (not a drag)
    if (d.fromSlot !== null) {
      // Clicked a filled slot: if another tile was selected, replace it!
      if (ddSelectedTile && ddSelectedTile.boardKey === d.boardKey && ddSelectedTile.tileId !== d.tileId) {
        placeDDTile(d.ctx, d.qId, ddSelectedTile.tileId, d.fromSlot, null);
      }
      return;
    }

    // Clicked a left source tile: toggle selection
    if (ddSelectedTile && ddSelectedTile.boardKey === d.boardKey && ddSelectedTile.tileId === d.tileId) {
      ddSelectedTile = null;
    } else {
      ddSelectedTile = { boardKey: d.boardKey, tileId: d.tileId };
    }
    rerenderDDContext(d.ctx);
  }

  document.addEventListener("pointerup", finishActiveDrag);
  document.addEventListener("pointercancel", () => finishActiveDrag(null));

  $("study-pager").addEventListener("click", (e) => {
    if (e.target.closest("#btn-study-prev")) {
      if (studySession.layout === "card") studySession.index--;
      else studySession.listPage--;
      renderStudy();
      window.scrollTo({ top: 0, behavior: "smooth" });
    } else if (e.target.closest("#btn-study-next")) {
      if (studySession.layout === "card") studySession.index++;
      else studySession.listPage++;
      renderStudy();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  });

  // ==================== KEYBOARD SHORTCUTS ====================
  document.addEventListener("keydown", (e) => {
    if (!$("lightbox").classList.contains("hidden")) {
      if (e.key === "Escape") closeLightbox();
      if (e.key === "+" || e.key === "=") setLightboxZoom(lightboxZoom + 0.25);
      if (e.key === "-") setLightboxZoom(lightboxZoom - 0.25);
      return;
    }

    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;

    // Exam shortcuts
    if (!$("view-exam").classList.contains("hidden") && examSession) {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        $("btn-exam-prev").click();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (examSession.currentIndex < examSession.items.length - 1) {
          $("btn-exam-next").click();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (!$("btn-exam-check").classList.contains("hidden")) {
          $("btn-exam-check").click();
        } else {
          $("btn-exam-next").click();
        }
      } else {
        const keyMap = {
          "1": 0, "2": 1, "3": 2, "4": 3, "5": 4, "6": 5,
          a: 0, b: 1, c: 2, d: 3, e: 4, f: 5,
        };
        const idx = keyMap[e.key.toLowerCase()];
        if (idx !== undefined) {
          const opts = $("exam-question-card").querySelectorAll("[data-opt-orig]");
          if (opts[idx] && !opts[idx].disabled) {
            opts[idx].click();
          }
        }
      }
      return;
    }

    // Study card shortcuts
    if (!$("view-study").classList.contains("hidden") && studySession.layout === "card") {
      if (e.key === "ArrowLeft" && studySession.index > 0) {
        studySession.index--;
        renderStudy();
      } else if (e.key === "ArrowRight" && studySession.index < studySession.filtered.length - 1) {
        studySession.index++;
        renderStudy();
      }
    }
  });

  // ==================== BOOT ====================
  initTheme();
  renderHome();
})();
