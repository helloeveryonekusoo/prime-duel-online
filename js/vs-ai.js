// 対AIローカル対戦のコントローラ。
// オンライン対戦(main-v10.js)には一切手を触れず、ルール(game.js)と
// 見た目(game.css)だけを流用している。人間 = プレイヤー0、AI = プレイヤー1。
// AIの手番になると、その盤面をブラウザ内のAI(js/ai-engine.js を Web Worker で実行)に渡し、
// 返ってきた指し手を game.js の関数で適用する。サーバー不要なので公開サイトでも動く。MQTT は使わない。
import {
  PHASES,
  createGame,
  beginAttack,
  resolveDefense,
  endTurn,
  passTurn,
  applyPassDraw,
  startTurn,
  HAND_LIMIT,
  handOverflowCount,
  discardHandOverflow,
  validateAttack,
  clearSave,
} from "./game.js";
import { chooseMove } from "./ai-engine.js";

const HUMAN = 0;
const AI = 1;
const RESULT_DELAY = 1300;

const app = document.querySelector("#app");
const modalRoot = document.querySelector("#modal-root");

let game = null;
let selected = [];
let order = [];
let discardSelection = [];
const openGraveyards = new Set();
let aiThinking = false;
let busy = false; // AIの一連の駆動中は人間の入力を止める

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function cardHtml(card, { isSelected = false, hidden = false, life = false } = {}) {
  const effect =
    card.type === "A" ? "使用時：1枚ドロー"
    : card.type === "B" ? "攻撃値 +1"
    : card.type === "C" ? "外部防御 -2"
    : "効果なし";
  return `<button type="button" class="card ${isSelected ? "selected" : ""} ${hidden ? "hidden" : ""} ${life ? "life-card" : ""}" data-card="${card.id}" ${hidden ? "disabled" : ""}>
    <span class="num">${card.number}</span><span class="type">${card.type}</span><span class="effect">${effect}</span>
  </button>`;
}

function graveCardHtml(card, { showType = true } = {}) {
  const typeClass = showType ? `type-${String(card.type).toLowerCase()}` : "type-hidden";
  const titleText = showType ? `${card.number}${card.type}` : String(card.number);
  return `<span class="grave-card ${typeClass}" title="${titleText}"><b>${card.number}</b>${showType ? `<small>${card.type}</small>` : ""}</span>`;
}

// ------------------------------------------------------------------ //
// pending 判定(ai/env.py の _advance と同じロジックのJS版)
// ------------------------------------------------------------------ //
const operatorIndex = () => (game.phase === PHASES.DEFENSE ? 1 - game.active : game.active);

function pendingActor() {
  const g = game;
  if (g.phase === PHASES.GAME_OVER) return null;
  const overflow = g.players.findIndex((p) => handOverflowCount(p) > 0);
  if (overflow >= 0) return { decision: "DISCARD", player: overflow };
  if (g.phase === PHASES.RESULT) return { decision: "RESULT", player: null };
  if (g.phase === PHASES.ATTACK) {
    const p = g.players[g.active];
    return { decision: p.hasPassDrawBonus ? "PASSDRAW" : "ATTACK", player: g.active };
  }
  if (g.phase === PHASES.DEFENSE) return { decision: "DEFENSE", player: 1 - g.active };
  return null;
}

// ------------------------------------------------------------------ //
// 進行のオーケストレーション
// ------------------------------------------------------------------ //
function advance() {
  render();
  const g = game;
  if (g.phase === PHASES.GAME_OVER) {
    gameOver();
    return;
  }
  const actor = pendingActor();
  if (!actor) return;

  if (actor.decision === "RESULT") {
    busy = true;
    render();
    setTimeout(() => {
      endTurn(game);
      busy = false;
      advance();
    }, RESULT_DELAY);
    return;
  }
  if (actor.player === AI) {
    driveAi(actor.decision);
    return;
  }
  // 人間の番: DISCARD / PASSDRAW は専用モーダル、それ以外は盤面のボタン待ち
  busy = false;
  if (actor.decision === "DISCARD") discardOverflowModal(HUMAN);
  else if (actor.decision === "PASSDRAW") passDrawModal();
  // ATTACK / DEFENSE はクリック待ち(render 済み)
}

