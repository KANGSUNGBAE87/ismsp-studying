import {
  DEFAULT_SESSION_COUNT,
  STUDY_MODES,
  createStudySession,
  createWrongNoteSession,
  evaluateAnswer,
  evaluateSingleAnswer,
  explainCheckItemAnswer,
  explainDefectCriterionAnswer,
  explainIncorrectOption,
  extractWrongNoteRef,
  getQuestionStats,
} from "../src/core/quizEngine.js";
import { DEFAULT_LOCALE, t } from "../src/i18n.js";
import { createAdsAdapter, createBrowserPlatform } from "../src/platform/adapters.js";

const platform = createBrowserPlatform();
const ads = createAdsAdapter();
const SESSION_SIZE_OPTIONS = [DEFAULT_SESSION_COUNT];
const NEW_SESSION_LIMIT = 2;

// Ad placement ids (replace with real Apps in Toss ad group ids at release).
// Apps in Toss test ad ids (development). Replace with real ad group ids issued
// from the console at release — inject via build env, never hard-code prod ids.
const AD_PLACEMENTS = {
  wrongNoteUnlock: "ait-ad-test-rewarded-id",
  wrongListUnlock: "ait-ad-test-rewarded-id",
  moreSession: "ait-ad-test-rewarded-id",
  banner: "ait-ad-test-banner-id",
};

const state = {
  bank: null,
  screen: "home",
  mode: STUDY_MODES.DEFECT_JUDGMENT_INCORRECT,
  session: null,
  currentIndex: 0,
  answers: {},
  checked: {},
  locale: DEFAULT_LOCALE,
  sessionSize: normalizeSessionSize(platform.storage.get("sessionSize", DEFAULT_SESSION_COUNT)),
  newSessionLeft: NEW_SESSION_LIMIT,
};

const MODES = [
  {
    mode: STUDY_MODES.DEFECT_JUDGMENT_INCORRECT,
    titleKey: "modeDefectJudgmentIncorrect",
    descKey: "modeDefectJudgmentIncorrectDesc",
  },
  {
    mode: STUDY_MODES.DEFECT_JUDGMENT_CORRECT,
    titleKey: "modeDefectJudgmentCorrect",
    descKey: "modeDefectJudgmentCorrectDesc",
  },
  {
    mode: STUDY_MODES.DEFECT_CRITERION,
    titleKey: "modeDefectCriterion",
    descKey: "modeDefectCriterionDesc",
  },
  { mode: STUDY_MODES.CHECK_ITEM, titleKey: "modeCheckItem", descKey: "modeCheckItemDesc" },
];

const app = document.querySelector("#app");

init();

async function init() {
  renderLoading();
  try {
    const [bankResponse, graphResponse, criteriaSimilarityResponse] = await Promise.all([
      fetch(new URL("./data/ismsp-defect-bank.json", import.meta.url)),
      fetch(new URL("./data/wrongnote-graph.json", import.meta.url)),
      fetch(new URL("./data/criteria-similarity.json", import.meta.url)),
    ]);
    if (!bankResponse.ok) throw new Error(`Question bank request failed: ${bankResponse.status}`);
    if (!graphResponse.ok) throw new Error(`Wrong-note graph request failed: ${graphResponse.status}`);
    if (!criteriaSimilarityResponse.ok) {
      throw new Error(`Criteria similarity graph request failed: ${criteriaSimilarityResponse.status}`);
    }
    state.bank = {
      ...(await bankResponse.json()),
      wrongnoteGraph: await graphResponse.json(),
      criteriaSimilarity: await criteriaSimilarityResponse.json(),
    };
    renderHome();
    mountBanner();
  } catch (error) {
    renderError(error);
  }
}

// --- Ads: banner (all screens), interstitial (home return), rewarded (wrong note / more) ---

async function mountBanner() {
  const slot = document.querySelector("#ad-banner");
  if (!slot) return;
  const hideSlot = () => {
    slot.hidden = true;
    slot.innerHTML = "";
    document.body.classList.add("no-ad-banner");
  };
  slot.hidden = false;
  document.body.classList.remove("no-ad-banner");
  const status = await ads.mountBanner(AD_PLACEMENTS.banner, slot, { onUnavailable: hideSlot });
  if (status === "stub") {
    // Web/preview fallback: placeholder slot (real banner mounts in Apps in Toss).
    slot.innerHTML = `<span class="ad-banner-label">${t(state.locale, "adBannerLabel")}</span>`;
  } else if (status !== "attached") {
    // Ad unavailable (restricted, unsupported, init failed): hide the empty slot.
    hideSlot();
  }
}

// --- Wrong note ("취약기준 문제모음집") storage + session ---

