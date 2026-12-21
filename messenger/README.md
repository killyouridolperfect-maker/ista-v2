# Mitsu（仮称）— プライバシー特化メッセンジャー

電話番号もユーザーIDも持たない、量子耐性の端末間暗号化（E2EE）メッセンジャーの設計と実装。

- 暗号: MLS（RFC 9420）＋ X-Wing（X25519 ＋ ML-KEM-768）
- サーバー: Cloudflare Workers ＋ D1 ＋ R2。暗号文とランダムIDだけを中継し、14日で削除
- クライアント: TypeScript（React ＋ Vite）。PWA から始めて Android・iOS へ
- AI 機能は端末の中だけで動かす

## 状況

| フェーズ | 内容 | 状況 |
|---|---|---|
| 0 | 暗号ライブラリの検証 | 完了（[spike/RESULTS.md](spike/RESULTS.md)） |
| 1 | 土台（プロトコル・中継サーバー・同期エンジン） | 7枚中3枚完了（P1-1 雛形と CI、P1-2 身元と安全番号、P1-3 MLS ラッパー） |
| 2 | PWA の MVP | 未着手 |

## ドキュメント

[docs/00-overview.md](docs/00-overview.md) から読む。実装ルールは [CLAUDE.md](CLAUDE.md)。

まだ開発中で、外部のセキュリティ監査を受けていない。実際の秘密のやり取りには使わないこと。