// AIの思考設定: 先読みする「ありうる世界」の数と、1手あたりの思考時間の上限(秒)
const AI_OPTIONS = { nWorlds: 128, topK: 6, timeLimit: 5 };
const MIN_THINK_MS = 600; // 速すぎて何が起きたか分からないのを防ぐ最低待ち時間

let aiWorker = null;
let aiRequestId = 0;
function askAi(state) {
  // Web Worker が使えない環境では、画面のスレッドでそのまま考える
  if (aiWorker === false) return Promise.resolve(chooseMove(state, AI_OPTIONS));
  if (!aiWorker) {
    try {
      aiWorker = new Worker(new URL("./ai-worker.js", import.meta.url), { type: "module" });
    } catch (err) {
      aiWorker = false;
      return Promise.resolve(chooseMove(state, AI_OPTIONS));
    }
  }
  const id = ++aiRequestId;
  return new Promise((resolve) => {
    const onMessage = (event) => {
      if (event.data.id !== id) return;
      aiWorker.removeEventListener("message", onMessage);
      aiWorker.removeEventListener("error", onError);
      resolve(event.data.instr);
    };
    const onError = () => {
      aiWorker.removeEventListener("message", onMessage);
      aiWorker.removeEventListener("error", onError);
      aiWorker.terminate();
      aiWorker = false;
      resolve(chooseMove(state, AI_OPTIONS));
    };
    aiWorker.addEventListener("message", onMessage);
    aiWorker.addEventListener("error", onError);
    aiWorker.postMessage({ id, state, options: AI_OPTIONS });
  });
}

async function driveAi(decision) {
  busy = true;
  aiThinking = true;
  render();
  const started = Date.now();
  const gameAtStart = game;
  let instr;
  try {
    instr = await askAi(toServerState(game));
  } catch (err) {
    instr = { error: String((err && err.message) || err) };
  }
  const wait = MIN_THINK_MS - (Date.now() - started);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (game !== gameAtStart) return; // 考えている間に「最初から」が押された
  aiThinking = false;
  if (instr && instr.error) {
    busy = false;
    flash("AIでエラーが発生しました: " + esc(instr.error));
    return;
  }
  applyInstruction(instr);
  advance();
}

function applyInstruction(instr) {
  const g = game;
  if (instr.decision === "ATTACK") {
    if (instr.kind === "pass") passTurn(g);
    else beginAttack(g, findCards(g.players[g.active].hand, instr.cards));
  } else if (instr.decision === "DEFENSE") {
    if (instr.kind === "external") resolveDefense(g, "external");
    else resolveDefense(g, "hand", findCards(g.players[1 - g.active].hand, instr.cards));
  } else if (instr.decision === "DISCARD") {
    const card = findCards(g.players[AI].hand, [instr.card])[0];
    if (card) discardOne(g, AI, card);
  } else if (instr.decision === "PASSDRAW") {
    const deck = g.players[g.active].deck;
    const idx = Math.min(Math.max(0, instr.choiceIndex | 0), Math.max(0, deck.length - 1));
    if (deck[idx]) applyPassDraw(g, deck[idx].id);
    else g.players[g.active].hasPassDrawBonus = false;
  }
}

// (number, type) から手札の実カードを重複なく拾う
function findCards(hand, kinds) {
  const picked = new Set();
  const out = [];
  for (const k of kinds || []) {
    const c = hand.find((x) => x.number === k.number && x.type === k.type && !picked.has(x.id));
    if (c) {
      picked.add(c.id);
      out.push(c);
    }
  }
  return out;
}