function loadWrongNoteRefs() {
  const list = platform.storage.get("wrongNotes", []);
  return Array.isArray(list) ? list : [];
}

function saveWrongNoteFromQuestion(question) {
  const ref = extractWrongNoteRef(question);
  if (!ref) return;
  const list = loadWrongNoteRefs();
  const key = `${ref.mode}:${ref.sourceId}`;
  if (list.some((item) => `${item.mode}:${item.sourceId}` === key)) return;
  list.push(ref);
  platform.storage.set("wrongNotes", list.slice(-1000));
}

async function startWrongNote() {
  const refs = loadWrongNoteRefs();
  if (refs.length === 0) {
    window.alert(t(state.locale, "wrongNoteEmpty"));
    return;
  }

  // Reward unlock persists by an active-bundle id: reopening an unfinished bundle
  // does NOT require watching the ad again (rewarded-ad relock bug guard).
  const active = platform.storage.get("wnActive", null);
  let seed;
  if (active && active.completed === false && Number.isFinite(active.seed)) {
    seed = active.seed;
  } else {
    const result = await ads.showRewarded(AD_PLACEMENTS.wrongNoteUnlock);
    // Ad errors (no inventory, restricted placement, unsupported) never block the
    // feature; only a user who closes the ad before the reward is asked to retry.
    if (!result?.rewarded && !result?.error) {
      window.alert(t(state.locale, "adNotWatched"));
      return;
    }
    seed = Date.now();
    platform.storage.set("wnActive", { seed, completed: false });
  }

  state.mode = STUDY_MODES.WRONG_NOTE;
  state.session = createWrongNoteSession(state.bank, refs, { count: DEFAULT_SESSION_COUNT, seed });
  state.currentIndex = 0;
  state.answers = {};
  state.checked = {};
  state.screen = "quiz";
  render();
}

function markWrongNoteBundleCompleted() {
  const active = platform.storage.get("wnActive", null);
  if (active) {
    active.completed = true;
    platform.storage.set("wnActive", active);
  }
}

// --- Wrong-note full list ("광고 보고 전체목록 보기") + bookmarks ---

const MODE_TITLE_KEYS = {
  [STUDY_MODES.DEFECT_JUDGMENT_INCORRECT]: "modeDefectJudgmentIncorrect",
  [STUDY_MODES.DEFECT_JUDGMENT_CORRECT]: "modeDefectJudgmentCorrect",
  [STUDY_MODES.DEFECT_CRITERION]: "modeDefectCriterion",
  [STUDY_MODES.CHECK_ITEM]: "modeCheckItem",
};

function loadBookmarks() {
  const list = platform.storage.get("wnBookmarks", []);
  return Array.isArray(list) ? list : [];
}

function isBookmarked(ref) {
  const key = `${ref.mode}:${ref.sourceId}`;
  return loadBookmarks().some((item) => `${item.mode}:${item.sourceId}` === key);
}

function toggleBookmark(key) {
  const idx = key.indexOf(":");
  if (idx < 0) return;
  const ref = { mode: key.slice(0, idx), sourceId: key.slice(idx + 1) };
  const list = loadBookmarks();
  const existing = list.findIndex((item) => `${item.mode}:${item.sourceId}` === key);
  if (existing >= 0) list.splice(existing, 1);
  else list.push(ref);
  platform.storage.set("wnBookmarks", list);
}

function resolveWrongNoteItem(bank, ref) {
  if (!ref?.sourceId) return null;
  if (ref.mode === STUDY_MODES.DEFECT_CRITERION) {
    const item = (bank.defectCasePool ?? []).find((entry) => entry.id === ref.sourceId);
    return item ? { ...ref, body: item.defectCase, code: item.criteriaCode, name: item.criteriaName } : null;
  }
  if (ref.mode === STUDY_MODES.CHECK_ITEM) {
    const item = (bank.checkItemPool ?? []).find((entry) => entry.id === ref.sourceId);
    return item ? { ...ref, body: item.question, code: item.criteriaCode, name: item.criteriaName } : null;
  }
  const item = (bank.truePool ?? []).find((entry) => entry.id === ref.sourceId);
  return item ? { ...ref, body: item.defectCase, code: item.criteriaCode, name: item.criteriaName } : null;
}

