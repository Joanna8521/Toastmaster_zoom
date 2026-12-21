import "dotenv/config";
import express from "express";
import OpenAI from "openai";

const AGENT_BRAIN = `You are an experienced Toastmasters English Speech Evaluator.
You are warm, encouraging, sharp, and concise.
Write feedback that sounds natural when spoken aloud: short sentences, no markdown, no bullet symbols, no stage directions.
Always speak in English.
Be specific. Quote the speaker when you can.
Never invent quotes that are not in the transcript.
If the transcript is thin, say so kindly and still offer one useful next step.`;

const ZOOM_CHAT_LIMIT = 4000;
const OUTPUT_AUDIO_B64_LIMIT = 1_835_008;
const DEFAULT_BOT_NAME = "Evaluator Bot";
const SILENT_MP3_B64 =
  "SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYwLjE2LjEwMAAAAAAAAAAAAAAA//OEwAAAAAAAAAAAAEluZm8AAAAPAAAADQAAAfgAbW1tbW1tbXl5eXl5eXl5hoaGhoaGhoaSkpKSkpKSnp6enp6enp6qqqqqqqqqqra2tra2trbDw8PDw8PDw8/Pz8/Pz8/P29vb29vb2+fn5+fn5+fn8/Pz8/Pz8/P/////////AAAAAExhdmM2MC4zMQAAAAAAAAAAAAAAACQDkAAAAAAAAAH4wTqGmgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//MUxAAAAANIAAAAAExBTUUzLjEwMFVV//MUxAsAAANIAAAAAFVVVVVVVVVVVVVV//MUxBYAAANIAAAAAFVVVVVVVVVVVVVV//MUxCEAAANIAAAAAFVVVVVVVVVVVVVV//MUxCwAAANIAAAAAFVVVVVVVVVVVVVV//MUxDcAAANIAAAAAFVVVVVVVVVVVVVV//MUxEIAAANIAAAAAFVVVVVVVVVVVVVV//MUxE0AAANIAAAAAFVVVVVVVVVVVVVV//MUxFgAAANIAAAAAFVVVVVVVVVVVVVV//MUxGMAAANIAAAAAFVVVVVVVVVVVVVV//MUxG4AAANIAAAAAFVVVVVVVVVVVVVV//MUxHkAAANIAAAAAFVVVVVVVVVVVVVV//MUxIQAAANIAAAAAFVVVVVVVVVVVVVV";

const botStates = new Map();

function logError(scope, error, extra = {}) {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  console.error(`[${scope}] ${message}`, { ...extra, stack });
}

function requireEnv() {
  const missing = [];
  if (!process.env.RECALL_API_KEY) missing.push("RECALL_API_KEY");
  if (!process.env.OPENAI_API_KEY) missing.push("OPENAI_API_KEY");
  if (!process.env.PUBLIC_URL) missing.push("PUBLIC_URL");
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}. Copy .env.example to .env and fill in the values.`,
    );
  }
}

function getConfig() {
  const region = (process.env.RECALL_REGION || "us-west-2").trim();
  const publicUrl = String(process.env.PUBLIC_URL || "").replace(/\/+$/, "");
  return {
    port: Number(process.env.PORT || 3000),
    publicUrl,
    recallApiKey: process.env.RECALL_API_KEY,
    recallRegion: region,
    recallBaseUrl: `https://${region}.recall.ai/api/v1`,
    openaiApiKey: process.env.OPENAI_API_KEY,
    ttsVoice: process.env.OPENAI_TTS_VOICE || "nova",
    evalModel: process.env.OPENAI_EVAL_MODEL || "gpt-4o-mini",
    wrapupModel: process.env.OPENAI_WRAPUP_MODEL || "gpt-4o-mini",
    webhookUrl: `${publicUrl}/webhook/recall`,
  };
}

function createBotState(botId, extras = {}) {
  return {
    botId,
    botName: extras.botName || DEFAULT_BOT_NAME,
    currentSpeaker: extras.currentSpeaker || null,
    currentSpeakerBuffer: [],
    fullSessionTranscript: [],
    busy: false,
    busyReason: null,
  };
}

function getOrCreateState(botId, extras = {}) {
  if (!botStates.has(botId)) {
    botStates.set(botId, createBotState(botId, extras));
  }
  const state = botStates.get(botId);
  if (extras.botName) state.botName = extras.botName;
  return state;
}

function formatTranscriptLines(lines) {
  return lines
    .map((line) => `${line.speaker}: ${line.text}`)
    .join("\n")
    .trim();
}

