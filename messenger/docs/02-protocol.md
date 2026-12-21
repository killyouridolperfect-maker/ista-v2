# 02 プロトコル仕様

実装先: `packages/protocol`（I/O を持たない純粋な TypeScript。Node と ブラウザの両方でテストする）。
前提の検証: [../spike/RESULTS.md](../spike/RESULTS.md)。

## 2.1 用語

| 用語 | 意味 |
|---|---|
| UIK（User Identity Key） | ユーザーの長期署名鍵（Ed25519）。ユーザー＝この鍵 |
| 端末署名鍵 | 端末ごとの MLS 署名鍵（スイートの署名方式 Ed25519） |
| 端末証明書 | UIK が端末署名鍵に署名したもの。MLS の credential に入れる |
| キュー | リレー上の追記専用の箱。種類は group / invite / welcome / contact / link |
| エポック | MLS グループの鍵の世代。コミットごとに1増える |
| KP | MLS の KeyPackage。他人があなたをグループに追加するための使い捨て公開鍵束 |

## 2.2 暗号スイートと設定

- 既定スイート: `MLS_256_XWING_CHACHA20POLY1305_SHA256_Ed25519`（ID `0xf014`）。
- 依存（完全固定。ts-mls 2.0.0 の peer 指定に合わせる）:

| パッケージ | バージョン | 用途 |
|---|---|---|
| ts-mls | 2.0.0 | MLS 本体 |
| @hpke/core | 1.10.1 | HPKE（ts-mls の依存。招待の封にも使う） |
| @hpke/hybridkem-x-wing | 0.7.1 | X-Wing KEM |
| @hpke/chacha20poly1305 | 1.8.1 | AEAD |
| @noble/ciphers | 2.4.0 | ChaCha20 実装 |
| @noble/hashes | 2.4.0 | **README の表にないが必須**（index が静的に読み込む） |
| @noble/curves | 2.4.0 | UIK の Ed25519 署名 |

- `ClientConfig` は自分で組み立てる（`defaultClientConfig` はトップレベルから export されていない）:

```ts
import { defaultKeyRetentionConfig, defaultLifetimeConfig, defaultKeyPackageEqualityConfig } from "ts-mls";

export const clientConfig = {
  keyRetentionConfig: defaultKeyRetentionConfig,      // 10世代 / 4エポック / 前方200ステップ
  lifetimeConfig: defaultLifetimeConfig,              // KP の最大寿命 4か月
  keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
  paddingConfig: { kind: "padUntilLength", padUntilLength: 1024 } as const,
};
```

- グループ上限: 50端末（1人1端末なら50人。実測: 50端末の鍵更新コミット 62.8 KB）。
- `0xf014` は私的利用のコードポイント（IANA 未登録）。量子耐性スイートが標準登録されたら、各グループを ReInit（`joinGroupFromReinit`）で移行する。会話レコードにスイートIDを保存しておく。

## 2.3 鍵と身元

### 初回起動時に作るもの

1. UIK: `ed25519.keygen()`（@noble/curves）
2. deviceId: 16バイトの乱数
3. 端末署名鍵: `generateSignatureKeyPair(impl)`（ts-mls）
4. 端末証明書と credential（下表）

### credential の identity（123バイト固定）

`BasicCredential.identity` に入れる。

| 位置 | 長さ | 内容 |
|---|---|---|
| 0 | 3 | マジック `MT1`（0x4D 0x54 0x31） |
| 3 | 32 | UIK 公開鍵 |
| 35 | 16 | deviceId |
| 51 | 8 | createdAt（unix 秒、big-endian） |
| 59 | 64 | 端末証明書の署名 |

署名対象 = UTF-8 `"mitsu-device-cert-v1"` ‖ 端末署名公開鍵（32） ‖ deviceId（16） ‖ createdAt（8）。署名鍵は UIK。

KP の生成: `generateKeyPackageWithKey({ credential: { credentialType: defaultCredentialTypes.basic, identity }, signatureKeyPair: deviceSig, cipherSuite: impl })`。

### AuthenticationService

`validateCredentialBatch` は各 `CredentialBatchItem` について次を確認し、1つでも失敗したら `{ kind: "error" }` を返す。

1. identity が123バイトでマジックが `MT1`
2. 署名を UIK で検証。署名対象の端末署名公開鍵には `item.signaturePublicKey` を使う（MLS の葉の鍵と端末証明書を結び付ける）
3. createdAt が未来すぎない（現在時刻 + 1日以内）
4. 葉の更新（`item.oldCredential` がある）では、UIK と deviceId が更新前と同じ（同じ葉のまま別人や別端末にすり替わらない）