// game.js の discardHandOverflow は超過分を一括処理する仕様なので、
// AIの1枚ずつの指示に合わせた単票版をここで用意する。
function discardOne(g, playerIndex, card) {
  const p = g.players[playerIndex];
  p.hand = p.hand.filter((c) => c.id !== card.id);
  card.zone = "grave";
  p.graveyard.push(card);
}

// AIへ渡す盤面(js/ai-engine.js の Env.fromGame / ai/env.Env.from_state が読む形)。
function toServerState(g) {
  const cardOf = (c) => ({ id: c.id, number: c.number, type: c.type, zone: c.zone });
  const players = g.players.map((p) => ({
    name: p.name,
    deck: p.deck.map(cardOf),
    hand: p.hand.map(cardOf),
    graveyard: p.graveyard.map(cardOf),
    lifeZone: p.lifeZone.map(cardOf),
    hasPassDrawBonus: p.hasPassDrawBonus,
  }));
  let attack = null;
  if (g.attack) {
    attack = {
      cards: g.attack.cards.map((c) => ({ id: c.id, number: c.number, type: c.type })),
      base: g.attack.base,
      value: g.attack.value,
      aCount: g.attack.aCount,
      bCount: g.attack.bCount,
      cCount: g.attack.cCount,
    };
  }
  return {
    turn: g.turn,
    phase: g.phase,
    active: g.active,
    players,
    external: [...g.external],
    externalGrave: [...g.externalGrave],
    attack,
    winner: g.winner,
  };
}

// ------------------------------------------------------------------ //
// 描画(オンライン版と同じクラス構成で見た目を合わせる)
// ------------------------------------------------------------------ //
function playerPanel(player, index) {
  const active = index === operatorIndex();
  const visible = index === HUMAN;
  const hand = visible
    ? `<h3>あなたの手札</h3><div class="cards">${
        player.hand.map((card) => cardHtml(card, { isSelected: selected.includes(card.id) })).join("") ||
        '<p class="sub">手札がありません</p>'
      }</div>`
    : `<h3>相手の手札</h3><div class="cards">${player.hand.map(() => cardHtml({ id: "x", number: 0, type: "?" }, { hidden: true })).join("")}</div>`;

  const showGraveTypes = index === HUMAN;
  const graveyard = player.graveyard.length
    ? player.graveyard.map((card) => graveCardHtml(card, { showType: showGraveTypes })).join("")
    : '<span class="muted-small">墓地にカードはありません</span>';

  return `<section class="player ${active ? "active" : ""}">
    <h2>${esc(player.name)} ${active ? '<span class="badge">操作中</span>' : ""}</h2>
    <div class="stats">
      <div class="stat"><strong>${player.deck.length}</strong><span>山札</span></div>
      <div class="stat"><strong>${player.hand.length}</strong><span>手札</span></div>
      <div class="stat"><strong>${player.graveyard.length}</strong><span>墓地</span></div>
      <div class="stat"><strong>${player.lifeZone.length}</strong><span>残りライフ</span></div>
    </div>
    <div class="life">${player.lifeZone.map((card) => `<i>${card.number}</i>`).join("")}</div>
    <details class="graveyard-view" data-graveyard="${index}" ${openGraveyards.has(index) ? "open" : ""}><summary>墓地を見る <span>${player.graveyard.length}枚</span></summary><div class="graveyard-cards">${graveyard}</div></details>
    ${hand}
  </section>`;
}

