# Toastmasters Zoom AI 英語演講評審 Bot

這是一個會加入 Zoom 會議的英語演講評審機器人。它透過 Recall.ai 進場、讀取即時英文字幕、聽 Zoom 聊天室指令，並用 OpenAI 產生評語。評語會貼到 Zoom 聊天室，同時用語音在會議中播出。

架構是 **1 個 Agent + 2 個 Skills**：

- **Agent**：有經驗的 Toastmasters 英語演講評審，語氣溫暖、鼓勵、精準、簡短。
- **Skill `!eval`**：針對目前講者做約 45 秒即時評語（Glow / Grow / Language Gem）。
- **Skill `!wrapup`**：針對整場會議做約 1 分鐘總結（Best Moments / Common Patterns / Next Meeting Challenge）。

---

## 事前準備

請先準備好：

1. **Node.js 18 或更新版本**
2. **Recall.ai 帳號與 API Key**
   - 到 Recall.ai Dashboard 建立 workspace 與 API Key
   - 記下你的區域：`us-west-2`、`us-east-1`、`eu-central-1` 或 `ap-northeast-1`
3. **OpenAI API Key**
   - 需能使用文字模型（例如 `gpt-4o-mini`）以及 TTS 模型 `gpt-4o-mini-tts`
4. **ngrok**
   - Recall.ai 必須能從網際網路打到你的 webhook
   - 本機開發請用 ngrok 把公開 HTTPS 網址轉到本機埠號
5. **一場你能主持的 Zoom 會議**
   - 需要能承認 Bot 入場
   - 需要開啟 **Live Transcript（英文字幕）**

---

## 安裝

```bash
npm install
cp .env.example .env
```

編輯 `.env`：

| 變數 | 說明 |
| --- | --- |
| `PORT` | 本機埠號，預設 `3000` |
| `PUBLIC_URL` | ngrok 公開網址，例如 `https://xxxx.ngrok-free.app`，不要加結尾 `/` |
| `RECALL_API_KEY` | Recall.ai API Key。呼叫 API 時直接放原始金鑰，不要加 `Bearer` |
| `RECALL_REGION` | 與 Recall workspace 相同的區域 |
| `OPENAI_API_KEY` | OpenAI API Key |
| `OPENAI_TTS_VOICE` | TTS 聲音，預設 `nova` |
| `OPENAI_EVAL_MODEL` | `!eval` 使用的模型 |
| `OPENAI_WRAPUP_MODEL` | `!wrapup` 使用的模型 |

---

## 開會當天操作流程

### 1. 啟動 ngrok

假設服務跑在 `3000`：

```bash
ngrok http 3000
```

把畫面上的 HTTPS 網址填進 `.env` 的 `PUBLIC_URL`。若你中途重開 ngrok 且網址改變，請更新 `.env` 後重啟 Bot，再重新 `/join-zoom`。

### 2. 啟動 Bot 伺服器

```bash
npm start
```

開發時可用：

```bash
npm run dev
```

確認健康檢查：

```bash
curl http://localhost:3000/health
```

應看到 `"ok": true`。

### 3. 開啟 Zoom Live Transcript（英文）

Bot 使用 Recall.ai 的 `meeting_captions`，也就是會議平台自己的即時字幕。請在 Zoom 會議中：

1. 由主持人或共同主持人開啟 **Live Transcript / 即時字幕**
2. 說話語言選 **English**
3. 確認字幕開始出現後，再請大家正式演講

若沒開英文字幕，Bot 仍可進場，但收不到 `transcript.data`，`!eval` / `!wrapup` 會沒有內容可評。

### 4. 讓 Bot 加入會議

把下面的 Zoom 連結換成你的會議網址：

```bash
curl -X POST http://localhost:3000/join-zoom \
  -H "Content-Type: application/json" \
  -d '{"meetingUrl":"https://zoom.us/j/1234567890?pwd=xxxx","botName":"Evaluator Bot"}'
```

成功時會回傳 `botId`。請把它記下來，離場時會用到。

接著到 Zoom：

1. 承認 Bot 入場（若有等候室）
2. 確認與會者列表出現 `Evaluator Bot`
3. 確認聊天室可用

Bot 建立時會帶入一段極短的靜音 MP3，用來開啟 Recall.ai 的 `output_audio` 語音輸出能力。

### 5. 在 Zoom 聊天室下指令

請用**公開聊天**輸入：

| 指令 | 作用 |
| --- | --- |
| `!eval` | 評目前這位講者剛剛說的內容。評語會貼到聊天室，並用語音播出。 |
| `!wrapup` | 總結整場已記錄的發言。 |
| `!clear` | 清空「目前講者」暫存字幕，準備下一位。整場逐字稿仍會保留給 `!wrapup`。 |

建議流程：

1. 講者開始前，可先輸入 `!clear`
2. 講者說完後，輸入 `!eval`
3. 全部講完後，輸入 `!wrapup`

若 Bot 正在播評語，重複的 `!eval` / `!wrapup` 會被鎖住，避免語音重疊。

### 6. 會議結束，讓 Bot 離場

```bash
curl -X POST http://localhost:3000/leave-zoom \
  -H "Content-Type: application/json" \
  -d '{"botId":"YOUR_BOT_ID"}'
```

---

## API 一覽

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| `GET` | `/health` | 健康檢查 |
| `POST` | `/join-zoom` | 建立 Recall.ai Bot 並加入 Zoom。Body：`{ "meetingUrl", "botName?" }` |
| `POST` | `/leave-zoom` | 讓 Bot 離開會議。Body：`{ "botId" }` |
| `POST` | `/webhook/recall` | 接收 Recall.ai 即時事件：`transcript.data`、`participant_events.chat_message` |

Webhook 會立刻回 `200`，評語產生與語音播放在背景進行，避免 Recall.ai 因逾時重送。

---

## 常見問題

**Bot 進得了會議，但沒有字幕？**  
確認 Zoom Live Transcript 已開啟且語言為 English，並確認 `.env` 的 `PUBLIC_URL` 是目前有效的 ngrok 網址。Bot 建立時會把 webhook 設成 `{PUBLIC_URL}/webhook/recall`。

**聊天指令沒反應？**  
請用會議公開聊天輸入完整指令，例如 `!eval`。也請確認伺服器日誌有收到 `participant_events.chat_message`。

**有文字評語但沒有聲音？**  
確認 OpenAI TTS 可用，且 Bot 是由本服務的 `/join-zoom` 建立。語音輸出需要建立 Bot 時設定 `automatic_audio_output`。

**Recall.ai 回 401？**  
檢查 `RECALL_API_KEY`、`RECALL_REGION`，以及 Authorization 是否誤加了 `Bearer`。

**ngrok 免費方案出現瀏覽器警告頁？**  
Recall.ai webhook 通常仍可送達。若事件沒進來，改用固定網域或確認 `PUBLIC_URL` 沒有多餘路徑。

---

## 開發檢查

```bash
npm run check
```

這會執行 `node --check index.js`，確認語法正確。