「信頼してよい相手か」は AuthenticationService では判定しない。暗号的に正しい未知の UIK は受け入れ、画面上で「未確認」と表示する（ID が鍵そのものなので「鍵が変わった同一人物」は存在しない。鍵が違えば別人として扱う）。

### 指紋と安全番号

- 指紋: `fp(uik) = SHA-256("mitsu-fp-v1" ‖ uik)`。招待リンクには先頭16バイトを入れる。
- 安全番号（2人の組ごと）: `SHA-512("mitsu-safety-v1" ‖ min(uikA, uikB) ‖ max(uikA, uikB))` の先頭60バイトを5バイトずつ12組に分け、各組を `uint40 mod 100000` の5桁で表示する（計60桁、約199ビット）。バイト列の大小は辞書順。中間者は両側の偽の鍵を自由に選べるので、一致させる計算量は誕生日攻撃で出力の半分（約2^100）になる。30桁（約100ビット）に縮めると約2^50で破られるため、短くしない（00 の D12）。
- 対面確認用QR: `mitsu-sn:1:` ‖ base64url(60バイト)（計91文字）。読み取った値が自分で計算した値と一致したら、連絡先を「確認済み」にする。

## 2.4 会話・キュー・書き込みトークン

- `groupId` = 32バイトの乱数。`queueId` = base64url（パディングなし）の groupId（43文字）。リレーは PrivateMessage の group_id がキューIDと一致することを確認する。
- 読み取り: キューID（256ビットの乱数）を知っていること自体を読み取り権限とする（MVP）。フェーズ4で「エポック単位の読み取りトークン」を導入し、削除されたメンバーが通信量を観測し続けられないようにする。
- 書き込みトークン（エポックごと）:

```ts
const wt = await mlsExporter(state.keySchedule.exporterSecret, "mitsu relay write v1", utf8(queueId), 32, impl);
// リレーには SHA-256(wt) だけを登録する。全メンバーが同じ値を導出できる（スパイク項目12で確認済み）
```

- コミットを送る端末は、`createCommit` の結果 `newState` から次エポックのトークンを計算し、`X-Next-Write-Hash: base64url(SHA-256(wt_next))` を付けて送る。削除されたメンバーは次のトークンを導出できないので、以後は書き込めない。
- リレーの受理規則（詳細は 03 §3.4）:
  - コミット: メッセージのエポック = キューの現エポック のときだけ受理（先着1件）。受理するとキューのエポックが1進む。
  - アプリメッセージ・プロポーザル: エポックが「現エポック」か「1つ前」で、トークンが有効なら受理。
- クライアントはキューごとに seq の順で処理する。保持期間（4エポック）より古いエポックのメッセージは「復号できないメッセージ」として記録し、処理を止めない。

## 2.5 招待（連絡先の追加）

### 招待リンク

`https://<アプリのオリジン>/#/i/<base64url(payload)>`。`#` 以降はウェブサーバーに送られない。

| 位置 | 長さ | 内容 |
|---|---|---|
| 0 | 1 | バージョン = 1 |
| 1 | 1 | リレーホスト名の長さ n（64以下） |
| 2 | n | リレーホスト名（ASCII） |
| 2+n | 32 | inviteQueueId |
| 34+n | 32 | 招待用 X25519 公開鍵（HPKE） |
| 66+n | 16 | 招待者 UIK の指紋（先頭16バイト） |

n=16 なら98バイト、base64url で131文字、URL 全体で約160文字。QR で楽に読める。

KP（量子耐性で2.8 KB）をリンクに入れないのは QR に収まらないため。招待の封は X25519 にする（X-Wing の公開鍵は1,216バイトで QR に載らない）。会話の鍵そのものは Welcome 以降すべて量子耐性になる。

### 手順

**招待する側（A）**

1. inviteQueueId と X25519 鍵ペアを作る。
2. リレーに invite キューを作る（`kind: invite`、書き込み1回、TTL 7日、PoW 付き）。
3. リンクか QR を相手に渡す。

**招待される側（B）**

4. リンクを開く。この会話専用の KP と welcome キュー（TTL 7日、書き込みトークン付き）を作る。
5. 接続リクエストを HPKE で封をして invite キューに書く。
   - HPKE: base モード、KEM `DHKEM(X25519, HKDF-SHA256)`、KDF `HKDF-SHA256`、AEAD `ChaCha20Poly1305`
   - info = `"mitsu-invite-v1"`、aad = inviteQueueId
   - リレーへ送る本体 = enc（32バイト） ‖ 暗号文
   - 平文（JSON、zod で検証）:

