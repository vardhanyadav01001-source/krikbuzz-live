# Krikbuzz Live

Krikbuzz Live is a mobile-first T20 match centre with a simulated Mumbai Meteors vs Delhi Falcons fixture. New deliveries arrive every 2.8 seconds and each game rolls into the next.

## Run locally

1. Install Node.js 24 or newer.
2. Run `npm ci`.
3. Copy `.env.example` to `.env` if you want to configure AI or an admin.
4. Run `npm start` and open http://localhost:3000.
5. Run `npm test` for cricket rules, API, AI provider integration with a local stub, persistence, and WebSocket load and replay tests.

Use the signup form to create a fan, for example `fan@example.test` with a password of at least eight characters. To test admin actions, set `ADMIN_EMAIL=admin@example.test` and supply your own `ADMIN_PASSWORD` of 12–128 characters before first startup. Use distinct emails for fan and admin. The admin password is hashed on first creation. The integration tests create their own accounts in an isolated temporary database.

Set `AI_BASE_URL`, `AI_API_KEY` and `AI_MODEL` for an OpenAI-compatible text provider. The default base URL is OpenRouter. Check that the model supports the chat-completions route. Without credentials, the app uses deterministic commentary, match Q&A and a local abuse filter. When a configured moderation provider fails, chat reports HTTP 503 and the message is discarded. Provider credentials belong in server environment variables.

## API

| Method | Path | Access and payload |
| --- | --- | --- |
| GET | /api/health | Public. Returns `{"status":"ok"}` |
| POST | /api/auth/signup | Public. `{email,password,name}` |
| POST | /api/auth/login | Public. `{email,password}` |
| GET | /api/matches | Public. Returns the demo match |
| GET | /api/matches/demo/balls?since=0 | Public. Returns all deliveries after the requested sequence |
| POST | /api/matches/demo/predictions | Fan Bearer token. `{innings,over,bucket}`. Overs are one-indexed. The browser also sends `game` to prevent a stale form crossing a match rollover |
| GET | /api/matches/demo/leaderboard | Public. Returns scored predictions aggregated per fan |
| POST | /api/matches/demo/chat | Bearer token. `{text}` |
| POST | /api/matches/demo/ask | Public. `{question}` |
| POST | /api/matches/demo/simulate | Admin Bearer token. Empty object for a random delivery or `{outcome:"wide"}` for a deterministic test delivery |

Connect to `/ws?matchId=demo&since=<lastSeq>` for ordered delivery replay followed by live events. Each delivery has `type: "ball"` and an integer `seq`. The socket also sends `sync`, `commentary`, `leaderboard`, `chat` and `summary` events.

## Feature status

- Sequenced T20 simulation, legal-ball scoring, scorecard, WebSocket replay and fan-out, prediction locking and scoring, chat, AI integration and innings highlights.
- Installable web app with an offline copy of the last opened scorecard. Voice input uses browser speech recognition where supported. Wicket notifications require browser permission and an open match page receiving deliveries.
- SQLite and WebSockets run on a single instance. Redis fan-out and background Web Push are future work.

## Hosting

Deploy the Dockerfile to an always-on container host with HTTPS and WebSocket upgrades enabled. Run one replica and mount persistent storage at `/app/data` writable by the container's Node user. Set the AI and admin environment variables on the host. Keep the service awake for the judging period. Check `/api/health`, then open the match in an incognito session and confirm the score moves and a WebSocket upgrades successfully.

## AI usage log

- Codex assisted with application design, implementation, tests and documentation.
- Runtime model calls select an approved commentary line from delivery facts, classify a match question before a database-backed answer, moderate a chat message, and order three verified innings highlights. See [ARCHITECTURE.md](ARCHITECTURE.md) for the data flow.

## Submission description

Krikbuzz Live is a real-time T20 match centre with ball-by-ball scoring, over predictions, fan chat and match Q&A.
Node.js, SQLite and WebSockets power the simulator and ordered replay. An LLM handles commentary selection, question classification and moderation.
Next I would add a shared event stream for multi-instance fan-out and background wicket push.
