// server_deepseek.js —— DeepSeek 版大脑转发层（可直接运行）
const express = require("express");
const cors = require("cors");
require("dotenv").config();
const { normHand, normBoard, clampTo } = require("./adapter");

// DeepSeek 在国内能直连，不需要代理。你真想走代理再放开下面两行。
const { ProxyAgent, setGlobalDispatcher } = require("undici");
if (process.env.HTTPS_PROXY) {
  setGlobalDispatcher(new ProxyAgent(process.env.HTTPS_PROXY));
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "200kb" }));

const PORT   = Number(process.env.PORT || 8788);
const MODEL  = process.env.MODEL || "deepseek-chat";
const DS_KEY = process.env.DEEPSEEK_API_KEY || "";
const DS_BASE = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, "");

// 给模型看的提示用 schema（不强校验）
const outputSchema = {
  action: "check/call/bet/raise/fold",
  size_chips: 0,
  size_type: "chips",
  rationale_brief: "",
  key_factors: [],
  risk_profile: "std/agg/passive/balanced"
};

// 健康检查
app.get("/", (_req, res) => res.send("Brain OK"));
app.get("/health", (_req, res) => res.json({ ok: true, model: MODEL }));

// 小工具：带超时与指数退避（429/5xx/408/网络错会重试）
function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }
async function fetchWithRetry(url, init, { retries=2, baseDelay=160, timeoutMs=12000 } = {}){
  for (let attempt=0; ; attempt++){
    const controller = new AbortController();
    const t = setTimeout(()=>controller.abort(), timeoutMs);
    try{
      const r = await fetch(url, { ...init, signal: controller.signal });
      clearTimeout(t);
      if (r.ok) return r;
      const retryable = [408,429,500,502,503,504].includes(r.status);
      if (!retryable || attempt >= retries) return r;

      let waitMs = baseDelay * Math.pow(2, attempt);
      const ra = r.headers.get("retry-after");
      if (ra && !Number.isNaN(Number(ra))) waitMs = Math.max(waitMs, Number(ra)*1000);
      await sleep(waitMs);
    }catch(err){
      clearTimeout(t);
      if (attempt >= retries) throw err;
      await sleep(baseDelay * Math.pow(2, attempt));
    }
  }
}