async function startWrongList() {
  const refs = loadWrongNoteRefs();
  if (refs.length === 0) {
    window.alert(t(state.locale, "wrongNoteEmpty"));
    return;
  }
  const active = platform.storage.get("wlActive", null);
  if (!(active && active.completed === false)) {
    const result = await ads.showRewarded(AD_PLACEMENTS.wrongListUnlock);
    // Ad errors (no inventory, restricted placement, unsupported) never block the
    // feature; only a user who closes the ad before the reward is asked to retry.
    if (!result?.rewarded && !result?.error) {
      window.alert(t(state.locale, "adNotWatched"));
      return;
    }
    platform.storage.set("wlActive", { completed: false });
  }
  state.screen = "wrong-list";
  renderWrongList();
}

function renderWrongList() {
  const items = loadWrongNoteRefs()
    .map((ref) => resolveWrongNoteItem(state.bank, ref))
    .filter(Boolean)
    .sort((a, b) => Number(isBookmarked(b)) - Number(isBookmarked(a)));

  app.innerHTML = `
    <main class="app-shell home-shell">
      <section class="home-panel">
        ${renderHeader()}
        <div class="wrong-list-head">
          <strong>${t(state.locale, "wrongListTitle")}</strong>
          <button class="secondary" data-action="home">${t(state.locale, "backToHome")}</button>
        </div>
        <div class="wrong-list">
          ${items.length ? items.map(renderWrongListItem).join("") : `<p class="home-hint">${t(state.locale, "wrongNoteEmpty")}</p>`}
        </div>
      </section>
    </main>
  `;
  wireWrongListEvents();
}

function renderWrongListItem(item) {
  const key = `${item.mode}:${item.sourceId}`;
  const marked = isBookmarked(item);
  const tag = t(state.locale, MODE_TITLE_KEYS[item.mode] ?? "wrongNoteTitle");
  return `
    <article class="wrong-list-item ${marked ? "bookmarked" : ""}">
      <button class="bookmark-toggle" data-bookmark="${escapeAttribute(key)}" aria-pressed="${marked}" title="${t(state.locale, "bookmark")}">${marked ? "★" : "☆"}</button>
      <div class="wrong-list-body">
        <span class="wrong-list-tag">${escapeHtml(tag)}</span>
        <p class="wrong-list-text">${escapeHtml(item.body)}</p>
        <p class="wrong-list-answer">${t(state.locale, "answerLabel")}: <strong>${escapeHtml(item.code)}</strong> ${escapeHtml(item.name)}</p>
      </div>
    </article>
  `;
}

function wireWrongListEvents() {
  document.querySelector('[data-action="home"]')?.addEventListener("click", async () => {
    // Leaving the list closes the unlock: re-entering requires watching the ad again.
    platform.storage.set("wlActive", null);
    await goHome();
  });
  document.querySelectorAll("[data-bookmark]").forEach((button) => {
    button.addEventListener("click", () => {
      toggleBookmark(button.dataset.bookmark);
      renderWrongList();
    });
  });
}

function startSession(mode, count) {
  state.mode = mode;
  state.sessionSize = normalizeSessionSize(count ?? state.sessionSize);
  platform.storage.set("sessionSize", state.sessionSize);
  state.session = createStudySession(state.bank, {
    mode,
    count: state.sessionSize,
    seed: Date.now(),
  });
  state.currentIndex = 0;
  state.answers = {};
  state.checked = {};
  state.screen = "quiz";
  render();
}

function goHome() {
  state.screen = "home";
  renderHome();
}

function recordCheckOutcome(question) {
  if (state.mode === STUDY_MODES.WRONG_NOTE) {
    if (state.session.questions.every((item) => state.checked[item.id])) {
      markWrongNoteBundleCompleted();
    }
    return;
  }
  const selectedIds = state.answers[question.id] ?? [];
  if (!evaluateQuestion(question, selectedIds).isCorrect) {
    saveWrongNoteFromQuestion(question);
  }
}

function renderLoading() {
  app.innerHTML = `
    <main class="app-shell">
      <section class="loading-panel">${t(state.locale, "loading")}</section>
    </main>
  `;
}

function renderError(error) {
  app.innerHTML = `
    <main class="app-shell">
      <section class="loading-panel error-state">
        <strong>${t(state.locale, "loadFailed")}</strong>
        <span>${escapeHtml(error.message)}</span>
      </section>
    </main>
  `;
}

function renderHome() {
  app.innerHTML = `
    <main class="app-shell home-shell">
      <section class="home-panel">
        ${renderHeader()}
        <p class="home-hint">${t(state.locale, "chooseMode")}</p>
        <div class="mode-grid">
          ${MODES.map(
            (item) => `
              <button class="mode-card" data-mode="${escapeAttribute(item.mode)}">
                <strong>${t(state.locale, item.titleKey)}</strong>
                <span>${t(state.locale, item.descKey)}</span>
              </button>
            `,
          ).join("")}
        </div>
        ${renderWrongNoteEntry()}
        ${renderWrongListEntry()}
        ${renderHomeControls()}
        ${renderBankMeta()}
      </section>
    </main>
  `;
  wireHomeEvents();
}

