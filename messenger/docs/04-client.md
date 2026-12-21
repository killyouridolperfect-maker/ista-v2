# 04 クライアント

## 4.1 モノレポ構成

```
messenger/
  package.json            npm workspaces。scripts: test / typecheck / lint / e2e
  tsconfig.base.json      strict: true, noUncheckedIndexedAccess: true
  packages/
    protocol/             I/O なしの純粋な TypeScript（02 の実装）
      src/identity.ts       UIK、端末証明書、credential のエンコードと検証
      src/auth-service.ts   ts-mls の AuthenticationService
      src/mls.ts            ts-mls の薄いラッパー（作成・追加・削除・暗号化・復号・コミット）
      src/invite.ts         招待リンクの符号化と HPKE の封
      src/app-message.ts    zod スキーマとパディング
      src/safety-number.ts
      src/pow.ts
      src/padme.ts
    relay/                中継サーバー（03 の実装）
      src/app.ts            Hono アプリの組み立て
      src/store.ts          RelayStore インターフェース
      src/store-d1.ts
      src/store-sqlite.ts   node:sqlite（テスト・自前ホスト）
      src/mls-header.ts     MLSMessage 先頭の最小パーサー
      src/push.ts           VAPID の Web Push（本文なし）
      src/worker.ts         Cloudflare の入口（fetch と scheduled）
      src/node.ts           Node での自前ホストの入口
      migrations/0001_init.sql
      wrangler.toml
    client-core/          画面を持たない中核（Node でテスト可能）
      src/vault.ts          鍵の階層と保存時暗号化
      src/db.ts             Dexie のスキーマ
      src/relay-client.ts   型付きの API クライアント
      src/sync.ts           受信の同期エンジン
      src/outbox.ts         送信キューとコミットの安全な確定
      src/conversations.ts
      src/attachments.ts
      src/guards/           送信前チェック・詐欺警告・ひと呼吸（ルールベース）
      src/ai/               端末内AIの抽象化（フェーズ4）
    app/                  React の画面（PWA。フェーズ3で Capacitor を追加）
      src/
      public/sw.js          手書きの Service Worker（アプリ本体のキャッシュと通知）
  e2e/
    two-users.spec.ts     Playwright: Alice と Bob の2つのブラウザで招待から会話まで
```

## 4.2 依存

2026-12-20 時点の最新版。カード P1-1 で実際に入れる時点の版を完全固定する（不変条件 I8）。

| 用途 | パッケージ |
|---|---|
| 暗号 | 02 §2.2 の表のとおり |
| 検証 | zod 4.6.7 |
| サーバー | hono 5.0.3、wrangler 4.176.0、@cloudflare/workers-types |
| 端末DB | dexie 4.4.7、fake-indexeddb 6.2.9（テスト用） |
| パスフレーズの鍵導出 | hash-wasm 4.13.0（Argon2id） |
| 画面 | react 19.3.1、vite 8.4.5（P1-1 で固定。vitest の必須 peer）、@vitejs/plugin-react 6.3.1 |
| QR | qrcode 1.5.4（表示）、BarcodeDetector API ＋ jsqr 1.4.0（読み取りの予備） |
| テスト | vitest 5.1.2、fast-check 5.0.1、Playwright（環境にインストール済みのものを使う。npm で入れない） |
| 開発ツール（P1-1 で固定） | typescript 6.0.3（理由は 00 の D11）、eslint 10.17.0、@eslint/js 10.0.1、typescript-eslint 8.76.0、@types/node 22.20.8 |
| ネイティブ化 | @capacitor/core・cli・android 9.2.0（フェーズ3） |

## 4.3 端末内の鍵の階層

```
KEK（鍵暗号化鍵） ──包む──▶ DEK（データ暗号化鍵, AES-256-GCM） ──暗号化──▶ IndexedDB の全レコード
 ├ パスキーの PRF 拡張（WebAuthn）→ HKDF → KEK        生体認証で解錠。ハードウェアで保護
 ├ パスフレーズ → Argon2id（m=64 MiB, t=3, p=1）→ KEK   パスキー非対応時と復旧用
 └ Android Keystore（フェーズ3）                      ネイティブ版
```

- DEK は32バイトの乱数。包んだ DEK を KEK の種類ごとに保存する（複数あってよい）。
- 解錠したら DEK を `extractable: false` の CryptoKey として読み込む。
- パスキーの PRF は `getClientExtensionResults().prf` で対応を判定し、非対応ならパスフレーズにする。
- Argon2id の強さは中位のスマホで約1秒になるように実測して決める（カード P2-1）。
- 一定時間バックグラウンドにいたら自動でロックし、DEK の参照を捨てる。JavaScript ではメモリ消去を保証できないことを文書に明記する。
- 偽PIN（フェーズ4）: 別のパスフレーズで空のダミー領域を開く。設定で「偽PIN入力時に本物を消去」も選べる。
- パニック消去: IndexedDB・キャッシュ・Service Worker・通知登録をすべて削除する。

## 4.4 ローカルDB（Dexie）