/** 核心路由：把前端 JSON 转给 DeepSeek，再做最小兜底裁剪 */
app.post("/api/brain/postflop", async (req, res) => {
  try {
    if (!req.body || typeof req.body !== "object") {
      return res.status(400).json({ error: "bad_body" });
    }

    console.log("=== 前端发来的请求体 ===");
    console.log(JSON.stringify(req.body, null, 2));

    // 解构与基本整形
    const body = req.body;
    let {
      blinds,
      street,
      heroPos,
      heroStack = 0,
      pot = 0,
      seats = {},
      actions = [],
      minRaiseTo = 0,
      maxAllowed = 0
    } = body;

    if (blinds && typeof blinds.sb === "string") blinds.sb = Number(blinds.sb);
    if (blinds && typeof blinds.bb === "string") blinds.bb = Number(blinds.bb);
    minRaiseTo = Number(minRaiseTo);
    maxAllowed = Number(maxAllowed);
    pot = Number(pot);

    // 标准化手牌与公共牌（兼容 *_raw）
    const rawHand = body.heroHand_raw != null ? String(body.heroHand_raw) : String(body.heroHand || "");
    const hand = normHand(rawHand);
    if (!hand) {
      return res.status(400).json({ error: "bad_hand", detail: "示例: \"/A *K\" 或 \"Ah Kd\"" });
    }
    const br = body.board_raw || {};
    const old = body.board || {};
    const boardStd = {
      flop:  normBoard(br.flop  || old.flop  || []),
      turn:  normBoard(br.turn  || old.turn  || []),
      river: normBoard(br.river || old.river || [])
    };

    // 校验
    const legalPos = new Set(["UTG","MP","CO","BTN","SB","BB"]);
    if (!["pre","flop","turn","river"].includes(String(street))) {
      return res.status(400).json({ error: "bad_street" });
    }
    if (!legalPos.has(String(heroPos))) {
      return res.status(400).json({ error: "bad_heroPos" });
    }
    if (!blinds || typeof blinds.bb !== "number" || Number.isNaN(blinds.bb)) {
      return res.status(400).json({ error: "bad_blinds" });
    }
    if (Number.isNaN(minRaiseTo) || Number.isNaN(maxAllowed)) {
      return res.status(400).json({ error: "bad_limits" });
    }

    console.log("[REQ]", { street, heroPos, rawHand, hand, blinds, pot, minRaiseTo, maxAllowed });

    // 约束与规则提示
    const system = [
      "You are a professional assistant for No-Limit Texas Hold'em, 6-max.",
      "You will always receive structured JSON with a field `request: advise_hero_action`.",
      "Your task: output ONLY a JSON object with fields {action, size_type, size_chips, rationale_brief, key_factors, risk_profile}.",
      "",
      "Hard rules:",
      "- Action must be chosen only from `allowed_actions`.",
      "- If is_allin_pot=true and maxAllowed < to_call, treat this as 'short-stack call commits all-in'.",
      "  In this case: action ∈ {call, fold}; if call, then size_chips = min(to_call, maxAllowed).",
      "- rationale_brief must be a short Chinese sentence (≤30 chars).",
      "- key_factors must be a list of short Chinese phrases.",
      "- Do NOT mention future streets when all-in. Base judgment on pot odds / ranges.",
      "- If suggesting bet/raise, size_chips must be within [minRaiseTo, maxAllowed].",
      "risk_profile can only be: std/agg/passive/balanced."
    ].join("\n");

    // 给模型的用户输入
    const userPayload = {
      request: "advise_hero_action",
      blinds, street, heroPos, heroStack, pot,
      board: boardStd, seats, actions,
      heroHand: hand,
      minRaiseTo, maxAllowed,
      need_json_schema: outputSchema
    };

    console.log("[PAYLOAD->LLM]", JSON.stringify(userPayload).slice(0, 400));

    // 调 DeepSeek（OpenAI 风格兼容）
    const rsp = await fetchWithRetry(`${DS_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${DS_KEY}`
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.1,
        max_tokens: 500,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user",   content: JSON.stringify(userPayload) }
        ]
      })
    });

    if (!rsp.ok) {
      const text = await rsp.text().catch(() => String(rsp.status));
      console.error("[LLM_FAIL]", rsp.status, text);
      return res.status(rsp.status === 429 ? 429 : 502).json({
        error: "llm_bad_status",
        status: rsp.status,
        detail: text.slice(0, 600)
      });
    }

    let data;
    try { data = await rsp.json(); }
    catch (e) {
      console.error("[LLM_JSON_ERR]", e);
      return res.status(502).json({ error: "llm_bad_json" });
    }

    // 解析 DeepSeek 返回（content 里就是 JSON 字符串）
    const content = data?.choices?.[0]?.message?.content || "";
    let parsed;
    try { parsed = typeof content === "string" ? JSON.parse(content) : content; }
    catch { parsed = {}; }

// 计算当前街的最高“加到 a”
const stNow = String(body.street || "");
const acts  = Array.isArray(body.actions) ? body.actions : [];
const aTop  = Math.max(0, ...acts
  .filter(x => x && x.street === stNow && x.type === "to")
  .map(x => Number(x.to) || 0)
);

// 前端传来的 minRaiseTo 可能是老算法，这里兜底成“翻倍到”
const effMin = (aTop === 0) ? (Number(minRaiseTo) || 1)
                            : Math.max(Number(minRaiseTo) || 0, 2 * aTop);

// …然后在夹紧时用 effMin
if (parsed && (parsed.action === "bet" || parsed.action === "raise")) {
  parsed.size_type  = "chips";
  parsed.size_chips = clampTo(parsed.size_chips, effMin, maxAllowed);
}


    // 兜底裁剪
    let action = String(parsed.action || "").toLowerCase();
    let size   = Number(parsed.size_chips || 0);
    const allowed = new Set(["check","call","bet","raise","fold","jam"]);
    if (!allowed.has(action)) action = "fold";
    size = clampTo(size, minRaiseTo, maxAllowed);

    const out = {
      action,
      size_chips: size,
      size_type: parsed.size_type || "chips",
      rationale_brief: parsed.rationale_brief || "",
      key_factors: Array.isArray(parsed.key_factors) ? parsed.key_factors.slice(0, 8) : [],
      risk_profile: parsed.risk_profile || "std"
    };

    return res.json(out);
  } catch (err) {
    console.error("[CRASH]", err);
    return res.status(500).json({ error: "server_crash", detail: String(err && err.stack || err) });
  }
});

app.listen(PORT, () => {
  console.log(`brain server on :${PORT}`);
});
