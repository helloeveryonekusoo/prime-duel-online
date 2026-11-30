// PRIME DUEL の最強AI(ブラウザ版)。Pythonサーバー不要で、ブラウザの中だけで動く。
// ai/strategy.py(学習済みの戦略AI)と ai/search.py(先読み)の忠実な移植。
//
//  - 戦略AI: 相手の墓地からカードを数えて相手の手札を推定し、「通るダメージ」
//    「とどめの確率」「相手に使わせる防御カード」「Aのドロー」「外部防御」
//    「手札の価値 V」を、自己対戦(SPSA)で学習した重みで比べて手を選ぶ。
//  - 先読み: 相手の手札・山札の並び・外部ゾーンの順番として、公開情報と矛盾しない
//    「ありうる世界」を作り、有望な候補手を戦略AIどうしで最後まで試し打ちする。
//    第一感より統計的にはっきり良い手が見つかったときだけ手を変える。
//  - カンニングはしない: 人間の手札・山札の並びは決定化で毎回作り直す。
//
// カードは整数コード(数字*4 + 種別 A0 B1 C2 L3)で扱い、高速にシミュレーションする。
import { NET } from "./ai-net.js";


export const PARAMS = {
  w_dmg: 0.465, w_kill: 7.457, w_force: 1.735, w_draw: 1.023, pthr: 0.822, w_pd: 0.637,
  w_lead: -0.386, h_atk: 0.17, h_def: 0.318, h_n: 0.053, h_a: 1.145, h_can: -0.345,
  k_atk: 0.254, k_def: 0.75, wl: 0.548, wl2: -1.382, we: -4.104,
  we_n: 0, h_hi: 0, h_c: 0, h_over: 0, p_deck: 0,
};

const HAND_LIMIT = 13;
const TYPES = ["A", "B", "C", "L"];
const TI = { A: 0, B: 1, C: 2, L: 3 };
const num = (c) => c >> 2;
const typ = (c) => c & 3; // 0:A 1:B 2:C 3:L
const code = (n, t) => n * 4 + TI[t];
const DECK_KINDS = [];
for (let n = 1; n <= 10; n++) for (const t of ["A", "B", "C"]) DECK_KINDS.push(code(n, t));
const PRIMES = new Set();
for (let n = 2; n < 40; n++) {
  let p = true;
  for (let d = 2; d * d <= n; d++) if (n % d === 0) p = false;
  if (p) PRIMES.add(n);
}

export const D_ATTACK = "ATTACK", D_DEFENSE = "DEFENSE", D_DISCARD = "DISCARD", D_PASSDRAW = "PASSDRAW";

// ------------------------------------------------------------------ //
// 乱数(シード可能)
// ------------------------------------------------------------------ //
export function makeRng(seed) {
  if (seed == null) return Math.random;
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const x = arr[i]; arr[i] = arr[j]; arr[j] = x;
  }
  return arr;
}

// ------------------------------------------------------------------ //
// ルールエンジン(ai/rules.py + ai/env.py の移植)
// ------------------------------------------------------------------ //
function sortedNums(codes) {
  return codes.map(num);
}

export class Env {
  constructor(g) {
    this.g = g;
    this.pending = null;
  }

  static newGame(rng = Math.random) {
    const mk = () => ({
      deck: shuffle(DECK_KINDS.slice(), rng), hand: [], grave: [],
      life: Array.from({ length: 13 }, (_, i) => code(i + 1, "L")), pdb: false,
    });
    const players = [mk(), mk()];
    for (const p of players) p.hand.push(...p.deck.splice(0, 5));
    const g = {
      turn: 1, phase: "ATTACK", active: rng() < 0.5 ? 0 : 1, players,
      ext: shuffle([11, 11, 11, 12, 12, 12, 13, 13, 13], rng), extGrave: [],
      atk: null, winner: null, drawn: false,
    };
    const env = new Env(g);
    env.startTurn();
    env.pending = env.advance();
    return env;
  }

  // vs-ai.js の game オブジェクト(game.js の状態)から作る
  static fromGame(game) {
    const conv = (list) => (list || []).map((c) => code(c.number, c.type));
    const players = game.players.map((p) => ({
      deck: conv(p.deck), hand: conv(p.hand), grave: conv(p.graveyard), life: conv(p.lifeZone),
      pdb: !!p.hasPassDrawBonus,
    }));
    let atk = null;
    if (game.attack) {
      atk = {
        cards: conv(game.attack.cards), value: game.attack.value | 0,
        a: game.attack.aCount | 0, c: game.attack.cCount | 0,
      };
    }
    const env = new Env({
      turn: game.turn | 0, phase: game.phase, active: game.active | 0, players,
      ext: [...(game.external || [])], extGrave: [...(game.externalGrave || [])],
      atk, winner: game.winner ?? null, drawn: false,
    });
    env.pending = env.advance();
    return env;
  }

