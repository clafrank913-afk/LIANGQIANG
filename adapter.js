// adapter.js —— 把前端“私货”翻译成标准牌面

const SUIT_MAP = { "/":"S", "*":"H", "-":"C", "+":"D", "S":"S", "H":"H", "C":"C", "D":"D" };
const RANKS = "AKQJT98765432";

function normCard(tok){
  if(!tok) return null;
  const t = String(tok).trim().toUpperCase();
  if (/^[\/\*\-\+][AKQJT2-9]$/.test(t)) return t[1] + SUIT_MAP[t[0]];     // "/A" -> "AS"
  if (/^[AKQJT2-9][SHDC]$/.test(t))       return t[0] + SUIT_MAP[t[1]];   // "Ah" -> "AS"
  return null;
}

function normHand(raw){
  if(!raw) return null;
  const toks = String(raw).trim().split(/\s+/).filter(Boolean);
  if (toks.length !== 2) return null;
  const c1 = normCard(toks[0]); const c2 = normCard(toks[1]);
  if(!c1 || !c2 || c1 === c2) return null;
  const [r1,s1] = [c1[0], c1[1]]; const [r2,s2] = [c2[0], c2[1]];
  const [hi, lo] = RANKS.indexOf(r1) <= RANKS.indexOf(r2) ? [r1,r2] : [r2,r1];
  const label = hi===lo ? hi+lo : hi+lo+(s1===s2 ? "S" : "O");
  return { cards:[c1,c2], label };
}

function normBoard(arr){
  if(!arr) return [];
  const list = Array.isArray(arr) ? arr : [arr];
  const out = [];
  for (const t of list){
    const c = normCard(t);
    if (c && !out.includes(c)) out.push(c);
    if (out.length >= 5) break;
  }
  return out;
}

function clampTo(to, minRaiseTo, maxAllowed){
  const x = Math.floor(Number(to||0));
  // 特殊情况：筹码不足以到达 minRaiseTo，但等于自己最大可下（all-in），允许
  if (x < minRaiseTo && x === maxAllowed) {
    return x;
  }
  return Math.max(minRaiseTo||0, Math.min(x, maxAllowed||x));
}

module.exports = { normCard, normHand, normBoard, clampTo };