function render() {
  if (!game) return;
  const actingPlayer = game.players[operatorIndex()];
  const validation = game.phase === PHASES.ATTACK ? validateAttack(order) : null;
  const externalTotal = game.external.length + game.externalGrave.length;
  const usedExternal = game.externalGrave.length
    ? game.externalGrave.map((n) => `<i>${n}</i>`).join("")
    : '<span class="muted-small">なし</span>';
  app.innerHTML = `<div class="shell">
    <header class="topbar">
      <div class="brand">PRIME <b>DUEL</b> <span class="badge">対AI</span></div>
      <div class="status-group"><span class="badge turn">TURN ${game.turn}</span> <span class="badge">${phaseName()}</span></div>
      <div class="status-group"><a class="btn" href="./index.html">オンライン対戦へ</a><button type="button" class="btn" data-open-rules>ルール</button></div>
    </header>
    <div class="grid">
      ${playerPanel(game.players[0], 0)}
      <section class="panel board-center">
        <p class="eyebrow">${esc(actingPlayer.name)}'S ACTION</p><h2>${instruction()}</h2>
        <div class="prime-display">${centerDisplay(validation)}</div>
        <div class="zone-summary"><div><span>外部ゾーン</span><strong>${game.external.length} / ${externalTotal}</strong></div><div><span>使用済み</span><span class="used-external">${usedExternal}</span></div></div>
        ${actionControls(validation)}
        <h3>ゲームログ</h3><div class="log">${game.logs.map((entry) => `<div>${esc(entry)}</div>`).join("")}</div>
        <div class="footer-actions"><button type="button" class="btn danger" id="restart">最初から</button></div>
      </section>
      ${playerPanel(game.players[1], 1)}
    </div>
  </div>`;
  bindGameControls();
  document.querySelectorAll("[data-graveyard]").forEach((details) => {
    details.addEventListener("toggle", () => {
      const index = Number(details.dataset.graveyard);
      if (details.open) openGraveyards.add(index);
      else openGraveyards.delete(index);
    });
  });
  const log = document.querySelector(".log");
  if (log) log.scrollTop = log.scrollHeight;
}

function phaseName() {
  return game.phase === PHASES.ATTACK ? "攻撃カード選択"
    : game.phase === PHASES.DEFENSE ? "防御方法選択"
    : game.phase === PHASES.RESULT ? "ターン結果" : "勝敗決定";
}

function instruction() {
  if (aiThinking) return "AIが考えています…";
  return game.phase === PHASES.ATTACK ? "1〜3枚を選び、数字の合計で素数を作る"
    : game.phase === PHASES.DEFENSE ? "手札か外部ゾーンで防御する"
    : game.phase === PHASES.RESULT ? "攻防の結果" : "ゲーム終了";
}

function centerDisplay(validation) {
  if (game.phase === PHASES.ATTACK) {
    const total = order.reduce((sum, card) => sum + card.number, 0);
    const formula = order.length ? `${order.map((card) => card.number).join(" + ")} = ${total}` : "—";
    return `<div><div class="prime-number">${total || "—"}</div><div class="equation">${formula}</div><div class="equation">${validation?.message || "カードを1〜3枚選択してください"}</div></div>`;
  }
  if (game.phase === PHASES.DEFENSE) {
    const defender = game.players[1 - game.active];
    const defenseCards = defender.hand.filter((card) => selected.includes(card.id));
    const defenseValue = defenseCards.reduce((sum, card) => sum + card.number, 0);
    const preview = defenseCards.length
      ? `<div class="equation defense-preview">防御候補 ${defenseCards.map((card) => card.number).join(" + ")} = ${defenseValue} ／ 予想ダメージ ${Math.max(0, game.attack.value - defenseValue)}</div>`
      : '<div class="equation">防御カードを1〜2枚選ぶか、外部ゾーンを使います</div>';
    return `<div><div class="prime-number">${game.attack.value}</div><div class="equation">確定した攻撃値</div>${preview}</div>`;
  }
  if (game.lastResult) {
    return `<div><div class="prime-number">${game.lastResult.damage}</div><div class="equation">攻撃 ${game.lastResult.attack} − 防御 ${game.lastResult.defense}</div><div class="equation result-moved">ライフ移動：${game.lastResult.moved.join(", ") || "なし"}</div></div>`;
  }
  return "";
}