  clone() {
    const g = this.g;
    const cp = (p) => ({ deck: p.deck.slice(), hand: p.hand.slice(), grave: p.grave.slice(), life: p.life.slice(), pdb: p.pdb });
    const e = new Env({
      turn: g.turn, phase: g.phase, active: g.active, players: [cp(g.players[0]), cp(g.players[1])],
      ext: g.ext.slice(), extGrave: g.extGrave.slice(),
      atk: g.atk ? { cards: g.atk.cards.slice(), value: g.atk.value, a: g.atk.a, c: g.atk.c } : null,
      winner: g.winner, drawn: g.drawn,
    });
    e.pending = this.pending ? { ...this.pending } : null;
    return e;
  }

  get done() { return this.pending === null; }

  draw(p, n) {
    for (let i = 0; i < n && p.deck.length; i++) p.hand.push(p.deck.shift());
  }

  checkExhaustion() {
    const g = this.g;
    if (!g.players.every((p) => !p.deck.length && !bestAttackOf(p.hand))) return false;
    const l0 = g.players[0].life.length, l1 = g.players[1].life.length;
    g.winner = l0 === l1 ? null : l0 > l1 ? 0 : 1;
    g.drawn = l0 === l1;
    g.phase = "GAME_OVER";
    return true;
  }

  startTurn() {
    if (this.checkExhaustion()) return;
    const p = this.g.players[this.g.active];
    if (!p.pdb) this.draw(p, 1);
    this.g.phase = "ATTACK";
  }

  endTurn() {
    const g = this.g;
    g.active = 1 - g.active;
    g.turn++;
    g.atk = null;
    this.startTurn();
  }

  advance() {
    const g = this.g;
    for (;;) {
      if (g.phase === "GAME_OVER") return null;
      const ov = g.players.findIndex((p) => p.hand.length > HAND_LIMIT);
      if (ov >= 0) return { decision: D_DISCARD, player: ov };
      if (g.phase === "RESULT") { this.endTurn(); continue; }
      if (g.phase === "ATTACK") {
        return { decision: g.players[g.active].pdb ? D_PASSDRAW : D_ATTACK, player: g.active };
      }
      if (g.phase === "DEFENSE") return { decision: D_DEFENSE, player: 1 - g.active };
      throw new Error("unknown phase " + g.phase);
    }
  }

  // action: ATTACK {pass:true}|{cards}, DEFENSE {ext:true}|{cards}, DISCARD {card}, PASSDRAW {idx}
  step(action) {
    const g = this.g;
    const d = this.pending.decision;
    if (d === D_ATTACK) {
      if (action.pass) {
        g.players[g.active].pdb = true;
        this.endTurn();
      } else {
        let base = 0, b = 0, a = 0, c = 0;
        for (const x of action.cards) {
          base += num(x);
          const t = typ(x);
          if (t === 1) b++; else if (t === 0) a++; else if (t === 2) c++;
        }
        g.atk = { cards: action.cards.slice(), value: base + b, a, c };
        g.phase = "DEFENSE";
      }
    } else if (d === D_DEFENSE) {
      const def = g.players[1 - g.active];
      let dv = 0;
      if (action.ext) {
        const e = g.ext.length ? g.ext.shift() : null;
        dv = Math.max(0, (e || 0) - g.atk.c * 2);
        if (e != null) g.extGrave.push(e);
      } else {
        for (const x of action.cards) dv += num(x);
      }
      const dmg = Math.max(0, g.atk.value - dv);
      const moved = def.life.splice(0, dmg);
      def.hand.push(...moved);
      const att = g.players[g.active];
      for (const x of g.atk.cards) {
        const i = att.hand.indexOf(x);
        if (i >= 0) att.hand.splice(i, 1);
        att.grave.push(x);
      }
      if (!action.ext) {
        for (const x of action.cards) {
          const i = def.hand.indexOf(x);
          if (i >= 0) def.hand.splice(i, 1);
          def.grave.push(x);
        }
      }
      this.draw(att, g.atk.a);
      if (!def.life.length) { g.winner = g.active; g.phase = "GAME_OVER"; }
      else g.phase = "RESULT";
    } else if (d === D_DISCARD) {
      const p = g.players[this.pending.player];
      const i = p.hand.indexOf(action.card);
      if (i >= 0) p.hand.splice(i, 1);
      p.grave.push(action.card);
    } else if (d === D_PASSDRAW) {
      const p = g.players[g.active];
      const choices = p.deck.slice(0, 2);
      if (choices.length) {
        const idx = action.idx < choices.length ? action.idx : 0;
        const chosen = choices[idx];
        p.deck = p.deck.slice(choices.length);
        p.hand.push(chosen);
        if (choices.length === 2) p.deck.push(choices[1 - idx]);
      }
      p.pdb = false;
    }
    this.pending = this.advance();
    return this.pending;
  }

