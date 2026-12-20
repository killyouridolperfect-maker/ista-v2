# 03 中継サーバー（リレー）

実装先: `packages/relay`。役割は「暗号文を順番どおりに預かり、14日で消す」だけ。中身は読めない。

## 3.1 構成

| 部品 | 採用 | 役割 |
|---|---|---|
| 実行環境 | Cloudflare Workers | HTTP API、Cron（15分ごとの削除） |
| Web フレームワーク | Hono 5.0.3 | Workers と Node の両方で同じコードを動かす |
| DB | Cloudflare D1（SQLite） | キュー、メッセージ、通知登録 |
| ファイル | Cloudflare R2 | 暗号化された添付（ライフサイクル規則で14日後に削除） |
| 秘密情報 | `wrangler secret` | VAPID 秘密鍵、通知先の暗号化鍵 |

- ログと解析は無効にする（`observability` は false、Logpush なし）。`console.log` はリレーのコードで禁止し、必要なら秘匿処理付きのロガーだけを使う（不変条件 I1）。
- 依存の注入で組み立てる: `createApp({ store, blobs, push, now, random })`。テストは `app.request()` で HTTP を通さずに呼べる。

## 3.2 ストア抽象化

```ts
interface RelayStore {
  createQueue(q: NewQueue): Promise<"created" | "exists">;
  append(a: AppendInput): Promise<AppendResult>;
  fetchQueue(id: string, afterSeq: number, limit: number): Promise<StoredMessage[]>;
  sync(queueIds: string[], cursor: number, limit: number): Promise<SyncResult>;
  deleteQueue(id: string, deleteTokenHash: Uint8Array): Promise<boolean>;
  registerPush(p: NewPushSub): Promise<void>;
  linkPush(pushId: string, secretHash: Uint8Array, queueIds: string[]): Promise<boolean>;
  deletePush(pushId: string, secretHash: Uint8Array): Promise<boolean>;
  pushTargets(queueId: string, now: number, minIntervalSec: number): Promise<PushTarget[]>; // 送信時刻も更新する
  cleanup(now: number): Promise<CleanupStats>;
}

type AppendResult =
  | { ok: true; rid: number; seq: number }
  | { ok: false; reason: "not_found" | "unauthorized" | "epoch_conflict" | "closed"; epoch?: number; lastSeq?: number };
```

実装は2つ:

- `D1Store`: 本番（Cloudflare D1）
- `SqliteStore`: `node:sqlite`（Node 22 に内蔵、動作確認済み）。テストと自前ホスト用

同じテストスイートを両方に流す（カード P1-5、P1-6）。

## 3.3 API v1

ID はすべて base64url（パディングなし）。MLS のバイト列はリクエストでは `application/octet-stream`、レスポンスでは JSON 内の base64url。

| メソッドとパス | 認証 | 内容 |
|---|---|---|
| `GET /v1/info` | なし | `{ version, limits, powBits, vapidPublicKey }` |
| `POST /v1/queues` | PoW | キュー作成。JSON `{ id, kind, writeHash?, deleteHash, epoch?, maxWrites?, ttlSec }` → 201 / 409（既存） |
| `POST /v1/queues/:id/messages` | 種類による（§3.4） | 追記。本体はバイト列。コミットは `X-Next-Write-Hash` 必須 → 201 `{ seq }` |
| `GET /v1/queues/:id/messages?afterSeq=&limit=` | キューIDを知っていること | 1キュー分の取得（参加直後・招待用） |
| `POST /v1/sync` | キューIDを知っていること | 複数キューの新着をまとめて取得。JSON `{ cursor, queues: [...] }`（200件まで） → `{ cursor, messages: [{ q, seq, rid, t, body }], more }` |
| `DELETE /v1/queues/:id` | `Authorization: Bearer <deleteToken>` | キュー削除 |
| `POST /v1/push` | なし | Web Push 登録 `{ endpoint, keys: { p256dh, auth } }` → `{ pushId, pushSecret }` |
| `PUT /v1/push/:pushId/queues` | `Authorization: Bearer <pushSecret>` | 通知対象のキュー一覧を置き換える |
| `DELETE /v1/push/:pushId` | `Authorization: Bearer <pushSecret>` | 通知の解除 |
| `POST /v1/blobs` | PoW | 暗号化済みファイルのアップロード（25 MiB 以下） → `{ blobId }` |
| `GET /v1/blobs/:id` | blobId を知っていること | ダウンロード |