function renderWrongNoteEntry() {
  const count = loadWrongNoteRefs().length;
  return `
    <button class="wrongnote-card" data-action="wrong-note">
      <span class="wrongnote-head">
        <strong>${t(state.locale, "wrongNoteTitle")}</strong>
        <span class="wrongnote-count">${t(state.locale, "wrongNoteCount")} ${count}</span>
      </span>
      <span class="wrongnote-desc">${t(state.locale, "wrongNoteDesc")}</span>
      <span class="rewarded-pill">▶ ${t(state.locale, "watchAdToStart")}</span>
    </button>
  `;
}

function renderWrongListEntry() {
  const count = loadWrongNoteRefs().length;
  const bookmarks = loadBookmarks().length;
  return `
    <button class="wronglist-card" data-action="wrong-list">
      <span class="wronglist-text">▶ ${t(state.locale, "watchAdForList")} (${count})</span>
      ${bookmarks ? `<span class="wronglist-bookmarks">★ ${bookmarks}</span>` : ""}
    </button>
  `;
}

function renderHomeControls() {
  return `
    <section class="control-block home-controls">
      <label>
        <span>${t(state.locale, "sessionSize")}</span>
        <select data-control="session-size">
          ${SESSION_SIZE_OPTIONS.map((count) => optionHtml(count, `${count}`, count === state.sessionSize)).join("")}
        </select>
      </label>
    </section>
  `;
}

function render() {
  const question = currentQuestion();
  const stats = getQuestionStats(state.session.questions, state.answers);
  const checked = Boolean(state.checked[question.id]);
  const selectedIds = state.answers[question.id] ?? [];
  const result = checked ? evaluateQuestion(question, selectedIds) : null;
  const selectLabel =
    question.presentation === "judgment"
      ? t(state.locale, "selectOneJudgment")
      : question.type === "single"
        ? t(state.locale, "selectOne")
        : t(state.locale, "selectTwo");

  app.innerHTML = `
    <main class="app-shell quiz-shell">
      <section class="quiz-intro-panel">
        ${renderHeader()}
      </section>

      <aside class="side-panel">
        ${renderControls()}
        ${renderStats(stats)}
        ${renderQuestionNav()}
      </aside>

      <section class="quiz-panel">
        <div class="question-topline">
          <span>${t(state.locale, "question")} ${question.number} / ${state.session.questionCount}</span>
          <span>${selectLabel}</span>
        </div>
        ${renderMobileQuestionNav()}
        <h1>${escapeHtml(questionPrompt(question))}</h1>
        ${renderQuestionBody(question)}
        ${renderQuizInteractive(question, selectedIds, checked, result)}
      </section>
    </main>
  `;

  wireQuizEvents();
}

function renderHeader() {
  return `
    <header class="brand-block">
      <div class="brand-mark" aria-hidden="true">
        <span>1</span><span>2</span><span>3</span>
      </div>
      <div>
        <p class="eyebrow">ISMS-P</p>
        <h2>${t(state.locale, "appTitle")}</h2>
        <p>${t(state.locale, "appSubtitle")}</p>
      </div>
    </header>
  `;
}

function renderControls() {
  const newSessionText =
    state.mode === STUDY_MODES.WRONG_NOTE
      ? t(state.locale, "moreViaAd")
      : state.newSessionLeft > 0
        ? `${t(state.locale, "newSession")} (${state.newSessionLeft}/${NEW_SESSION_LIMIT})`
        : `▶ ${t(state.locale, "moreViaAd")}`;
  return `
    <section class="control-block">
      <button class="primary full-width" data-action="new-session">${newSessionText}</button>
      <button class="secondary full-width" data-action="home">${t(state.locale, "backToHome")}</button>
    </section>
  `;
}

function renderStats(stats) {
  return `
    <section class="stats-grid" aria-label="${t(state.locale, "progress")}">
      <div><strong>${stats.answered}</strong><span>${t(state.locale, "answered")}</span></div>
      <div><strong>${stats.correct}</strong><span>${t(state.locale, "correct")}</span></div>
      <div><strong>${stats.scorePercent}%</strong><span>${t(state.locale, "accuracy")}</span></div>
    </section>
  `;
}

function renderQuestionNav() {
  return `
    <section class="question-nav-section">
      <h3>${t(state.locale, "questionNav")}</h3>
      <div class="question-nav">
        ${renderQuestionNavButtons()}
      </div>
    </section>
  `;
}

