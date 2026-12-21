# Phase 0 スパイク結果（2026-12-20）

設計の前提（docs/02-protocol.md）を ts-mls 2.0.0 で実際に動かして確認した記録。

## 再現方法

```bash
cd messenger/spike
npm ci --ignore-scripts
npm run spike           # Node: 量子耐性スイートと古典スイートの両方
npm run spike:browser   # Chromium（Playwright。インストール済み環境前提）
```

## 判定: 12/12 合格（3環境すべて）

| 環境 | スイート | 結果 |
|---|---|---|
| Node v22.23.5 | `MLS_256_XWING_CHACHA20POLY1305_SHA256_Ed25519`（量子耐性ハイブリッド） | 12/12 |
| Node v22.23.5 | `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`（古典） | 12/12 |
| HeadlessChrome 158 | `MLS_256_XWING_CHACHA20POLY1305_SHA256_Ed25519` | 12/12 |

確認した12項目:

1. Welcome だけで参加できる（ラチェットツリーを別送しない。`ratchetTreeExtension: true`）
2. アプリ独自の `AuthenticationService` が呼ばれる（端末証明書の検証フック）
3. Alice → Bob の暗号化・復号
4. Bob → Alice の暗号化・復号
5. 状態のエンコード → デコード後も会話を継続できる（IndexedDB 保存の模擬）
6. 同一エポック内の順不同受信
7. 作成者以外（Bob）がメンバー（Carol）を追加し、3人が収束する
8. 同一エポックでのコミット競合: リレーが片方を 409 で拒否 → `newStateOnReject` で巻き戻して収束
9. 競合解消後もメッセージが流れる
10. メンバー削除後、残ったメンバーは読める
11. 削除されたメンバーは新エポックを復号できない
12. MLS Exporter から全メンバーが同じ「エポック別書き込みトークン」を導出できる

## 計測値

時間は開発機CPUでの実測。スマホは3〜6倍遅いと仮定して設計する。

| 項目 | 量子耐性（X-Wing） | 古典（X25519） |
|---|---|---|
| KeyPackage | 2,785〜2,793 B | 417 B |
| Welcome（2人） | 4,445〜4,459 B | 994 B |
| 短文メッセージ（1 KiB パディング後） | 1,118 B | 1,118 B |
| 保存状態（2人） | 3.8 KB | 1.4 KB |
| Welcome（50人） | 134 KB | 21.6 KB |
| 鍵更新コミット（50人） | 62.8 KB | 4.6 KB |
| 保存状態（50人） | 79.8 KB | 20.5 KB |
| KeyPackage 生成 | 26〜35 ms | 9 ms |
| 暗号化 / 復号 | 1.6〜2.4 / 2.4 ms | 1.8 / 3.5 ms |
| 49人を一括追加するコミット | 81〜170 ms | 84 ms |
| 50人グループの鍵更新コミット作成 / 処理 | 57〜123 / 7〜11 ms | 41 / 8 ms |

暗号コア（ts-mls と依存一式）のバンドル: minify 224 KB、gzip 67 KB。

## 設計への反映

- KeyPackage（量子耐性 2.8 KB）は QR コードに直接載せない。招待リンクは「短いポインタ + 指紋」だけを運ぶ（docs/02 §2.5）。
- 量子耐性スイートを初日から標準にする。50人グループでも鍵更新は 62.8 KB・0.1秒台で現実的。グループ上限は当面50端末（1人1端末なら50人）。
- 短文は 1,118 B の固定長になり、文字数が漏れない。

## 実装時の落とし穴（README に書かれていない）

- `defaultClientConfig` はパッケージのトップレベルから export されていない。`defaultKeyRetentionConfig` / `defaultLifetimeConfig` / `defaultKeyPackageEqualityConfig` と `PaddingConfig` から自分で組み立てる。そうしないと `maximumTotalLifetime` 未定義エラーになる。
- README の依存表には書かれていないが、`ts-mls` を import するだけで `@noble/hashes` が必要（index から noble 実装が静的に読み込まれるため）。どのスイートでも `@noble/hashes` を入れる。
- 量子耐性スイート `0xf014` は私的利用のコードポイント（IANA 未登録）。標準化されたら ReInit で移行する（docs/02 §2.2）。
- ts-mls は未監査（README に明記）。公開前に外部監査を受ける（docs/05 フェーズ5）。