### キューの種類

| kind | 値 | 書き込み | TTL |
|---|---|---|---|
| group | 1 | エポック別トークン（02 §2.4） | 最終活動から30日 |
| invite | 2 | 誰でも1回 | 7日 |
| welcome | 3 | トークン、1回 | 7日 |
| contact | 4 | 誰でも（レート制限、手動承認前提） | 削除まで |
| link | 5 | トークン、数回 | 1日 |

### エラー

JSON `{ error: "<code>", ... }`。

| HTTP | code | 意味 |
|---|---|---|
| 400 | bad_request | 形式不正 |
| 401 | unauthorized | トークン不一致 |
| 403 | pow_required | PoW がない・不正 |
| 404 | not_found | キューがない |
| 409 | epoch_conflict | コミットの競合。`{ epoch, lastSeq }` を返す |
| 410 | closed | 書き込み回数を使い切った |
| 413 | too_large | サイズ超過 |
| 429 | rate_limited | レート制限 |

### サイズ上限

| 対象 | 上限 |
|---|---|
| group キューへの1件 | 256 KiB（量子耐性・50人の Welcome 134 KB が入る） |
| invite / contact への1件 | 16 KiB |
| welcome への1件 | 64 KiB |
| 添付 | 25 MiB |
| sync の1回 | 200件 |

## 3.4 追記の受理規則

group キューへの本体は MLSMessage。リレーは先頭だけを読む（RFC 9420 §6）:

```
uint16 version            = 1 (mls10)
uint16 wire_format        2 = private_message, 3 = welcome
PrivateMessage:
  opaque group_id<V>      V は可変長整数（先頭2ビットが 00→1バイト, 01→2バイト, 10→4バイト。11 は不正）
  uint64 epoch
  uint8  content_type     1 = application, 2 = proposal, 3 = commit
  ...（以降は読まない）
```

- `group_id` がキューIDと一致しなければ 400。
- wire_format 3（Welcome）は ctype 0 として保存する（作成時と途中追加時に使う。02 §2.6）。Welcome には group_id が平文で入っていないので照合しない。
- PublicMessage（wire_format 1）は受け付けない。コミットも PrivateMessage で送る（ts-mls の既定）。

受理条件:

| 種類 | 条件 | 受理後 |
|---|---|---|
| コミット（ctype 3） | epoch = キューの現エポック、かつトークンが現エポックのもの | エポック +1、トークンを `X-Next-Write-Hash` に交換。旧トークンは10分だけ有効 |
| アプリ・プロポーザル（ctype 1, 2） | epoch が現エポックか1つ前、かつトークンが現在のものか有効期限内の旧トークン | seq を採番 |
| Welcome（ctype 0） | トークンが現在のもの | seq を採番 |
| invite / contact | 書き込み残数がある | 残数 -1 |
| welcome | トークン一致、残数がある | 残数 -1 |

トークンの比較はハッシュ同士を定数時間で比べる。

## 3.5 D1 スキーマ

`migrations/0001_init.sql`:

