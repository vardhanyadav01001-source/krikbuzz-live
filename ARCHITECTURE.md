# Architecture

```mermaid
flowchart LR
    Browser -->|HTTP JSON| API
    Browser <-->|WebSocket replay and live events| Hub
    Simulator -->|One delivery every 2.8 seconds| Writer
    API --> Writer
    API --> SQLite
    Writer -->|Atomic ball and prediction settlement| SQLite
    Writer -->|After commit| Hub
    Writer -->|Asynchronous delivery facts| AI
    API -->|Question intent and moderation| AI
    AI -->|Validated output| API
    AI -->|Commentary and highlights| SQLite
    AI -->|Enrichment events| Hub
```

## Data and ordering

- `users` holds an scrypt password hash and a server-assigned role. `sessions` holds hashed opaque bearer credentials and their expiration.
- `balls` is an append-only sequence across games. Each ball stores the aggregate score, game, innings and batter figures as well as delivery facts. Wides and no-balls add an extra without advancing the legal ball count. An innings ends after 120 legal balls, ten wickets or a successful chase.
- `predictions` uniquely keys a fan's choice by game, innings and over. A fan can call the next over during the current over. The write transaction compares the requested over with the current open window. The first delivery closes it even if that delivery is illegal. A legal sixth ball, or an early innings end, settles the over in the ball transaction. Predictions for overs that never start are removed.
- `chat` holds approved messages. `chat_attempts` enforces the rolling send limit before calling the moderation provider. `summaries` stores three factual highlights for each completed innings.

The socket replays rows ordered by sequence in bounded batches. It yields between batches so the writer can continue and catches up to the moving end. The final batch, snapshot and registration run in the same event-loop turn. This keeps the transition to the live stream ordered and gap-free in a single process. The client tracks its last applied sequence and reconnects with the cursor. The final snapshot refreshes ancillary state such as chat and commentary that may have arrived while the fan was offline. Slow sockets can be disconnected and resume using their cursor.

HTTP replay captures the highest sequence at request start and streams the same JSON response shape in bounded batches. It yields to live requests between batches and respects socket backpressure while sending the result.

## Grounding

The score engine computes every number. The commentary prompt receives the current delivery and a vocabulary of phrases the model can combine into a full line. The server validates the returned text against the delivery's facts and uses a deterministic line when validation fails. Commentary and innings highlights arrive after the committed ball and can lag the scoreboard. For questions, the model chooses a supported intent such as top scorer, wickets or current score. The server formats the response using the stored delivery snapshot and batter totals. Unavailable and unrecognized questions get a refusal. The local fallback supports a narrower set of phrasings. The model classifies questions and moderation text as untrusted input.

## Scaling

One SQLite writer keeps transactions and socket registration simple. At 100,000 fans the first likely bottlenecks are socket send buffers, memory, bandwidth and reconnect storms. A durable shared stream keyed by match and sequence would let multiple gateways replay from the same log and fan out via Redis Streams or another broker. Move persistent data to a shared database, keep one delivery producer per match, and rate-limit reconnecting clients at the edge. Production background push requires subscriptions and a server-side push sender.