  // viewer から見えない情報(相手の伏せ札・山札、自分の山札の順番、外部ゾーンの順番)を作り直す
  determinize(viewer, rng) {
    const e = this.clone();
    const g = e.g;
    const opp = g.players[1 - viewer];
    const lifeInHand = opp.hand.filter((x) => typ(x) === 3);
    const hidden = opp.hand.length - lifeInHand.length;
    const used = new Set(opp.grave.filter((x) => typ(x) !== 3));
    const pool = shuffle(DECK_KINDS.filter((k) => !used.has(k)), rng);
    if (pool.length !== hidden + opp.deck.length) throw new Error("card accounting is off");
    opp.hand = lifeInHand.concat(pool.slice(0, hidden));
    opp.deck = pool.slice(hidden);
    shuffle(g.players[viewer].deck, rng);
    shuffle(g.ext, rng);
    return e;
  }
}

// ------------------------------------------------------------------ //
// 手札の評価
// ------------------------------------------------------------------ //
const BEST_CACHE = new Map();

// 最大攻撃値(B は +1)。0 なら攻撃不能
function bestAttackOf(hand) {
  let key = "";
  const cs = hand.slice().sort((a, b) => a - b);
  for (const x of cs) key += String.fromCharCode(48 + num(x) * 2 + (typ(x) === 1 ? 1 : 0));
  let hit = BEST_CACHE.get(key);
  if (hit !== undefined) return hit;
  const highs = new Map(), mids = new Map();
  const lowN = [0, 0, 0, 0], lowB = [0, 0, 0, 0];
  for (const x of cs) {
    const n = num(x), b = typ(x) === 1 ? 1 : 0;
    if (n >= 7) highs.set(n, Math.max(highs.get(n) || 0, b));
    else if (n >= 4) mids.set(n, Math.max(mids.get(n) || 0, b));
    else { lowN[n]++; lowB[n] += b; }
  }
  const lows = [];
  for (let c1 = 0; c1 <= Math.min(3, lowN[1]); c1++)
    for (let c2 = 0; c2 <= Math.min(3 - c1, lowN[2]); c2++)
      for (let c3 = 0; c3 <= Math.min(3 - c1 - c2, lowN[3]); c3++)
        lows.push([c1 + c2 + c3, c1 + 2 * c2 + 3 * c3,
          Math.min(c1, lowB[1]) + Math.min(c2, lowB[2]) + Math.min(c3, lowB[3])]);
  const hs = [[0, 0, 0]], ms = [[0, 0, 0]];
  for (const [n, b] of highs) hs.push([1, n, b]);
  for (const [n, b] of mids) ms.push([1, n, b]);
  let best = 0;
  for (const [hc, hn, hb] of hs)
    for (const [mc, mn, mb] of ms) {
      const used = hc + mc;
      for (const [lc, ln, lb] of lows) {
        if (used + lc === 0 || used + lc > 3) continue;
        const tot = hn + mn + ln;
        if (PRIMES.has(tot)) {
          const v = tot + hb + mb + lb;
          if (v > best) best = v;
        }
      }
    }
  if (BEST_CACHE.size > 300000) BEST_CACHE.clear();
  BEST_CACHE.set(key, best);
  return best;
}

// 手札から作れる攻撃 [{v, c, a, cards}]
export function attacksFromHand(hand) {
  const out = [];
  const n = hand.length;
  const consider = (cards) => {
    let hi = 0, mid = 0, tot = 0, b = 0, c = 0, a = 0;
    for (const x of cards) {
      const v = num(x);
      tot += v;
      if (v >= 7) hi++; else if (v >= 4) mid++;
      const t = typ(x);
      if (t === 1) b++; else if (t === 2) c++; else if (t === 0) a++;
    }
    if (hi > 1 || mid > 1 || !PRIMES.has(tot)) return;
    out.push({ v: tot + b, c, a, cards });
  };
  for (let i = 0; i < n; i++) consider([hand[i]]);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) consider([hand[i], hand[j]]);
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++)
      for (let k = j + 1; k < n; k++) consider([hand[i], hand[j], hand[k]]);
  return out;
}