function actionControls(validation) {
  const overflowIndex = game.players.findIndex((p) => handOverflowCount(p) > 0);
  if (overflowIndex >= 0) {
    return overflowIndex === HUMAN
      ? `<p class="hint hand-limit-wait">手札を${HAND_LIMIT}枚に調整してください…</p>`
      : `<p class="hint hand-limit-wait">AIが手札を${HAND_LIMIT}枚に調整しています…</p>`;
  }
  if (game.phase === PHASES.RESULT) {
    return `<div class="auto-turn"><span class="auto-turn-dot"></span><b>次のターンへ自動で進みます</b></div><p class="hint">ライフ移動: ${game.lastResult.moved.join(", ") || "なし"} ／ Aドロー: ${game.lastResult.drawn}枚</p>`;
  }
  if (aiThinking || operatorIndex() !== HUMAN) {
    return `<p class="hint">${esc(game.players[operatorIndex()].name)}の操作を待っています…</p>`;
  }
  if (game.phase === PHASES.ATTACK) {
    return `<div class="actions"><button type="button" class="btn primary" id="attack" ${!validation?.isValid ? "disabled" : ""}>攻撃確定</button><button type="button" class="btn gold" id="pass">パス</button></div>${validation && !validation.isValid && order.length ? `<p class="error">${esc(validation.message)}</p>` : ""}`;
  }
  if (game.phase === PHASES.DEFENSE) {
    const defender = game.players[1 - game.active];
    const defenseValue = defender.hand.filter((card) => selected.includes(card.id)).reduce((sum, card) => sum + card.number, 0);
    return `<div class="actions"><button type="button" class="btn primary" id="defend-hand" ${selected.length < 1 || selected.length > 2 ? "disabled" : ""}>手札で防御${selected.length ? `（合計 ${defenseValue}）` : ""}</button><button type="button" class="btn gold" id="defend-ext" ${!game.external.length ? "disabled" : ""}>外部カードを使う</button></div><p class="hint">手札防御は1〜2枚の合計です。外部ゾーンは山の一番上から1枚を使い、使用後に数字が公開されます。</p>`;
  }
  return "";
}

function bindGameControls() {
  document.querySelector("#restart")?.addEventListener("click", () => {
    if (confirm("最初から対戦し直しますか？")) startLocalGame();
  });
  document.querySelectorAll("[data-card]").forEach((element) => {
    element.addEventListener("click", () => toggleCard(element.dataset.card));
  });
  document.querySelector("#attack")?.addEventListener("click", () => {
    if (busy || operatorIndex() !== HUMAN) return;
    beginAttack(game, order);
    selected = [];
    order = [];
    advance();
  });
  document.querySelector("#pass")?.addEventListener("click", () => {
    if (busy || operatorIndex() !== HUMAN) return;
    passTurn(game);
    selected = [];
    order = [];
    advance();
  });
  document.querySelector("#defend-hand")?.addEventListener("click", () => {
    if (busy || operatorIndex() !== HUMAN) return;
    const cards = game.players[1 - game.active].hand.filter((card) => selected.includes(card.id));
    resolveDefense(game, "hand", cards);
    selected = [];
    advance();
  });
  document.querySelector("#defend-ext")?.addEventListener("click", () => {
    if (busy || operatorIndex() !== HUMAN) return;
    resolveDefense(game, "external");
    selected = [];
    advance();
  });
}

function toggleCard(cardId) {
  if (busy || operatorIndex() !== HUMAN) return;
  const player = game.players[operatorIndex()];
  if (game.phase === PHASES.ATTACK) {
    if (selected.includes(cardId)) {
      selected = selected.filter((id) => id !== cardId);
      order = order.filter((card) => card.id !== cardId);
    } else {
      const card = player.hand.find((candidate) => candidate.id === cardId);
      const tentative = [...order, card];
      const bandValidation = validateBandOnly(tentative);
      if (!bandValidation.ok) return flash(bandValidation.message);
      if (selected.length >= 3) return flash("攻撃カードは最大3枚です。");
      selected.push(cardId);
      order.push(card);
    }
  } else if (game.phase === PHASES.DEFENSE) {
    if (selected.includes(cardId)) selected = selected.filter((id) => id !== cardId);
    else if (selected.length < 2) selected.push(cardId);
    else return flash("防御カードは最大2枚です。");
  }
  render();
}