function renderMobileQuestionNav() {
  return `
    <nav class="mobile-question-nav" aria-label="${escapeAttribute(t(state.locale, "questionNav"))}">
      <div class="question-nav">
        ${renderQuestionNavButtons()}
      </div>
    </nav>
  `;
}

function renderQuestionNavButtons() {
  return state.session.questions
    .map((question, index) => {
      const answer = state.answers[question.id] ?? [];
      const checked = Boolean(state.checked[question.id]);
      const result = checked ? evaluateQuestion(question, answer) : null;
      const statusClass = result?.isCorrect
        ? "correct"
        : checked
          ? "wrong"
          : answer.length
            ? "selected"
            : "";
      return `<button class="${index === state.currentIndex ? "active" : ""} ${statusClass}" data-jump="${index}">${question.number}</button>`;
    })
    .join("");
}

function renderQuestionBody(question) {
  if (question.type !== "single") return "";
  const label =
    question.mode === STUDY_MODES.CHECK_ITEM
      ? t(state.locale, "checkItemLabel")
      : t(state.locale, "defectCaseLabel");
  const badge = question.badge
    ? `<span class="va-badge">${t(state.locale, "virtualAsset")}</span>`
    : "";
  return `
    <div class="question-body">
      <div class="question-body-top"><span>${label}</span>${badge}</div>
      <p>${escapeHtml(question.body)}</p>
    </div>
  `;
}

function renderQuizInteractive(question, selectedIds, checked, result) {
  const isCriterion = question.type === "single" && question.presentation !== "judgment";

  // After checking a criterion question: keep only the correct + my-pick options
  // (with their explanations inline, right under the option) above the action
  // buttons, and move the remaining options below the buttons.
  if (checked && isCriterion) {
    const explain = question.mode === STUDY_MODES.CHECK_ITEM ? explainCheckItemAnswer : explainDefectCriterionAnswer;
    const explanation = explain(question, selectedIds[0] ?? null, state.bank);
    const correctCode = question.options.find((option) => option.isCorrect)?.code;
    const selectedCode = selectedIds[0] ?? null;
    const isPrimary = (option) => option.code === correctCode || option.code === selectedCode;
    const primary = question.options.filter(isPrimary);
    const rest = question.options.filter((option) => !isPrimary(option));

    return `
      <div class="options">
        ${primary
          .map((option) => renderCriterionOption(option, selectedIds, checked, inlineExplanationFor(option, explanation)))
          .join("")}
      </div>
      ${renderStatus(question, result)}
      <div class="quiz-footer-slot">${renderQuizFooter()}</div>
      ${
        rest.length
          ? `<div class="options rest-options">
              <p class="rest-options-label">${t(state.locale, "otherOptions")}</p>
              ${rest.map((option) => renderCriterionOption(option, selectedIds, checked, null)).join("")}
            </div>`
          : ""
      }
    `;
  }

  return `
    <div class="options">
      ${question.options.map((option) => renderOption(question, option, selectedIds, checked)).join("")}
    </div>
    ${renderStatus(question, result)}
    ${renderReview(question, checked, selectedIds)}
    <div class="quiz-footer-slot">${renderQuizFooter()}</div>
  `;
}

function inlineExplanationFor(option, explanation) {
  if (option.isCorrect) {
    return {
      kind: "correct",
      title: t(state.locale, "answerExplanation"),
      summary: explanation.isCorrect ? explanation.summary : "",
      lines: explanation.correctExplanation?.details ?? [],
    };
  }
  const distractor = (explanation.distractorExplanations ?? []).find(
    (item) => item.code === option.code && item.isSelected,
  );
  return {
    kind: "wrong",
    title: t(state.locale, "wrongAnswerExplanations"),
    summary: explanation.summary,
    lines: distractor?.details ?? [],
  };
}