function remainingExternal(g) {
  const rem = [];
  for (const v of [11, 12, 13]) {
    const used = g.extGrave.filter((x) => x === v).length;
    for (let i = 0; i < 3 - used; i++) rem.push(v);
  }
  return rem;
}

function removeCodes(sortedKey, used) {
  const rest = sortedKey.slice();
  for (const u of used) {
    const i = rest.indexOf(u);
    if (i >= 0) rest.splice(i, 1);
  }
  return rest;
}

// ------------------------------------------------------------------ //
// 戦略AI(ai/strategy.py の移植)
// ------------------------------------------------------------------ //
export class StrategyAI {
  constructor({ params = null, nSamples = 12, rng = Math.random } = {}) {
    this.p = { ...PARAMS, ...(params || {}) };
    this.nSamples = nSamples;
    this.rng = rng;
  }

  // 手札の価値。key は昇順ソート済みのカードコード配列
  V(key, deckLeft, extLeft = 0) {
    const p = this.p;
    const n = key.length;
    let v = p.h_n * n;
    if (p.h_hi) {
      let nh = 0;
      for (const x of key) if (num(x) >= 7) nh++;
      v += p.h_hi * nh;
    }
    if (p.h_over && n > 10) v += p.h_over * (n - 10);
    if (extLeft && p.h_c) {
      let nc = 0;
      for (const x of key) if (typ(x) === 2) nc++;
      v += p.h_c * nc;
    }
    if (deckLeft && p.h_a) {
      let na = 0;
      for (const x of key) if (typ(x) === 0) na++;
      v += p.h_a * na;
    }
    if (p.h_def && n) v += p.h_def * (n >= 2 ? num(key[n - 1]) + num(key[n - 2]) : num(key[n - 1]));
    if (p.h_atk || p.h_can) {
      const best = bestAttackOf(key);
      v += p.h_atk * best + (best ? p.h_can : 0);
    }
    return v;
  }

  // 相手の防御手札の (最大1枚, 最強2枚の和, 枚数) を何通りか(墓地からのカウンティング)
  oppHandSamples(g, opp) {
    const p = g.players[opp];
    const visible = p.hand.filter((x) => typ(x) === 3).map(num);
    const hidden = p.hand.length - visible.length;
    const top = (ns) => {
      ns.sort((a, b) => b - a);
      return [ns[0] || 0, (ns[0] || 0) + (ns[1] || 0), ns.length];
    };
    if (hidden === 0) return [top(visible.slice())];
    const used = new Set(p.grave.filter((x) => typ(x) !== 3));
    const pool = DECK_KINDS.filter((k) => !used.has(k)).map(num);
    if (hidden >= pool.length) return [top(visible.concat(pool))];
    const out = [];
    for (let s = 0; s < this.nSamples; s++) {
      const arr = pool.slice();
      for (let i = 0; i < hidden; i++) {
        const j = i + Math.floor(this.rng() * (arr.length - i));
        const x = arr[i]; arr[i] = arr[j]; arr[j] = x;
      }
      out.push(top(visible.concat(arr.slice(0, hidden))));
    }
    return out;
  }

  attackEval(g, me, atk, samples, exts, parts = false) {
    const { v, c: cc } = atk;
    const life = g.players[1 - me].life.length;
    const p = this.p;
    let dmgSum = 0, killSum = 0, forceSum = 0;
    let extDmg = 0, extKill = 0, extCost = 0;
    if (exts.length) {
      for (const e of exts) {
        const d = Math.max(0, v - Math.max(0, e - 2 * cc));
        extDmg += d;
        if (d >= life) extKill++;
      }
      extDmg /= exts.length;
      extKill /= exts.length;
      extCost = extDmg + 1000 * extKill;
    }
    for (const [top1, top2, n] of samples) {
      let hd, nc;
      if (n >= 1 && top1 >= v) { hd = 0; nc = 1; }
      else if (n >= 2) { hd = Math.max(0, v - top2); nc = 2; }
      else { hd = Math.max(0, v - top1); nc = n; }
      const hk = hd >= life ? 1 : 0;
      const hcost = hd + 1000 * hk + nc;
      if (exts.length && extCost <= hcost) { dmgSum += extDmg; killSum += extKill; }
      else { dmgSum += hd; killSum += hk; forceSum += nc; }
    }
    const k = samples.length;
    const val = p.w_dmg * Math.min(dmgSum / k, life) + p.w_kill * (killSum / k) + p.w_force * (forceSum / k);
    return parts ? [val, Math.min(dmgSum / k, life), killSum / k, forceSum / k] : val;
  }

