// AIの思考を画面の裏(Web Worker)で行い、考えている間も画面が固まらないようにする。
import { chooseMove } from "./ai-engine.js";

self.onmessage = (event) => {
  const { id, state, options } = event.data;
  let instr;
  try {
    instr = chooseMove(state, options || {});
  } catch (err) {
    instr = { error: String((err && err.message) || err) };
  }
  self.postMessage({ id, instr });
};