```ts
type ContactRequest = {
  v: 1;
  t: "contact-request";
  kp: string;            // base64url(MLSMessage(KeyPackage))
  uik: string;           // base64url(32 B)
  name: string;          // 64文字以内
  welcomeQueue: string;  // base64url(32 B)
  welcomeToken: string;  // base64url(32 B)。A はこれで welcome キューに書く
};
```

**A**

6. リクエストを復号し、KP の credential の UIK が `uik` と一致することを確認する。
7. 承認画面に B の表示名と安全番号を出す。承認されたら次へ。
8. `createGroup` → B の KP（と A の他の端末の KP）を `processKeyPackage` → `createCommit({ ratchetTreeExtension: true })`。この時点でエポック1。
9. リレーに group キューを作る（`epoch: 1`、エポック1の書き込みトークンのハッシュ、PoW 付き）。
10. Welcome を B の welcome キューに書く（`Authorization: Bearer welcomeToken`）。
11. group キューに `profile`（表示名・アイコン）と `kp-stash` を送る。invite キューを削除する。

**B**

12. welcome キューから Welcome を受け取り `joinGroup`。
13. グループ内に「UIK の指紋がリンクの指紋と一致するメンバー」がいることを確認する。いなければ中止して警告（リレーによる差し替え対策）。
14. A を連絡先として保存し、group キューを同期対象に加え、welcome キューを削除する。`profile` と `kp-stash` を送る。

### 認証の考え方

- B は「リンクに入っていた指紋」で A を確認する。
- A は「一度きりのリンクを持っていたこと」と承認画面で B を受け入れる。リンクが先に漏れると第三者が繋がれるため、リンクは一度きり・7日で失効とし、対面なら安全番号の確認を勧める。
- 何度でも使える「連絡先アドレス」（`kind: contact`）はフェーズ2。リクエストは必ず手動承認にし、いつでも削除・作り直しできるようにする。

## 2.6 グループ

- **KP の預け置き**: 1対1の会話が成立したら、各端末は自分の新しい KP を3つ `kp-stash` で相手に送る。相手はそれをグループ招待用に保管する。自分の KP が Welcome で使われたら、補充分を同じ1対1の会話に送る。KP の寿命（最大4か月）が近づいたら入れ替える。リレーは KP を一切見ない（KP 配布サーバーを持たない）。
- **どの KP が使われたか**: Welcome の `secrets[].new_member`（KeyPackageRef、RFC 9420 §12.4.3.1）と、保管中の自分の KP の参照値を照合して選ぶ。
- **作成**: 作成者は各メンバー端末の KP を1つずつ使って `createGroup` → `createCommit({ extraProposals: adds, ratchetTreeExtension: true })` → group キューを作り（`epoch: 1`）、Welcome を最初のメッセージ（ctype 0）として書く。各メンバーには1対1の会話で `group-invite { queueId, welcomeSeq: 1 }` を送る。Welcome は各メンバーの鍵で個別に暗号化されているので、共有キューに置いてよい。
- **途中追加**: コミットが受理されてから Welcome を group キューに書き、1対1の会話で `group-invite` を送る。コミットが 409 なら Welcome は送らない。
- **削除**: Remove プロポーザル付きのコミット。削除された端末は、そのコミットを処理すると `removedFromGroup: true` を受け取るので（P1-3 で確認）、「グループから削除されました」と表示する。以後その端末は新しいエポックの書き込みトークンも導出できない。
- **退出**: 自分を対象にした Remove プロポーザルを送る（MLS では自分の削除を自分でコミットできない）。受け取った端末のうち最初に動いた端末がコミットする。競合は 409 で1つに収束する。
- **定期的な鍵更新**: 各端末は「自分の送信100件」か「前回から7日」のどちらか早い方で、空のコミット（鍵更新）を送る。侵害されても以後の内容が守られる（PCS）。
- **管理者**（フェーズ4）: GroupContext 拡張に管理者の UIK を列挙する。管理者以外による追加・削除のコミットは、`processMessage` の callback で全員が `"reject"` する。

## 2.7 複数端末（フェーズ3）

1. 新しい端末が QR を表示する（link キューID ＋ 一時 X25519 公開鍵）。
2. 既存の端末が読み取り、HPKE で封をした束を送る: UIK 秘密鍵、プロフィール、連絡先（UIK と確認状態）、設定。
3. 新しい端末は自分の deviceId と端末署名鍵を作り、UIK で端末証明書に署名する。
4. 既存の端末が、すべての会話に新しい端末の KP を追加するコミットを送る。他のメンバーには「〇〇さんが端末を追加しました」と表示する（追加された葉の UIK が既存メンバーと同じかで判定）。
5. 端末の削除 = その葉を全会話から削除するコミット。
6. 過去の履歴の移行は、暗号化したアーカイブを blob で渡す（フェーズ4）。