  // info に配列を渡すと、各候補の中身(補正ネットの特徴量の材料)も積む
  rankedAttacks(env, info = null) {
    const g = env.g;
    const me = env.pending.player;
    const pl = g.players[me];
    const p = this.p;
    const deckLeft = pl.deck.length;
    const samples = this.oppHandSamples(g, 1 - me);
    const exts = g.ext.length ? remainingExternal(g) : [];
    const key = pl.hand.slice().sort((a, b) => a - b);
    const extLeft = g.ext.length;
    const vNow = this.V(key, deckLeft, extLeft);
    const out = [];
    for (const atk of attacksFromHand(pl.hand)) {
      const rest = removeCodes(key, atk.cards);
      const loss = vNow - this.V(rest, Math.max(0, deckLeft - atk.a), extLeft);
      const ev = this.attackEval(g, me, atk, samples, exts, info !== null);
      const score = (info !== null ? ev[0] : ev) - p.k_atk * loss
        + p.w_draw * Math.min(atk.a, deckLeft);
      out.push({ s: score, v: atk.v, act: { cards: atk.cards } });
      if (info) info.push({ act: { cards: atk.cards }, score, atk, dmg: ev[1], kill: ev[2], force: ev[3], rest });
    }
    let ps = p.pthr + (deckLeft >= 2 ? p.w_pd : 0) + p.p_deck * deckLeft / 10;
    if (deckLeft === 0 && !g.players[1 - me].deck.length) {
      ps += p.w_lead * (pl.life.length - g.players[1 - me].life.length);
    }
    out.push({ s: ps, v: -1, act: { pass: true } });
    if (info) info.push({ act: { pass: true }, score: ps, atk: null, dmg: 0, kill: 0, force: 0, rest: key });
    out.sort((a, b) => (b.s - a.s) || (b.v - a.v));
    return out;
  }

  lifeCost(life, dmg) {
    if (dmg >= life) return 1000;
    const p = this.p;
    return p.wl * dmg + p.wl2 * (1 / (life - dmg) - 1 / life);
  }

  rankedDefenses(env, info = null) {
    const g = env.g;
    const me = env.pending.player;
    const pl = g.players[me];
    const atk = g.atk;
    const life = pl.life.length;
    const deckLeft = pl.deck.length;
    const key = pl.hand.slice().sort((a, b) => a - b);
    const extLeft = g.ext.length;
    const vNow = this.V(key, deckLeft, extLeft);
    const kd = this.p.k_def;
    const resultCost = (used, dmg) => {
      const rest = removeCodes(key, used).concat(pl.life.slice(0, dmg)).sort((a, b) => a - b);
      return this.lifeCost(life, dmg) + kd * (vNow - this.V(rest, deckLeft, extLeft));
    };
    const opts = [];
    if (g.ext.length) {
      const exts = remainingExternal(g);
      let c = 0;
      const dmgs = exts.map((e) => Math.max(0, atk.value - Math.max(0, e - 2 * atk.c)));
      for (const d of dmgs) c += resultCost([], d);
      opts.push({ cost: c / exts.length + this.p.we + this.p.we_n * extLeft, dv: 0, act: { ext: true } });
      if (info) info.push({ act: { ext: true }, score: -opts[opts.length - 1].cost, used: [], dmgs });
    }
    if (!g.ext.length && !pl.hand.length) {
      opts.push({ cost: resultCost([], atk.value), dv: 0, act: { cards: [] } });
      if (info) info.push({ act: { cards: [] }, score: -opts[opts.length - 1].cost, used: [], dmgs: [atk.value] });
    }
    const h = pl.hand;
    const addHand = (cards) => {
      let dv = 0;
      for (const x of cards) dv += num(x);
      opts.push({ cost: resultCost(cards, Math.max(0, atk.value - dv)), dv, act: { cards } });
      if (info) info.push({ act: { cards }, score: -opts[opts.length - 1].cost, used: cards, dmgs: [Math.max(0, atk.value - dv)] });
    };
    for (let i = 0; i < h.length; i++) addHand([h[i]]);
    for (let i = 0; i < h.length; i++) for (let j = i + 1; j < h.length; j++) addHand([h[i], h[j]]);
    opts.sort((a, b) => (a.cost - b.cost) || (a.dv - b.dv));
    return opts.map((o) => ({ s: -o.cost, act: o.act }));
  }