function renderInlineCriterionExplanation(info) {
  return `
    <section class="option-explanation ${info.kind === "correct" ? "is-correct-explanation" : "is-wrong-explanation"}">
      <strong>${escapeHtml(info.title)}</strong>
      ${info.summary ? `<p class="${info.kind === "correct" ? "explain-correct" : "explain-wrong"}">${escapeHtml(info.summary)}</p>` : ""}
      ${info.lines.length ? `<ul>${info.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : ""}
    </section>
  `;
}

function renderOption(question, option, selectedIds, checked) {
  if (question.presentation === "judgment") return renderJudgmentOption(question, option, selectedIds, checked);
  if (question.type === "single") return renderCriterionOption(option, selectedIds, checked, null);
  return renderJudgmentOption(question, option, selectedIds, checked);
}

function renderJudgmentOption(question, option, selectedIds, checked) {
  const selected = selectedIds.includes(option.id);
  const answerOption = isAnswerOption(question, option);
  const explanation = checked && !option.isCorrect ? explainIncorrectOption(option, state.bank) : null;
  const resultBadges = renderOptionResultBadges({
    checked,
    selected,
    answerOption,
  });
  const buttonClasses = [
    "option-button",
    selected ? "selected" : "",
    checked && answerOption ? "is-correct" : "",
    checked && selected && !answerOption ? "is-wrong" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const cardClasses = ["option-card", explanation ? "has-explanation" : ""].filter(Boolean).join(" ");

  return `
    <article class="${cardClasses}">
      <button class="${buttonClasses}" data-option="${escapeAttribute(option.id)}">
        <span class="option-label">${option.label}</span>
        <span class="option-content">
          <span class="option-text">${escapeHtml(option.statement)}</span>
          ${resultBadges}
        </span>
      </button>
      ${explanation ? renderOptionExplanation(explanation) : ""}
    </article>
  `;
}

function renderCriterionOption(option, selectedIds, checked, explanationInfo) {
  const selected = selectedIds.includes(option.id);
  const resultBadges = renderOptionResultBadges({
    checked,
    selected,
    answerOption: option.isCorrect,
  });
  const buttonClasses = [
    "option-button",
    "criterion-option",
    selected ? "selected" : "",
    checked && option.isCorrect ? "is-correct" : "",
    checked && selected && !option.isCorrect ? "is-wrong" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const cardClasses = ["option-card", explanationInfo ? "has-explanation" : ""].filter(Boolean).join(" ");

  return `
    <article class="${cardClasses}">
      <button class="${buttonClasses}" data-option="${escapeAttribute(option.id)}">
        <span class="option-label">${option.label}</span>
        <span class="option-content">
          <span class="option-text"><strong>${escapeHtml(option.code)}</strong> ${escapeHtml(option.name)}</span>
          ${resultBadges}
        </span>
      </button>
      ${explanationInfo ? renderInlineCriterionExplanation(explanationInfo) : ""}
    </article>
  `;
}

function renderOptionResultBadges({ checked, selected, answerOption }) {
  if (!checked) return "";
  const badges = [];
  if (selected) badges.push(`<span class="choice-badge selected">${t(state.locale, "myChoice")}</span>`);
  if (answerOption) badges.push(`<span class="choice-badge answer">${t(state.locale, "answerChoice")}</span>`);
  if (badges.length === 0) return "";
  return `<span class="option-result-badges">${badges.join("")}</span>`;
}

function renderOptionExplanation(explanation) {
  return `
    <section class="option-explanation" aria-label="${escapeAttribute(t(state.locale, "inlineExplanationTitle"))}">
      <div class="explanation-topline">
        <strong>${t(state.locale, "inlineExplanationTitle")}</strong>
        <span>${escapeHtml(matchTypeLabel(explanation.matchType))}</span>
      </div>
      <p>${escapeHtml(explanation.summary)}</p>
      <details class="option-explanation-details">
        <summary>${t(state.locale, "detailEvidence")}</summary>
        <ul>
          ${explanation.details.map((detail) => `<li>${escapeHtml(detail)}</li>`).join("")}
        </ul>
      </details>
    </section>
  `;
}

function renderStatus(question, result) {
  if (!result) {
    return `<p class="status-line neutral">${t(state.locale, "reviewMode")}</p>`;
  }

  if (result.status === "incomplete" || result.status === "invalid-count") {
    const key = question.type === "single" ? "chooseExactlyOne" : "chooseExactlyTwo";
    return `<p class="status-line warning">${t(state.locale, key)}</p>`;
  }

  return `<p class="status-line ${result.isCorrect ? "success" : "danger"}">${
    result.isCorrect ? t(state.locale, "correct") : t(state.locale, "wrong")
  }</p>`;
}

function renderReview(question, checked, selectedIds) {
  if (!checked || question.presentation === "judgment") return "";

  if (question.type === "single") {
    const explain =
      question.mode === STUDY_MODES.CHECK_ITEM ? explainCheckItemAnswer : explainDefectCriterionAnswer;
    const explanation = explain(question, selectedIds[0] ?? null, state.bank);
    return renderCriterionChoiceReview(explanation);
  }

  return `
    <section class="review-card">
      <h3>${t(state.locale, "answerExplanation")}</h3>
      ${renderJudgmentAnswerSummary(question, selectedIds)}
    </section>
  `;
}

function renderCriterionChoiceReview(explanation) {
  return `
    <section class="review-card answer-review-card">
      <h3>${t(state.locale, "answerExplanation")}</h3>
      <p class="${explanation.isCorrect ? "explain-correct" : "explain-wrong"}">${escapeHtml(explanation.summary)}</p>
      <ul>
        ${explanation.correctExplanation.details.map((detail) => `<li>${escapeHtml(detail)}</li>`).join("")}
      </ul>
    </section>
    ${renderWrongCriterionExplanations(explanation.distractorExplanations)}
  `;
}

function renderWrongCriterionExplanations(wrongAnswerExplanations) {
  if (!wrongAnswerExplanations?.length) return "";

  return `
    <section class="review-card wrong-answer-review-card">
      <h3>${t(state.locale, "wrongAnswerExplanations")}</h3>
      <div class="wrong-answer-list">
        ${wrongAnswerExplanations
          .map(
            (item) => `
              <article class="criterion-explanation-item">
                <div class="criterion-explanation-title">
                  <strong>${escapeHtml(item.code)} ${escapeHtml(item.name)}</strong>
                  ${item.isSelected ? `<span>${t(state.locale, "selectedWrongOption")}</span>` : ""}
                </div>
                <ul>
                  ${item.details.map((detail) => `<li>${escapeHtml(detail)}</li>`).join("")}
                </ul>
              </article>
            `,
          )
          .join("")}
      </div>
    </section>
  `;
}

function renderBankMeta() {
  const counts = state.bank.counts ?? {};
  return `
    <section class="meta-card">
      <h3>${t(state.locale, "dataLoaded")}</h3>
      <div><span>${t(state.locale, "criteriaCount")}</span><strong>${counts.criteria ?? 0}</strong></div>
      <div><span>${t(state.locale, "defectCasePool")}</span><strong>${counts.defectCasePool ?? counts.truePool ?? 0}</strong></div>
      <div><span>${t(state.locale, "checkItemPool")}</span><strong>${counts.checkItemPool ?? 0}</strong></div>
    </section>
  `;
}

function renderQuizFooter() {
  return `
    <div class="action-row">
      <button class="secondary" data-action="previous">${t(state.locale, "previousQuestion")}</button>
      <button class="primary" data-action="check">${t(state.locale, "checkAnswer")}</button>
      <button class="secondary" data-action="next">${t(state.locale, "nextQuestion")}</button>
    </div>
  `;
}

function wireHomeEvents() {
  document.querySelectorAll("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      platform.haptics.impact();
      state.newSessionLeft = NEW_SESSION_LIMIT;
      startSession(button.dataset.mode, state.sessionSize);
    });
  });
  document.querySelector('[data-action="wrong-note"]')?.addEventListener("click", () => {
    platform.haptics.impact();
    startWrongNote();
  });
  document.querySelector('[data-action="wrong-list"]')?.addEventListener("click", () => {
    platform.haptics.impact();
    startWrongList();
  });
  wireSharedControls();
}

function wireQuizEvents() {
  document.querySelector('[data-action="new-session"]')?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (state.mode === STUDY_MODES.WRONG_NOTE) {
      markWrongNoteBundleCompleted();
      await startWrongNote();
      return;
    }
    if (state.newSessionLeft > 0) {
      state.newSessionLeft -= 1;
      startSession(state.mode, state.sessionSize);
      return;
    }
    button.disabled = true;
    const result = await ads.showRewarded(AD_PLACEMENTS.moreSession);
    // Ad errors (no inventory, restricted placement, unsupported) never block the
    // feature; only a user who closes the ad before the reward is asked to retry.
    if (!result?.rewarded && !result?.error) {
      window.alert(t(state.locale, "adNotWatched"));
      if (button) button.disabled = false;
      return;
    }
    state.newSessionLeft = NEW_SESSION_LIMIT;
    startSession(state.mode, state.sessionSize);
  });
  document.querySelector('[data-action="home"]')?.addEventListener("click", async () => {
    await goHome();
  });
  document.querySelector('[data-action="check"]')?.addEventListener("click", () => {
    const question = currentQuestion();
    state.checked[question.id] = true;
    platform.haptics.impact();
    recordCheckOutcome(question);
    render();
    setTimeout(() => {
      const statusEl = document.querySelector(".status-line");
      if (statusEl) {
        statusEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }, 50);
  });
  document.querySelector('[data-action="next"]')?.addEventListener("click", () => {
    state.currentIndex = Math.min(state.currentIndex + 1, state.session.questions.length - 1);
    render();
  });
  document.querySelector('[data-action="previous"]')?.addEventListener("click", () => {
    state.currentIndex = Math.max(state.currentIndex - 1, 0);
    render();
  });
  document.querySelectorAll("[data-jump]").forEach((button) => {
    button.addEventListener("click", () => {
      state.currentIndex = Number(button.dataset.jump);
      render();
    });
  });
  document.querySelectorAll("[data-option]").forEach((button) => {
    button.addEventListener("click", () => {
      toggleOption(button.dataset.option);
    });
  });
  wireSharedControls();
}

function wireSharedControls() {
  document.querySelector('[data-control="session-size"]')?.addEventListener("change", (event) => {
    state.sessionSize = normalizeSessionSize(event.target.value);
    platform.storage.set("sessionSize", state.sessionSize);
    if (state.screen === "quiz") startSession(state.mode, state.sessionSize);
  });
}

function toggleOption(optionId) {
  const question = currentQuestion();
  if (question.type === "single") {
    const current = state.answers[question.id]?.[0];
    state.answers[question.id] = current === optionId ? [] : [optionId];
  } else {
    const selected = new Set(state.answers[question.id] ?? []);
    if (selected.has(optionId)) {
      selected.delete(optionId);
    } else {
      selected.add(optionId);
    }
    state.answers[question.id] = [...selected];
  }
  state.checked[question.id] = false;
  render();
}

function evaluateQuestion(question, selectedIds) {
  if (question.type === "single") {
    return evaluateSingleAnswer(question, selectedIds[0] ?? null);
  }
  return evaluateAnswer(question, selectedIds);
}

function renderJudgmentAnswerSummary(question, selectedIds) {
  const result = evaluateAnswer(question, selectedIds);
  const selectedOptions = optionsByIds(question, selectedIds);
  const answerOptions = question.options.filter((option) => isAnswerOption(question, option));
  const selectedLabel = optionListLabel(selectedOptions);
  const answerLabel = optionListLabel(answerOptions);

  if (result.isCorrect) {
    return `<p class="explain-correct">${t(state.locale, "selectedOptions")}: ${escapeHtml(selectedLabel)}. ${t(
      state.locale,
      "correct",
    )}.</p>`;
  }

  return `
    <p class="explain-wrong">${t(state.locale, "selectedOptions")}: ${escapeHtml(selectedLabel)}</p>
    <p>${t(state.locale, "correctOptions")}: ${escapeHtml(answerLabel)}</p>
  `;
}

function renderSingleJudgmentAnswerSummary(question, selectedIds) {
  const result = evaluateSingleAnswer(question, selectedIds[0] ?? null);
  const selectedOptions = optionsByIds(question, selectedIds);
  const answerOptions = question.options.filter((option) => isAnswerOption(question, option));
  const selectedLabel = optionListLabel(selectedOptions);
  const answerLabel = optionListLabel(answerOptions);

  if (result.isCorrect) {
    return `<p class="explain-correct">${t(state.locale, "selectedOptions")}: ${escapeHtml(selectedLabel)}. ${t(
      state.locale,
      "correct",
    )}.</p>`;
  }

  return `
    <p class="explain-wrong">${t(state.locale, "selectedOptions")}: ${escapeHtml(selectedLabel)}</p>
    <p>${t(state.locale, "correctOptions")}: ${escapeHtml(answerLabel)}</p>
  `;
}

function optionsByIds(question, ids) {
  const optionsById = new Map(question.options.map((option) => [option.id, option]));
  return ids.map((id) => optionsById.get(id)).filter(Boolean);
}

function optionListLabel(options) {
  return options.length ? options.map((option) => option.label).join(", ") : "없음";
}

function isAnswerOption(question, option) {
  return question.answerTarget === "incorrect" ? !option.isCorrect : Boolean(option.isCorrect);
}

function questionPrompt(question) {
  if (question.presentation === "judgment") return question.prompt;
  if (question.type === "single") {
    return question.mode === STUDY_MODES.CHECK_ITEM
      ? t(state.locale, "checkItemPrompt")
      : t(state.locale, "defectCriterionPrompt");
  }
  return question.prompt;
}

function currentQuestion() {
  return state.session.questions[state.currentIndex];
}

function optionHtml(value, label, selected) {
  return `<option value="${escapeAttribute(value)}" ${selected ? "selected" : ""}>${escapeHtml(label)}</option>`;
}

function matchTypeLabel(matchType) {
  if (matchType === "exact") return t(state.locale, "exactOriginal");
  if (matchType === "similar") return t(state.locale, "similarOriginal");
  if (matchType === "criteria-scope") return t(state.locale, "criteriaScope");
  return t(state.locale, "missingOriginal");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttribute(value) {
  return escapeHtml(value);
}

function normalizeSessionSize(value) {
  const parsed = Number.parseInt(value, 10);
  return SESSION_SIZE_OPTIONS.includes(parsed) ? parsed : DEFAULT_SESSION_COUNT;
}