安全番号は UIK から作るので、端末を増やしても変わらない。

## 2.8 アプリメッセージ

MLS のアプリメッセージの中身。JSON（UTF-8）→ パディング → `createApplicationMessage`。

```ts
type Envelope = {
  v: 1;
  id: string;  // 16バイト乱数の base64url（22文字）
  ts: number;  // 送信者の時計（ミリ秒）。表示順にはリレーの seq を使う
  body: Body;
};

type BlobRef = {
  id: string; key: string; sha256: string;  // key は32バイト、sha256 は暗号文のハッシュ（どちらも base64url）
  size: number; mime: string; name?: string; // size はパディング前の元サイズ
};

type Body =
  | { t: "text"; text: string; replyTo?: string }                 // text は16,000文字以内
  | { t: "attachment"; blob: BlobRef; caption?: string }
  | { t: "reaction"; target: string; emoji: string }             // emoji が空文字なら取り消し
  | { t: "edit"; target: string; text: string }                   // 元の送信者だけが有効
  | { t: "delete"; target: string }                               // 元の送信者だけが有効
  | { t: "receipt"; kind: "delivered" | "read"; upTo: number }   // リレーの seq まで
  | { t: "profile"; name: string; avatar?: BlobRef }
  | { t: "settings"; title?: string; disappearSec?: number | null }
  | { t: "kp-stash"; keyPackages: string[] }                      // base64url(MLSMessage(KeyPackage))、3個まで
  | { t: "group-invite"; queueId: string; welcomeSeq: number; relay?: string; title?: string };
```

- **パディング**: 平文の後ろに 0x80、その後 0x00 を詰めて 1,024 / 4,096 / 16,384 / 65,536 バイトのいずれかに揃える。65,536 を超えるものは添付にする。外すときは末尾の 0x00 を除き、0x80 であることを確認する。
- 編集・削除は、送信者の UIK が元メッセージの送信者と同じときだけ反映する（`senderLeafIndex` から UIK を引く）。
- 未知の `t` は「このメッセージを表示するにはアプリを更新してください」と表示する。
- 入力中の表示（typing）は実装しない（メタデータを増やすため）。

## 2.9 添付ファイル

1. 画像は canvas で再エンコードして EXIF（位置情報など）を消す。長辺2,048px、品質0.85。
2. 32バイトの鍵と12バイトの nonce を乱数で作り、AES-256-GCM（WebCrypto）で暗号化する。鍵は1ファイル1回限り。
3. 暗号化の前に平文を Padmé でパディングして、サイズから中身を推測されにくくする:

```ts
function padme(len: number): number {
  if (len < 2) return len;
  const e = Math.floor(Math.log2(len));
  const s = Math.floor(Math.log2(e)) + 1;
  const mask = (1 << (e - s)) - 1;
  return (len + mask) & ~mask;
}
```

4. `POST /v1/blobs` でアップロード（パディング後25 MiB以下、PoW 付き）。送信は `attachment` メッセージで BlobRef を送る。
5. 受信側はダウンロード後に sha256 を照合してから復号する。
6. リレーは14日で消す。端末内では暗号文と鍵を保存時暗号化の内側に保管する。

大きなファイルの分割ストリーミング暗号化はフェーズ4（25 MiB までは一括で十分）。

## 2.10 消えるメッセージと既読

- 消えるメッセージは `settings.disappearSec` で会話ごとに設定する（null なら無効）。設定メッセージより後の seq に適用する。
- 受信側の期限は「受信時刻 + disappearSec」（相手の時計を信用しない）。起動時とタイマーで削除し、復号済みの添付も消す。
- 既読は `receipt { kind: "read", upTo: seq }`。オフにすると送らず、相手の既読も表示しない。

## 2.11 バージョンと移行

- `Envelope.v`、招待リンクのバージョンバイト、リレー API の `/v1` で互換性を管理する。
- ts-mls を更新するときは、保存済み ClientState のフィクスチャがデコードできることをテストで確認する（`clientStateMigration` も確認）。
- 暗号スイートの移行は ReInit（§2.2）。

## 2.12 テスト

- スパイクの12項目を `packages/protocol` のテストに移す（カード P1-3）。
- パディング・招待リンク・credential のエンコードは fast-check で往復テストする。
- 改ざん・切り詰め・未来の createdAt・指紋不一致など「拒否すべき入力」のテストを必ず書く。
- MLS 自体の RFC テストベクタは ts-mls 側の範囲。こちらは組み合わせ方を検証する。