```sql
CREATE TABLE queues (
  id               TEXT PRIMARY KEY,   -- base64url(32 B)。group は MLS の group_id
  kind             INTEGER NOT NULL,   -- 1 group, 2 invite, 3 welcome, 4 contact, 5 link
  write_hash       BLOB,               -- SHA-256(書き込みトークン)。NULL = 誰でも書ける（invite, contact）
  prev_write_hash  BLOB,
  prev_valid_until INTEGER,
  delete_hash      BLOB NOT NULL,
  epoch            INTEGER,            -- group のみ: 現在の MLS エポック
  last_seq         INTEGER NOT NULL DEFAULT 0,
  writes_left      INTEGER,            -- NULL = 無制限
  ttl_sec          INTEGER NOT NULL,
  created_at       INTEGER NOT NULL,   -- unix 秒、1時間単位に切り捨て
  touched_at       INTEGER NOT NULL    -- unix 秒、1時間単位に切り捨て
);

CREATE TABLE messages (
  rid             INTEGER PRIMARY KEY AUTOINCREMENT,  -- 全体で単調増加。sync のカーソル
  queue_id        TEXT NOT NULL,
  seq             INTEGER NOT NULL,                   -- キューごとの連番
  epoch           INTEGER,
  ctype           INTEGER NOT NULL,                   -- 0 welcome/不透明, 1 application, 2 proposal, 3 commit
  next_write_hash BLOB,                               -- コミットのみ
  body            BLOB NOT NULL,
  created_at      INTEGER NOT NULL,                   -- unix 秒、1分単位に切り捨て
  UNIQUE (queue_id, seq)
);
CREATE INDEX idx_messages_queue_rid ON messages (queue_id, rid);
CREATE INDEX idx_messages_created ON messages (created_at);

-- 採番・回数・エポック更新を INSERT と同じ文の中で原子的に行う
CREATE TRIGGER messages_after_insert AFTER INSERT ON messages
BEGIN
  UPDATE queues SET
    last_seq    = NEW.seq,
    writes_left = CASE WHEN writes_left IS NULL THEN NULL ELSE writes_left - 1 END,
    touched_at  = MAX(touched_at, NEW.created_at - NEW.created_at % 3600)
  WHERE id = NEW.queue_id;
  UPDATE queues SET
    epoch            = epoch + 1,
    prev_write_hash  = write_hash,
    prev_valid_until = NEW.created_at + 600,
    write_hash       = NEW.next_write_hash
  WHERE id = NEW.queue_id AND NEW.ctype = 3;
END;

CREATE TABLE push_subs (
  id           TEXT PRIMARY KEY,       -- base64url(16 B)
  secret_hash  BLOB NOT NULL,
  endpoint_enc BLOB NOT NULL,          -- AES-GCM(PUSH_ENC_KEY, JSON{endpoint, keys})
  last_sent_at INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);

CREATE TABLE push_links (
  queue_id TEXT NOT NULL,
  push_id  TEXT NOT NULL,
  PRIMARY KEY (queue_id, push_id)
) WITHOUT ROWID;
CREATE INDEX idx_push_links_push ON push_links (push_id);

CREATE TABLE blobs (
  id         TEXT PRIMARY KEY,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
```

### 追記の SQL（1文で認証・採番・エポック更新まで完結）

コミット:

```sql
INSERT INTO messages (queue_id, seq, epoch, ctype, next_write_hash, body, created_at)
SELECT id, last_seq + 1, ?2, 3, ?3, ?4, ?5
FROM queues
WHERE id = ?1 AND kind = 1 AND epoch = ?2 AND write_hash = ?6
RETURNING rid, seq;
```

アプリメッセージ・プロポーザル:

```sql
INSERT INTO messages (queue_id, seq, epoch, ctype, next_write_hash, body, created_at)
SELECT id, last_seq + 1, ?2, ?3, NULL, ?4, ?5
FROM queues
WHERE id = ?1 AND kind = 1
  AND ?2 BETWEEN epoch - 1 AND epoch
  AND (write_hash = ?6 OR (prev_write_hash = ?6 AND prev_valid_until > ?7))
RETURNING rid, seq;
```

- 行が返らなければ `SELECT kind, epoch, last_seq, writes_left FROM queues WHERE id = ?` で理由を判定する（not_found / epoch_conflict / unauthorized / closed）。
- D1 は書き込みを直列に処理するので `last_seq + 1` は衝突しない。`UNIQUE (queue_id, seq)` が最後の防波堤。
- D1 がトリガーを受け付けることをカード P1-6 で本番D1に対して確認する。受け付けない場合は `batch()`（D1 の batch はトランザクション）で書き換える。