  rankedDiscards(env) {
    const pl = env.g.players[env.pending.player];
    const key = pl.hand.slice().sort((a, b) => a - b);
    const out = pl.hand.map((c) => ({
      s: this.V(removeCodes(key, [c]), pl.deck.length, env.g.ext.length) - 0.001 * num(c), k: c, act: { card: c },
    }));
    out.sort((a, b) => (b.s - a.s) || (b.k - a.k));
    return out;
  }

  passdrawChoice(env) {
    const pl = env.g.players[env.pending.player];
    const top = pl.deck.slice(0, 2);
    if (top.length < 2) return 0;
    const key = pl.hand.slice().sort((a, b) => a - b);
    const val = (c) => this.V(key.concat([c]).sort((a, b) => a - b), pl.deck.length - 1, env.g.ext.length) + 0.001 * num(c);
    return val(top[0]) >= val(top[1]) ? 0 : 1;
  }

  ranked(env) {
    const d = env.pending.decision;
    if (d === D_ATTACK) return this.rankedAttacks(env);
    if (d === D_DEFENSE) return this.rankedDefenses(env);
    if (d === D_DISCARD) return this.rankedDiscards(env);
    const c = this.passdrawChoice(env);
    const out = [{ s: 1, act: { idx: c } }];
    if (env.g.players[env.pending.player].deck.length >= 2) out.push({ s: 0, act: { idx: 1 - c } });
    return out;
  }

  act(env) {
    return this.ranked(env)[0].act;
  }
}

// ------------------------------------------------------------------ //
// 補正ネット付きの戦略AI(ai/netpolicy.py の移植)。最終点数 = base + g(特徴量)
// ------------------------------------------------------------------ //
const BASE_CLIP = 50;
const NET_KEEP = 16; // 補正ネットをかける候補手の数(ai/netpolicy.py の KEEP と同じ)

function vparts(key, deckLeft, extLeft) {
  const n = key.length;
  let na = 0, nhi = 0, nc = 0;
  for (const x of key) {
    const t = typ(x);
    if (t === 0) na++;
    if (t === 2) nc++;
    if (num(x) >= 7) nhi++;
  }
  if (!deckLeft) na = 0;
  if (!extLeft) nc = 0;
  const top2 = n >= 2 ? num(key[n - 1]) + num(key[n - 2]) : (n ? num(key[n - 1]) : 0);
  const best = bestAttackOf(key);
  return [n / 13, na, top2 / 20, best / 20, best ? 1 : 0, nhi / 3, nc, Math.max(0, n - 10) / 3];
}

function netState(g, me) {
  const pl = g.players[me], op = g.players[1 - me];
  return [pl.deck.length / 30, op.deck.length / 30, pl.life.length / 13, op.life.length / 13,
    g.ext.length / 9, pl.hand.length / 13, op.hand.length / 13, Math.min(g.turn, 40) / 40];
}

const clip5 = (x) => Math.max(-10, Math.min(10, x)) / 5;
const sortCodes = (a) => a.slice().sort((x, y) => x - y);