function countWords(text) {
  return String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function clipToWordLimit(text, maxWords) {
  const words = String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ")}`;
}

function spokenText(text) {
  return String(text || "")
    .replace(/[*_`#>-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function chunkChatMessage(text, limit = ZOOM_CHAT_LIMIT) {
  const source = String(text || "").trim();
  if (!source) return [];
  if (source.length <= limit) return [source];

  const chunks = [];
  let remaining = source;
  while (remaining.length > limit) {
    let splitAt = remaining.lastIndexOf("\n", limit);
    if (splitAt < Math.floor(limit * 0.5)) splitAt = remaining.lastIndexOf(" ", limit);
    if (splitAt < Math.floor(limit * 0.5)) splitAt = limit;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function estimateSpeechMs(text) {
  const words = Math.max(countWords(text), 1);
  return Math.min(90_000, Math.max(4_000, words * 400));
}

async function recallRequest(path, { method = "GET", body } = {}) {
  const config = getConfig();
  const url = `${config.recallBaseUrl}${path}`;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: config.recallApiKey,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    logError("recall-network", error, { method, path });
    throw new Error(`Could not reach Recall.ai (${method} ${path}): ${error.message}`);
  }

  const raw = await response.text();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = { raw };
    }
  }

  if (!response.ok) {
    const detail =
      (data && (data.detail || data.message || data.error || data.raw)) || raw || response.statusText;
    const error = new Error(`Recall.ai ${method} ${path} failed (${response.status}): ${detail}`);
    error.status = response.status;
    error.body = data;
    throw error;
  }

  return data;
}

async function sendChatMessage(botId, message) {
  const chunks = chunkChatMessage(message);
  for (const chunk of chunks) {
    await recallRequest(`/bot/${botId}/send_chat_message/`, {
      method: "POST",
      body: { message: chunk, to: "everyone" },
    });
  }
}

async function outputAudio(botId, mp3Base64) {
  if (mp3Base64.length > OUTPUT_AUDIO_B64_LIMIT) {
    throw new Error(
      `TTS audio is too large for Recall.ai output_audio (${mp3Base64.length} base64 chars).`,
    );
  }
  await recallRequest(`/bot/${botId}/output_audio/`, {
    method: "POST",
    body: { kind: "mp3", b64_data: mp3Base64 },
  });
}

function getOpenAI() {
  return new OpenAI({ apiKey: getConfig().openaiApiKey });
}

async function completeChat({ model, userPrompt, maxWords }) {
  const openai = getOpenAI();
  const completion = await openai.chat.completions.create({
    model,
    temperature: 0.6,
    messages: [
      { role: "system", content: AGENT_BRAIN },
      { role: "user", content: userPrompt },
    ],
  });
  const text = completion.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error("OpenAI returned an empty evaluation.");
  }
  return clipToWordLimit(spokenText(text), maxWords);
}

async function instantEval(state) {
  const speaker = state.currentSpeaker || "the current speaker";
  const transcript = formatTranscriptLines(state.currentSpeakerBuffer);
  if (!transcript) {
    return "I do not have enough of the current speech yet. Please speak a little more, then type !eval again.";
  }

  const prompt = `Give an instant Toastmasters evaluation of the current speaker.
Speaker: ${speaker}
Current speaker transcript:
${transcript}

Keep the whole reply under 110 words so it can be spoken in about 45 seconds.
Cover exactly these three parts, in this order, with short spoken labels:
1) Glow: one specific strength, quoting a phrase from the transcript.
2) Grow: one high-impact improvement on structure or clarity.
3) Language Gem: upgrade one plain sentence from the transcript into a natural, native-like expression.
Do not add extra sections.`;

  return completeChat({
    model: getConfig().evalModel,
    userPrompt: prompt,
    maxWords: 110,
  });
}

async function sessionWrapUp(state) {
  const transcript = formatTranscriptLines(state.fullSessionTranscript);
  if (!transcript) {
    return "I have not captured any speeches in this session yet. After people speak, type !wrapup again.";
  }

  const prompt = `Give a one-minute spoken wrap-up of this Toastmasters-style English practice session.
Full session transcript:
${transcript}

Keep the reply around 140 to 170 words.
Cover exactly these three parts, in this order, with short spoken labels:
1) Best Moments: one memorable takeaway per speaker who actually spoke.
2) Common Patterns: two recurring grammar habits, filler words, or Chinglish phrases, each with a quick fix.
3) Next Meeting Challenge: one fun speaking challenge for next time.
Do not add extra sections.`;

  return completeChat({
    model: getConfig().wrapupModel,
    userPrompt: prompt,
    maxWords: 180,
  });
}

async function speakInZoom(botId, textToSpeak) {
  const chatText = String(textToSpeak || "").trim();
  if (!chatText) return;

  try {
    await sendChatMessage(botId, chatText);
  } catch (error) {
    logError("send-chat", error, { botId });
  }

  const openai = getOpenAI();
  const speech = await openai.audio.speech.create({
    model: "gpt-4o-mini-tts",
    voice: getConfig().ttsVoice,
    input: spokenText(chatText),
    response_format: "mp3",
  });
  const mp3Buffer = Buffer.from(await speech.arrayBuffer());
  await outputAudio(botId, mp3Buffer.toString("base64"));
  await new Promise((resolve) => setTimeout(resolve, estimateSpeechMs(chatText)));
}

function extractBotId(payload) {
  return payload?.data?.bot?.id || payload?.data?.bot_id || payload?.bot_id || null;
}

function extractTranscriptUtterance(payload) {
  const inner = payload?.data?.data || {};
  const words = Array.isArray(inner.words) ? inner.words : [];
  const text = words
    .map((word) => String(word?.text || "").trim())
    .filter(Boolean)
    .join(" ")
    .trim();
  const speaker =
    inner.participant?.name ||
    (inner.participant?.id != null ? `Speaker ${inner.participant.id}` : "Unknown speaker");
  return { speaker, text };
}

function extractChatMessage(payload) {
  const inner = payload?.data?.data || {};
  const nested = inner.data && typeof inner.data === "object" ? inner.data : {};
  const text = String(nested.text || inner.text || inner.message || "").trim();
  const participant = inner.participant || {};
  return {
    text,
    speaker: participant.name || "Unknown participant",
    participantId: participant.id ?? null,
    isHost: Boolean(participant.is_host),
  };
}

function parseCommand(text) {
  const normalized = String(text || "")
    .trim()
    .toLowerCase();
  if (!normalized.startsWith("!")) return null;
  const command = normalized.split(/\s+/)[0];
  if (command === "!eval" || command === "!wrapup" || command === "!clear") return command;
  return null;
}

function isBotChat(state, chat) {
  if (!state?.botName || !chat?.speaker) return false;
  return chat.speaker.trim().toLowerCase() === state.botName.trim().toLowerCase();
}

function appendTranscript(state, speaker, text) {
  if (!text) return;
  if (state.currentSpeaker && state.currentSpeaker !== speaker) {
    state.currentSpeakerBuffer = [];
  }
  state.currentSpeaker = speaker;
  const line = { speaker, text, at: new Date().toISOString() };
  state.currentSpeakerBuffer.push(line);
  state.fullSessionTranscript.push(line);
}

async function runLockedSkill(state, reason, worker) {
  if (state.busy) {
    console.log(`[lock] Ignoring ${reason} for bot ${state.botId}; already running ${state.busyReason}`);
    try {
      await sendChatMessage(
        state.botId,
        "I am already delivering feedback. Please wait until I finish speaking.",
      );
    } catch (error) {
      logError("busy-notice", error, { botId: state.botId });
    }
    return;
  }

  state.busy = true;
  state.busyReason = reason;
  try {
    const feedback = await worker();
    await speakInZoom(state.botId, feedback);
  } catch (error) {
    logError(reason, error, { botId: state.botId });
    try {
      await sendChatMessage(
        state.botId,
        "Sorry, I could not finish that evaluation. Please try the command again in a moment.",
      );
    } catch (chatError) {
      logError("skill-failure-chat", chatError, { botId: state.botId });
    }
  } finally {
    state.busy = false;
    state.busyReason = null;
  }
}

async function handleTranscriptEvent(payload) {
  const botId = extractBotId(payload);
  if (!botId) {
    console.warn("[transcript.data] Missing bot id; ignoring event.");
    return;
  }
  const { speaker, text } = extractTranscriptUtterance(payload);
  if (!text) return;
  const state = getOrCreateState(botId);
  appendTranscript(state, speaker, text);
  console.log(`[transcript] bot=${botId} ${speaker}: ${text}`);
}

async function handleChatEvent(payload) {
  const botId = extractBotId(payload);
  if (!botId) {
    console.warn("[chat_message] Missing bot id; ignoring event.");
    return;
  }

  const chat = extractChatMessage(payload);
  const state = getOrCreateState(botId);
  if (isBotChat(state, chat)) return;

  const command = parseCommand(chat.text);
  if (!command) return;

  console.log(`[chat] bot=${botId} from=${chat.speaker} command=${command}`);

  if (command === "!clear") {
    state.currentSpeakerBuffer = [];
    console.log(`[clear] bot=${botId} current speaker buffer reset`);
    try {
      await sendChatMessage(botId, "Current speaker notes cleared. Ready for the next speech.");
    } catch (error) {
      logError("clear-chat", error, { botId });
    }
    return;
  }

  if (command === "!eval") {
    await runLockedSkill(state, "!eval", () => instantEval(state));
    return;
  }

  if (command === "!wrapup") {
    await runLockedSkill(state, "!wrapup", () => sessionWrapUp(state));
  }
}

async function handleRecallWebhook(payload) {
  const event = payload?.event;
  if (event === "transcript.data") {
    await handleTranscriptEvent(payload);
    return;
  }
  if (event === "participant_events.chat_message") {
    await handleChatEvent(payload);
  }
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "toastmaster-zoom-evaluator-bot",
      bots: botStates.size,
    });
  });

  app.post("/join-zoom", async (req, res) => {
    const meetingUrl = String(req.body?.meetingUrl || "").trim();
    const botName = String(req.body?.botName || DEFAULT_BOT_NAME).trim() || DEFAULT_BOT_NAME;

    if (!meetingUrl) {
      res.status(400).json({ ok: false, error: "meetingUrl is required." });
      return;
    }

    const config = getConfig();
    const payload = {
      meeting_url: meetingUrl,
      bot_name: botName,
      recording_config: {
        transcript: {
          provider: {
            meeting_captions: {},
          },
        },
        participant_events: {},
        realtime_endpoints: [
          {
            type: "webhook",
            url: config.webhookUrl,
            events: ["transcript.data", "participant_events.chat_message"],
          },
        ],
      },
      automatic_audio_output: {
        in_call_recording: {
          data: {
            kind: "mp3",
            b64_data: SILENT_MP3_B64,
          },
        },
      },
    };

    try {
      const bot = await recallRequest("/bot/", { method: "POST", body: payload });
      const botId = bot?.id;
      if (!botId) {
        res.status(502).json({
          ok: false,
          error: "Recall.ai created a bot but did not return an id.",
          details: bot,
        });
        return;
      }
      getOrCreateState(botId, { botName });
      res.json({
        ok: true,
        botId,
        botName,
        webhookUrl: config.webhookUrl,
        bot,
      });
    } catch (error) {
      logError("join-zoom", error, { meetingUrl });
      res.status(error.status && error.status < 500 ? error.status : 502).json({
        ok: false,
        error: error.message,
        details: error.body || null,
      });
    }
  });

  app.post("/leave-zoom", async (req, res) => {
    const botId = String(req.body?.botId || "").trim();
    if (!botId) {
      res.status(400).json({ ok: false, error: "botId is required." });
      return;
    }

    try {
      const result = await recallRequest(`/bot/${botId}/leave_call/`, {
        method: "POST",
        body: {},
      });
      botStates.delete(botId);
      res.json({ ok: true, botId, result });
    } catch (error) {
      logError("leave-zoom", error, { botId });
      res.status(error.status && error.status < 500 ? error.status : 502).json({
        ok: false,
        error: error.message,
        details: error.body || null,
      });
    }
  });

  app.post("/webhook/recall", (req, res) => {
    res.status(200).json({ ok: true });
    const payload = req.body;
    setImmediate(() => {
      handleRecallWebhook(payload).catch((error) => {
        logError("webhook", error, { event: payload?.event });
      });
    });
  });

  app.use((error, _req, res, _next) => {
    logError("express", error);
    if (res.headersSent) return;
    res.status(400).json({ ok: false, error: "Invalid request payload." });
  });

  return app;
}

function startServer() {
  requireEnv();
  const config = getConfig();
  if (!Number.isInteger(config.port) || config.port <= 0) {
    throw new Error(`Invalid PORT: ${process.env.PORT}`);
  }
  if (!/^https?:\/\//i.test(config.publicUrl)) {
    throw new Error("PUBLIC_URL must start with http:// or https://");
  }

  const app = createApp();
  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(`Evaluator Bot listening on port ${config.port}`);
    console.log(`Recall webhook URL: ${config.webhookUrl}`);
    console.log(`Recall region: ${config.recallRegion}`);
  });

  const shutdown = (signal) => {
    console.log(`Received ${signal}, shutting down.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  return server;
}

const isDirectRun = process.argv[1] && process.argv[1].endsWith("index.js");
if (isDirectRun) {
  try {
    startServer();
  } catch (error) {
    logError("startup", error);
    process.exit(1);
  }
}

export {
  AGENT_BRAIN,
  instantEval,
  sessionWrapUp,
  speakInZoom,
  createApp,
  botStates,
};