function validateBandOnly(cards) {
  const high = cards.filter((card) => card.number >= 7).length;
  const middle = cards.filter((card) => card.number >= 4 && card.number <= 6).length;
  if (high > 1) return { ok: false, message: "7〜13のカードは1枚までです。" };
  if (middle > 1) return { ok: false, message: "4〜6のカードは1枚までです。" };
  return { ok: true };
}

function flash(message) {
  modalRoot.innerHTML = `<div class="modal-backdrop"><div class="modal"><p class="error">${esc(message)}</p><button type="button" class="btn primary" data-close-modal>確認</button></div></div>`;
}

function discardOverflowModal(playerIndex) {
  const player = game.players[playerIndex];
  const required = handOverflowCount(player);
  if (!required) {
    discardSelection = [];
    modalRoot.innerHTML = "";
    advance();
    return;
  }
  const validIds = new Set(player.hand.map((card) => card.id));
  discardSelection = discardSelection.filter((id) => validIds.has(id)).slice(0, required);
  modalRoot.innerHTML = `<div class="modal-backdrop"><div class="modal discard-modal" role="dialog" aria-modal="true">
    <p class="eyebrow">HAND LIMIT</p><h2>手札を${HAND_LIMIT}枚にする</h2>
    <p class="sub">手札が${player.hand.length}枚あります。墓地へ送るカードを<b>${required}枚</b>選んでください。</p>
    <div class="discard-counter">選択中 ${discardSelection.length} / ${required}枚</div>
    <div class="choice-cards discard-cards">${player.hand.map((card) => cardHtml(card, { isSelected: discardSelection.includes(card.id) })).join("")}</div>
    <div class="discard-actions"><span aria-live="polite">${discardSelection.length === required ? "選択完了" : `あと${required - discardSelection.length}枚選択`}</span><button type="button" class="btn primary" id="confirm-discard" ${discardSelection.length !== required ? "disabled" : ""}>選んだ${required}枚を墓地へ送る</button></div>
  </div></div>`;
  modalRoot.querySelectorAll("[data-card]").forEach((element) => {
    element.addEventListener("click", () => {
      const cardId = element.dataset.card;
      if (discardSelection.includes(cardId)) discardSelection = discardSelection.filter((id) => id !== cardId);
      else if (discardSelection.length < required) discardSelection.push(cardId);
      discardOverflowModal(playerIndex);
    });
  });
  document.querySelector("#confirm-discard")?.addEventListener("click", () => {
    const result = discardHandOverflow(game, playerIndex, discardSelection);
    if (!result.ok) {
      discardSelection = [];
      discardOverflowModal(playerIndex);
      return;
    }
    discardSelection = [];
    modalRoot.innerHTML = "";
    advance();
  });
}

function passDrawModal() {
  const player = game.players[game.active];
  const choices = player.deck.slice(0, 2);
  if (!choices.length) {
    player.hasPassDrawBonus = false;
    advance();
    return;
  }
  if (choices.length === 1) {
    applyPassDraw(game, choices[0].id);
    advance();
    return;
  }
  modalRoot.innerHTML = `<div class="modal-backdrop"><div class="modal">
    <p class="eyebrow">PASS SELECT DRAW</p><h2>通常ドローの代わりに1枚を選ぶ</h2>
    <p class="sub">選ばなかったカードは山札の一番下へ移動します。</p>
    <div class="choice-cards">${choices.map((card) => cardHtml(card)).join("")}</div>
  </div></div>`;
  modalRoot.querySelectorAll("[data-card]").forEach((element) => {
    element.addEventListener("click", () => {
      applyPassDraw(game, element.dataset.card);
      modalRoot.innerHTML = "";
      advance();
    });
  });
}