function attackFeatures(g, me, info) {
  const pl = g.players[me];
  const deckLeft = pl.deck.length, extLeft = g.ext.length;
  const st = netState(g, me);
  const before = vparts(sortCodes(pl.hand), deckLeft, extLeft);
  return info.map((it) => {
    let move, after;
    if (!it.atk) {
      move = [1, clip5(it.score), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      after = before;
    } else {
      const { v, c, a, cards } = it.atk;
      let nb = 0, nl = 0;
      for (const x of cards) { if (typ(x) === 1) nb++; if (typ(x) === 3) nl++; }
      move = [0, clip5(it.score), v / 20, cards.length / 3, a, nb, c, nl,
        it.dmg / 13, it.kill, it.force / 2, Math.min(a, deckLeft)];
      after = vparts(it.rest, Math.max(0, deckLeft - a), extLeft);
    }
    const delta = before.map((b, i) => b - after[i]);
    return st.concat(move, delta, [after[3], after[2], after[4]]);
  });
}

function defenseFeatures(g, me, info) {
  const pl = g.players[me];
  const atk = g.atk;
  const deckLeft = pl.deck.length, extLeft = g.ext.length;
  const life = pl.life.length;
  const key = sortCodes(pl.hand);
  const st = netState(g, me).concat([atk.value / 20, atk.c]);
  const before = vparts(key, deckLeft, extLeft);
  return info.map((it) => {
    const rest0 = removeCodes(key, it.used);
    const after = [0, 0, 0, 0, 0, 0, 0, 0];
    let dsum = 0, kills = 0;
    for (const d of it.dmgs) {
      const vp = vparts(sortCodes(rest0.concat(pl.life.slice(0, d))), deckLeft, extLeft);
      for (let i = 0; i < 8; i++) after[i] += vp[i];
      dsum += d;
      if (d >= life) kills++;
    }
    const k = it.dmgs.length;
    for (let i = 0; i < 8; i++) after[i] /= k;
    const dm = dsum / k;
    let dv = 0;
    for (const x of it.used) dv += num(x);
    const move = [it.act.ext ? 1 : 0, it.used.length / 2, dv / 20, dm / 13, Math.max(0, life - dm) / 13,
      kills / k, clip5(it.score)];
    const delta = before.map((b, i) => b - after[i]);
    return st.concat(move, delta, [after[3], after[2], after[4]]);
  });
}

function mlp(net, x) {
  const H = net.b1.length, F = x.length;
  const xs = new Array(F);
  for (let i = 0; i < F; i++) xs[i] = (x[i] - net.mu[i]) / net.sd[i];
  const h1 = new Array(H);
  for (let j = 0; j < H; j++) {
    let z = net.b1[j];
    for (let i = 0; i < F; i++) z += xs[i] * net.W1[i][j];
    h1[j] = z > 0 ? z : 0;
  }
  let out = net.b3[0];
  for (let j = 0; j < H; j++) {
    let z = net.b2[j];
    for (let i = 0; i < H; i++) z += h1[i] * net.W2[i][j];
    if (z > 0) out += z * net.w3[j];
  }
  return out;
}

export class NetStrategyAI extends StrategyAI {
  constructor(opts = {}) {
    super(opts);
    this.nets = opts.nets || NET;
  }

  ranked(env) {
    const d = env.pending.decision;
    if (d !== D_ATTACK && d !== D_DEFENSE) return super.ranked(env);
    let info = [];
    if (d === D_ATTACK) this.rankedAttacks(env, info);
    else this.rankedDefenses(env, info);
    // 補正をかけるのは base 上位 NET_KEEP 手だけ(学習データと同じ範囲・計算も軽い)。残りはその後ろに base 順
    let rest = [];
    if (info.length > NET_KEEP) {
      const order = info.map((_, i) => i).sort((a, b) => (info[b].score - info[a].score) || (a - b));
      rest = order.slice(NET_KEEP).map((i) => info[i].act);
      info = order.slice(0, NET_KEEP).sort((a, b) => a - b).map((i) => info[i]);
    }
    const X = d === D_ATTACK ? attackFeatures(env.g, env.pending.player, info)
      : defenseFeatures(env.g, env.pending.player, info);
    const net = this.nets[d === D_ATTACK ? "attack" : "defense"];
    const out = info.map((it, i) => ({
      s: Math.max(-BASE_CLIP, Math.min(BASE_CLIP, it.score)) + mlp(net, X[i]), i, act: it.act,
    }));
    out.sort((a, b) => (b.s - a.s) || (a.i - b.i));
    const lo = out[out.length - 1].s - 1;
    for (const act of rest) out.push({ s: lo, act });
    return out;
  }
}

// ------------------------------------------------------------------ //
// 先読みAI(ai/search.py の移植)
// ------------------------------------------------------------------ //
export class SearchAI {
  constructor({ nWorlds = 64, topK = 6, horizon = 60, timeLimit = null, z = 1.0, seed = null, net = true } = {}) {
    this.nWorlds = nWorlds;
    this.topK = topK;
    this.horizon = horizon;
    this.timeLimit = timeLimit; // 秒
    this.z = z;
    this.rng = makeRng(seed);
    // net=true なら、先読みの判断をまねて学習した補正ネット付きの戦略AIを使う
    const Policy = net ? NetStrategyAI : StrategyAI;
    this.policy = new Policy({ nSamples: 4, rng: this.rng });      // 試し打ち用(速さ優先)
    this.rootPolicy = new Policy({ nSamples: 16, rng: this.rng }); // 第一感(精度優先)
  }

  stallValue(env, me) {
    const g = env.g;
    const diff = g.players[me].life.length - g.players[1 - me].life.length;
    return 0.1 * Math.sign(diff);
  }

  rollout(env, me) {
    const start = env.g.turn;
    let passes = 0;
    while (!env.done) {
      if (env.g.turn - start > this.horizon) return this.stallValue(env, me);
      const a = this.policy.act(env);
      if (env.pending.decision === D_ATTACK) {
        const g = env.g;
        if (a.pass && !g.players[0].deck.length && !g.players[1].deck.length) {
          if (++passes >= 2) return this.stallValue(env, me); // 永遠に終わらない膠着
        } else passes = 0;
      }
      env.step(a);
    }
    if (env.g.drawn || env.g.winner == null) return 0;
    return env.g.winner === me ? 1 : -1;
  }

  act(env) {
    const me = env.pending.player;
    const ranked = this.rootPolicy.ranked(env);
    const cands = ranked.slice(0, this.topK).map((r) => r.act);
    if (env.pending.decision === D_ATTACK && !cands.some((a) => a.pass)) cands.push({ pass: true });
    if (cands.length <= 1 || env.pending.decision === D_PASSDRAW) return ranked[0].act;

    const t0 = Date.now();
    const worlds = [];
    const results = cands.map(() => []);
    let alive = cands.map((_, i) => i);
    let target = Math.max(4, Math.floor(this.nWorlds / 4));
    const mean = (r) => (r.length ? r.reduce((s, x) => s + x, 0) / r.length : 0);
    let outOfTime = false;
    for (;;) {
      while (worlds.length < target) worlds.push(env.determinize(me, this.rng));
      for (const i of alive) {
        for (let w = results[i].length; w < target; w++) {
          const e = worlds[w].clone();
          e.step(cands[i]);
          results[i].push(this.rollout(e, me));
        }
        if (this.timeLimit && (Date.now() - t0) / 1000 > this.timeLimit) { outOfTime = true; break; }
      }
      if (outOfTime || target >= this.nWorlds || alive.length === 1) break;
      if (alive.length > 2) {
        alive.sort((a, b) => mean(results[b]) - mean(results[a]));
        alive = alive.slice(0, Math.ceil(alive.length / 2));
      }
      target *= 2;
    }
    // 生き残った手どうしを共通の世界で比べる。同点なら第一感の順位を優先
    const n = Math.min(...alive.map((i) => results[i].length));
    let best = alive[0];
    let bestScore = -Infinity;
    for (const i of alive.slice().sort((a, b) => a - b)) {
      const s = n ? mean(results[i].slice(0, n)) : 0;
      if (s > bestScore) { bestScore = s; best = i; }
    }
    if (best === 0 || this.z <= 0) return cands[best];
    // 第一感(0番)を覆すのは、同じ世界での勝敗差がぶれ(標準誤差)より十分大きいときだけ
    const rb = results[best], rt = results[0];
    const m = Math.min(rb.length, rt.length);
    if (m < 4) return cands[0];
    const d = [];
    for (let i = 0; i < m; i++) d.push(rb[i] - rt[i]);
    const dm = mean(d);
    const sd = Math.sqrt(d.reduce((s, x) => s + (x - dm) ** 2, 0) / (m - 1));
    const se = sd / Math.sqrt(m);
    if (se === 0) return dm > 0 ? cands[best] : cands[0];
    return dm > this.z * se ? cands[best] : cands[0];
  }
}

// ------------------------------------------------------------------ //
// vs-ai.js 向けの入口: game.js の状態 → 指し手命令(Pythonサーバーの /ai-move と同じ形式)
// ------------------------------------------------------------------ //
const kindOf = (c) => ({ number: num(c), type: TYPES[typ(c)] });

export function toInstruction(env, act) {
  const d = env.pending.decision;
  const player = env.pending.player;
  if (d === D_ATTACK) {
    return act.pass ? { decision: "ATTACK", kind: "pass", player }
      : { decision: "ATTACK", kind: "attack", cards: act.cards.map(kindOf), player };
  }
  if (d === D_DEFENSE) {
    return act.ext ? { decision: "DEFENSE", kind: "external", player }
      : { decision: "DEFENSE", kind: "hand", cards: act.cards.map(kindOf), player };
  }
  if (d === D_DISCARD) return { decision: "DISCARD", kind: "discard", card: kindOf(act.card), player };
  return { decision: "PASSDRAW", kind: "passdraw", choiceIndex: act.idx, player };
}

export function chooseMove(game, options = {}) {
  const env = Env.fromGame(game);
  if (!env.pending) return { error: "game is already over or no decision pending" };
  const ai = new SearchAI(options);
  let act;
  try {
    act = ai.act(env);
  } catch (err) {
    act = ai.rootPolicy.act(env); // 非常時は先読みなしで指す
  }
  return toInstruction(env, act);
}