### 同期の SQL

```sql
SELECT rid, queue_id, seq, created_at, body
FROM messages
WHERE rid > ?1 AND queue_id IN (SELECT value FROM json_each(?2))
ORDER BY rid
LIMIT ?3;
```

- キュー一覧を JSON 1個で渡すので、D1 のバインド変数上限（100）に当たらない。
- 新しく参加したキューは、まず `GET /v1/queues/:id/messages` で現在まで取り、その後で sync の対象に加える。rid は単調増加なので取りこぼしは起きない。
- クエリプランは `EXPLAIN QUERY PLAN` で確認する（カード P1-5）。

## 3.6 Proof-of-Work（ID なしでの乱用対策）

- 対象: キュー作成、添付アップロード。
- `X-PoW: <day>.<base64url(nonce 8 B)>`。`SHA-256("mitsu-pow-v1" ‖ resourceId(32) ‖ day(uint32 BE, unix 日) ‖ nonce)` の先頭が `powBits` ビット以上ゼロなら合格。
- `day` は今日か昨日だけ受け付ける。resourceId は作るキューのIDか blobId なので、同じ PoW を使い回せない。
- 既定 `powBits = 18`（平均26万回のハッシュ）。スマホでおよそ1秒以内を目標に、カード P2-2 で実測して調整する。計算は Web Worker で行い画面を止めない。

## 3.7 レート制限と容量

- Workers の Rate Limiting（または WAF のレート制限ルール）で IP ごとに制限する。IP はその場の判定にだけ使い、保存しない。
- 目安: キュー作成 30回/時、追記 120回/分、sync 30回/分、添付 60回/時。
- キューごとの上限: 未削除メッセージ 5,000件または 50 MB。超えたら古いものから削除せず 413 を返し、クライアントに「相手が長期間オフラインです」と表示させる。

## 3.8 通知（Web Push、本文なし）

- 本文なし（payload なし）で送る。RFC 8291 の本文暗号化が不要になり、実装が小さくなる。
- VAPID（RFC 8292）の JWT を ES256 で署名する。`sub` には個人のメールではなくサービスの URL を書く。
- 追記のたびに、そのキューに紐づく通知先へ `ctx.waitUntil` で送る。1通知先あたり30秒に1回まで（`last_sent_at`）。
- 通知サービスが 404 / 410 を返したら登録を削除する。
- Service Worker は通知を受けたら「新しいメッセージがあります」とだけ表示する（iOS の Web Push は毎回の表示が必須。本文を出さないのはプライバシー上も既定にしたい挙動）。
- Android ネイティブ版（フェーズ3）は FCM のデータメッセージ（中身なし）と UnifiedPush を追加する。

## 3.9 削除とスケール

- Cron（15分ごと）:
  - 14日より古いメッセージを5,000件ずつ削除（`DELETE ... WHERE rid IN (SELECT rid ... LIMIT 5000)`）
  - TTL を過ぎた invite / welcome / link キュー、30日活動のない group キューを削除
  - 14日より古い blobs 行を削除（R2 本体はライフサイクル規則で削除）
- 容量: 1 DAU あたり約0.73 MB（40通/日 × 14日 × 約1.3 KB）。D1 は1DB 10 GB なので約13,700 DAU が理論上限。**約8,000 DAU（6割）で分割に着手**する。
- 分割の方法: キューIDのハッシュで複数の D1 に振り分ける（1アカウント50,000 DBまで）か、キューごとの Durable Object（SQLite）に移す。`RelayStore` の実装を差し替えるだけで済むようにしておく。
- リアルタイム化: フェーズ3で Durable Objects の WebSocket（休止機能付き）を入れ、前面表示中の5秒ポーリングを置き換える。ポーリングは費用の約半分を占める（05 §5.3）。

## 3.10 自前ホスト

`src/node.ts` で `SqliteStore` ＋ ファイル保存の blob ＋ Node の HTTP サーバーとして起動できるようにする。組織向けのオンプレミス提供（Threema の OnPrem に相当）にもそのまま使える。