function gameOver() {
  clearSave();
  const drawn = game.winner == null;
  const winner = drawn ? null : game.players[game.winner];
  const youWon = game.winner === HUMAN;
  const byLife = game.players.every((p) => p.lifeZone.length > 0);
  const lifeText = `残りライフ ${game.players[HUMAN].lifeZone.length} 対 ${game.players[AI].lifeZone.length}`;
  const sub = drawn
    ? `両者とも攻撃できなくなりました。${lifeText}で引き分けです。`
    : byLife
      ? `両者とも攻撃できなくなりました。${lifeText}で${youWon ? "あなた" : "AI"}の勝ちです。`
      : youWon ? "AIに勝利しました！おめでとうございます。" : "相手のライフゾーンをすべて攻略されました。";
  modalRoot.innerHTML = `<div class="modal-backdrop"><div class="modal">
    <p class="eyebrow">GAME OVER</p><h1>${drawn ? "DRAW" : `${youWon ? "YOU" : esc(winner.name)}<br>WIN`}</h1>
    <p class="sub">${sub}</p>
    <div class="footer-actions">
      <button type="button" class="btn primary" id="again">もう一度対戦</button>
    </div>
  </div></div>`;
  document.querySelector("#again")?.addEventListener("click", startLocalGame);
}

function rulesModal() {
  modalRoot.innerHTML = `<div class="modal-backdrop rules-backdrop" data-dismissible><div class="modal rules-modal" role="dialog" aria-modal="true">
    <div class="rules-toolbar"><button type="button" class="btn" data-close-modal>← 戻る</button></div>
    <p class="eyebrow">HOW TO PLAY</p><h2>3枚までの合計で素数攻撃</h2>
    <div class="rule-grid">
      <div><b>攻撃</b><p>手札から1〜3枚を選び、数字の合計が素数なら攻撃できます。1〜3は枚数制限なし、4〜6と7〜13はそれぞれ1枚までです。</p></div>
      <div><b>防御とダメージ</b><p>手札1〜2枚の合計、または外部カードで防御します。攻撃値との差がダメージ枚数となり、残ったライフの小さい番号から順に手札へ移します。</p></div>
      <div><b>カード効果</b><p>Aは使用枚数分ドロー、Bは攻撃値+1、Cは外部防御値-2です。</p></div>
      <div><b>パス</b><p>いつでもパスできます。次の自分のターンは通常ドローの代わりに山札上2枚から1枚を選んで引きます。</p></div>
      <div><b>手札上限</b><p>手札は13枚までです。超えたら13枚になるよう選んで墓地へ送ります。</p></div>
      <div><b>勝利</b><p>相手のライフカードをすべて手札へ移動させると勝利です。両者とも山札が0枚で、どちらも素数攻撃を作れなくなったときは、残りライフが多い方の勝ち(同数なら引き分け)です。</p></div>
    </div>
    <button type="button" class="btn primary rules-bottom-back" data-close-modal>戻る</button>
  </div></div>`;
}

// ------------------------------------------------------------------ //
// 起動
// ------------------------------------------------------------------ //
function startLocalGame() {
  clearSave();
  modalRoot.innerHTML = "";
  selected = [];
  order = [];
  discardSelection = [];
  aiThinking = false;
  busy = false;
  openGraveyards.clear();
  game = createGame(["あなた", "AI"]);
  startTurn(game); // オンライン版と同じく、先攻も最初のターンに1枚ドローする
  advance();
}

document.addEventListener("click", (event) => {
  if (event.target.closest("[data-open-rules]")) {
    event.preventDefault();
    rulesModal();
  }
  if (event.target.closest("[data-close-modal]")) {
    event.preventDefault();
    modalRoot.innerHTML = "";
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && modalRoot.querySelector("[data-dismissible]")) modalRoot.innerHTML = "";
});

startLocalGame();