すべてのレコードは `{ 主キー, 索引, iv, ct }` の形で保存し、中身は `ct`（DEK で暗号化した JSON）に入れる。索引に使うのはランダムIDと連番だけ。

| テーブル | 主キー / 索引 | ct の中身 |
|---|---|---|
| meta | key | 包んだ DEK、同期カーソル、設定 |
| identity | key | UIK 秘密鍵、端末署名鍵、deviceId |
| contacts | 指紋 | 表示名、UIK、確認済みか |
| conversations | queueId | 種類、タイトル、メンバーの UIK、スイート、消えるメッセージ設定、最終 seq |
| mlsStates | queueId | `clientStateEncoder` で符号化した状態 |
| messages | id / [queueId+seq] | 送信者 UIK、Envelope、状態、受信時刻、期限 |
| outbox | id / queueId | 種類（アプリ・コミット）、暗号文、そのハッシュ、newState、newStateOnReject、試行回数 |
| keyPackages | ref | 自分の KP の秘密部分、渡した相手 |
| peerKeyPackages | ref / 相手の指紋 | 相手から預かった KP |
| blobs | blobId | 暗号文、鍵 |

## 4.5 受信の同期エンジン

**最重要の規則**: IndexedDB のトランザクションの中で WebCrypto や fetch を `await` しない。トランザクションが途中で自動確定し、状態とカーソルがずれる（Dexie の既知の落とし穴）。計算 → 保存用の暗号化 → 最後に1トランザクションで書く、の順にする。MLS の処理は「古い状態 → 新しい状態」の純粋な計算なので、書き込み前に落ちても同じメッセージを古い状態から処理し直せば同じ結果になる。

```ts
async function syncOnce(): Promise<void> {
  await navigator.locks.request("mitsu-mls", async () => {   // 状態を書き換えるのは常に1か所だけ
    const { cursor, queues } = await loadSyncTargets();
    const res = await relay.sync({ cursor, queues });
    for (const m of res.messages) {                           // rid の昇順
      const own = await outbox.matchSent(m.q, await sha256(m.body));
      const effect = own
        ? markOwnEcho(own, m.seq)                             // 自分が送ったものは復号しない
        : await processInbound(m);                            // MLS 処理（純粋な計算）
      const rows = await sealForStorage(effect);              // 保存用の暗号化もトランザクションの外
      await db.transaction("rw", TABLES, async () => {        // 中では Dexie の操作だけを await する
        await writeRows(rows);
        await db.meta.put({ key: "cursor", value: m.rid });
      });
    }
    if (res.more) await syncOnce();
  });
}
```

| 状況 | 処理 |
|---|---|
| 復号できない（古すぎるエポックなど） | 「復号できないメッセージ」として記録し、先へ進む |
| コミットの検証に失敗 | 会話を「要再参加」にして利用者に知らせる。再参加の自動化はフェーズ4 |
| zod の検証に失敗 | 捨てて件数だけ記録する（中身はログに出さない） |
| 知らないキュー | 無視する |

起動時・前面に戻った時・通知を受けた時・前面表示中は5秒ごとに `syncOnce` を呼ぶ（フェーズ3で WebSocket に置き換える）。

## 4.6 送信キューとコミットの安全な確定

**アプリメッセージ**

1. 取り消し猶予（既定5秒、設定で0〜10秒）の間は、暗号化せずに端末内の送信待ちとして保持する（保存時暗号化はする）。取り消されたら消すだけで、MLS の鍵は消費しない。
2. 猶予が終わったら Envelope をパディングして `createApplicationMessage`。
3. 新しい状態と暗号文（とそのハッシュ）を1トランザクションで保存する。
4. POST。201 なら seq を記録して「送信済み」にする。
5. 失敗したら同じ暗号文で再送する。届いていた場合は受信側が Envelope の id で重複を除く。

**コミット**（追加・削除・鍵更新）

1. `packages/protocol` の `addMembers`・`removeMembers`・`updateKeys` が返す PendingCommit（commit・newState・newStateOnReject）を outbox に保存する。会話の状態はまだ変えない。その会話の通常送信は待たせる。
2. POST（`X-Next-Write-Hash` 付き）。
   - 201: `commitAccepted` で newState を採用して outbox を消す。Welcome があれば送る。
   - 409: 同期して、そのエポックのコミットの本体のハッシュが自分のものと一致すれば 201 と同じ扱い（応答だけ失われたケース）。違えば `commitRejected` で newStateOnReject を採用し、勝った側のコミットを通常どおり処理してから、必要なら作り直す（最大3回）。
   - 通信エラー・アプリ終了: 次回起動時に「同期 → ハッシュ照合 → 必要なら再送」を行う。
3. 自分のコミットは自分では処理できない（MLS の仕様）。同期で戻ってきたらハッシュ照合で見分けて処理しない。
4. `commitAccepted` と `commitRejected` は、採用しなかった側の状態が使う秘密を残し、採用した側で不要になった秘密だけを消す。どちらか一方だけを、1回だけ呼ぶ。アプリが終了して再起動したときは、保存しておいた状態を読み直して使う（メモリ上の古い状態は使わない）。

## 4.7 画面（MVP）

1. はじめに: 表示名 → ロック方式（パスキー / パスフレーズ）→ 完了。電話番号もメールも聞かない
2. 会話一覧
3. 会話画面: テキスト、既読、消えるメッセージの表示、送信の取り消し猶予
4. 連絡先の追加: 「QR を表示」「QR を読む」「招待リンクを作って共有」
5. 接続リクエストの承認: 相手の表示名と安全番号
6. グループ作成: 連絡先を選ぶ（50端末まで）
7. 会話の設定: 消えるメッセージ、メンバー、安全番号の確認、「サーバーが知っていること」
8. 設定: アプリロック、通知（本文は常に非表示）、パニック消去、バックアップ（フェーズ4）

文言の方針: 専門用語を出さない（「E2EE」ではなく「あなたと相手の端末だけが読めます」）。

## 4.8 「サーバーが知っていること」画面

会話ごとに、01 §1.4 の表を「見えるもの」「見えないもの」の2列で出す。見えるものには、この端末が知っている実データを添える。

- この会話のキューID（先頭8文字）
- 直近14日にこの端末が送った件数と、サーバーに残る時刻の粒度（分単位）
- 暗号文のサイズの粒度（1 KiB 単位以上）
- 通知の登録状態

表とアプリ表示の食い違いを防ぐため、表示用データは `packages/protocol` の1か所に定義し、01 の表と照合するテストを置く。

## 4.9 端末内AI（フェーズ4）

**原則**: AIのためにメッセージを端末外へ出さない。端末内で動かせなければ機能を出さない。

```ts
interface AssistProvider {
  readonly id: string;
  readonly local: true;                       // 端末内で動くことを型で表明する
  available(): Promise<boolean>;
  rewrite?(text: string, style: "polite" | "plain" | "short"): Promise<string>;
  summarize?(texts: string[]): Promise<string>;
}
```

- `src/ai/` のテストは fetch を「呼ばれたら失敗」に差し替えて実行し、ネットワークを使わないことを CI で保証する。
- 候補（カード P4-3 で調査してから決める）: Android の端末内モデル API、iOS の端末内モデル API、デスクトップ Chrome の組み込みAI API、WebGPU で動く日本語の小型モデル。比べる項目は日本語の品質・ダウンロード量・速度・対応端末の割合。

**モデル不要でフェーズ4の最初に出すもの**（`src/guards/`）

| 機能 | 判定 |
|---|---|
| 個人情報の送信前警告 | マイナンバー（12桁＋検査用数字）、クレジットカード（13〜19桁、Luhn 検査）、電話番号、メール、口座番号らしき数字、住所らしき文字列 |
| 詐欺の注意表示（受信） | 短縮URL、IP アドレス直書きのURL、punycode（`xn--`）、「至急」「振込」「ギフトカード」「認証コード」「当選」などの語 |
| 送信前のひと呼吸 | 23〜5時、かつ長文・感嘆符の連続・強い否定語のいずれか → 「朝7時に送る（予約）」を提案。設定で無効化できる |

マイナンバーの検査用数字: 先頭11桁を右から P1〜P11 とし、Qn = n+1（1≦n≦6）、n−5（7≦n≦11）。r = Σ(Pn×Qn) mod 11。r ≦ 1 なら 0、それ以外は 11−r。

PWA はバックグラウンドで確実に動けないため、予約送信は「指定時刻以降に最初にアプリを開いたとき」に送り、「予約中」を表示する（Android ネイティブ版では WorkManager で時刻どおりに送る）。

## 4.10 配信と更新

| 段階 | 形 | 理由 |
|---|---|---|
| フェーズ2 | PWA（Cloudflare Pages） | インストール不要。iPhone・Android・PC で即試せる。`_headers` で CSP などのヘッダーを付けられる（GitHub Pages はヘッダーを設定できない） |
| フェーズ3 | Capacitor の Android APK（GitHub Actions でビルド） | コードがアプリに同梱・署名されるので、配信元の改ざんに強い。画面キャプチャ防止（FLAG_SECURE）、Keystore、FCM が使える |
| フェーズ5 | iOS（Capacitor ＋ macOS ランナー） | Apple Developer Program（年99ドル）が必要なので収益が出てから |

- PWA の更新は自動適用しない。「新しいバージョン（v1.2.3、SHA-256: …）があります」と出し、利用者が押したときだけ入れ替える。各リリースのハッシュを GitHub Releases に載せる。
- ビルドを再現可能にする（lockfile、Node のバージョン固定、`SOURCE_DATE_EPOCH`）。
- CSP: `default-src 'self'; connect-src 'self' https://<リレー>; img-src 'self' blob: data:; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`（`wasm-unsafe-eval` は Argon2id の WASM 用）。
- Android の署名鍵は GitHub Secrets に置く。リポジトリには絶対に置かない（不変条件 I10）。

## 4.11 アクセシビリティ

- 文字サイズは OS 設定に従い、アプリ内でも最大200%まで拡大できる。
- 押せる場所は44×44pt以上。色だけで状態を伝えない。
- すべての操作にスクリーンリーダー用のラベルを付ける。
- 「かんたん表示」: 説明文を短くし、操作を減らした画面。
