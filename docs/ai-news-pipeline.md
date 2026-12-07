# AIニュース記事自動生成・自動公開パイプライン

`scripts/ai-news-pipeline/` に実装されている、記事作成から公開までを自動化するパイプラインの説明である。AIが記事を生成してPull Requestを作成し、**ビルド確認に成功すれば自動マージ→本番デプロイ→LINE通知まで人手を介さず行う**（2026-12-06に「PRマージ＝人間の最終承認」運用から切り替え）。リポジトリ変数 `AUTO_MERGE` を `false` にすると従来の手動レビュー運用に戻せる（後述）。

## 全体の流れ

```
毎朝 cron（GitHub Actions） / または手動 workflow_dispatch
  ↓
News Collector（collect.ts）  各ソースを巡回し、data/seen.json未登録の新規ニュースだけ抽出
  ↓
Importance Scoring（score.ts）  Claude Haikuで0〜100点を採点、閾値以上のみ候補化
  ↓
Article Draft Generator（generate.ts）  候補上位をClaude Sonnetで記事化
  ↓
src/content/articles/ へ draft: false で保存
  ↓
GitHub Pull Request作成（1記事1PR、タイトル "AI News Draft: {記事タイトル}"）
  ↓
記事を配置した状態で npm run build → 成功したPRのみ自動マージ（失敗したPRは開いたまま残る）
  ↓
deploy.yml を workflow_call で呼び出し本番デプロイ → 新規記事をLINEへブロードキャスト
```

**重要**: 人間のレビューを経ずに本番公開・LINE配信まで進む。AIによる事実誤認や不適切な表現もそのまま公開されうるため、問題に気づいた場合は該当記事を編集するか `draft: true` にしてpushすること（通常のpushなので `deploy.yml` が起動し反映される）。

## セットアップ

1. `ANTHROPIC_API_KEY` を取得し、GitHub Secretsに登録する（Settings → Secrets and variables → Actions）
2. ローカルで試す場合は、リポジトリ直下に `.env` を作成し `ANTHROPIC_API_KEY=sk-ant-...` を設定する（`.gitignore` 済み）
3. `.github/workflows/ai-news-pipeline.yml` の `schedule` トリガーは、動作確認が済むまでコメントアウトしておくことを推奨する（`workflow_dispatch` は常に使える）

## ローカルでの実行

```bash
npm run pipeline     # collect → score → generate を実行（git操作は一切行わない）
npm run dashboard     # http://localhost:4322 でその日の実行ログを確認（認証なし・ローカル専用）
```

実行結果は以下に出力される。

- `src/content/articles/{日付}-{slug}.md` — 生成された記事（`draft: false`。mainへpushすると即公開されるため、ローカルでビルド確認する際は誤って`git push`しないよう注意）
- `scripts/ai-news-pipeline/data/logs/{日付}.json` — 収集件数・候補数・生成件数・エラー履歴
- `scripts/ai-news-pipeline/data/seen.json` — 収集済みURLの台帳（重複排除・再スコアリング防止用、コミット対象）

## GitHub Actionsでの実行（`.github/workflows/ai-news-pipeline.yml`）

4つのジョブに分かれている。

- **Job1 `pipeline`**: `npm run pipeline` を実行し、`data/seen.json`・`data/logs/*.json` の更新を直接 `main` へpushする（内部ログのためPRレビュー対象にしない）。生成された下書きファイルはartifactとしてJob2へ引き渡す。あわせて自動マージ前の `main` 先頭SHAを出力する（LINE通知の差分元）
- **Job2 `create-prs`**: Job1が出力した下書き件数ぶんだけ動的matrixで並列実行し、下書き1件につき専用ブランチ＋PRを作成する（0件の日はJob2自体がスキップされる）。続けて記事を配置した状態で `npm run build` を実行し、成功した場合のみ `gh pr merge --merge --delete-branch` で自動マージする
- **Job3 `prepare-deploy`**: マージ後の `main` 先頭SHAを取得し、Job1時点から進んでいればデプロイ対象とする（一部のmatrixがビルド失敗しても、マージ済みの記事はデプロイする）
- **Job4 `deploy`**: `.github/workflows/deploy.yml` を `workflow_call` で呼び出す。**`GITHUB_TOKEN` によるマージは `push` イベントを発火させない仕様のため、`deploy.yml` の `push` トリガーには頼れず、この明示的な呼び出しが必須**。マージ前後のSHAを渡すため、LINE通知の新規記事判定も通常のpush時と同じく機能する

### 自動公開の停止（手動レビュー運用への切り替え）

GitHubの Settings → Secrets and variables → Actions → **Variables** でリポジトリ変数 `AUTO_MERGE` を `false` に設定すると、Job2のビルド確認・自動マージとJob3/Job4がスキップされ、PR作成までで止まる（変数未設定または `false` 以外なら自動公開）。コード変更なしで切り替えられる。

## スマホでの確認運用

自動公開後に内容を確認したい場合や、ビルド失敗・自動マージ停止中にPRが残った場合に備え、GitHub Mobileアプリ（iOS/Android）で以下を設定しておくとよい。

1. アプリをインストールし、同じGitHubアカウントでログイン
2. リポジトリページ右上の「Watch」→「All Activity」（またはPull requestsを含むカスタム設定）
3. github.com の Settings → Notifications で、通知の配信方法に「GitHub Mobile」（プッシュ通知）が含まれていることを確認
4. アプリ内 Settings → Notifications でプッシュ通知をON（OS側の通知許可も確認）

**開いたまま残っているPRは、ビルド失敗か自動マージ停止中のもの**である。「Files changed」で内容を確認し、手動でマージ（＝公開。手動マージは通常の `push` として `deploy.yml` が起動する）またはクローズすること。

## 収集元と既知の制約

`scripts/ai-news-pipeline/src/sources.ts` に一覧がある。実装時に各URLの疎通確認を行ったが、以下は自動収集できないことを確認しているため `enabled: false` にしてある（今後HTMLスクレイピング等の別実装が必要）。

| ソース | 状態 | 理由 |
| --- | --- | --- |
| Anthropic News | 無効 | 公式RSSフィード未提供（404） |
| xAI Blog | 無効 | bot対策と思われる403応答 |

「GitHub Trending AI」は公式フィードが存在しないため、GitHub Search API（`topic:ai` かつ直近作成・スター数順）による近似値で代替している。

## コスト目安・上限

Claude API公式料金（2026-08-07時点、`https://claude.com/pricing`）は以下の通り。

| モデル | 入力 | 出力 |
| --- | --- | --- |
| Haiku 4.5（スコアリング用） | $1 / MTok | $5 / MTok |
| Sonnet 5（記事生成用、〜2026/8/31導入価格） | $2 / MTok | $10 / MTok |
| Sonnet 5（2026/9/1以降の通常価格） | $3 / MTok | $15 / MTok |

想定トークン数（スコアリング: 入力約900+出力約150、生成: 入力約1,100+出力約1,200）で試算すると、通常運用では**1日あたり十数円、月あたり数百円程度**に収まる見込み。

### コスト暴走を防ぐ仕組み（実装済み）

収集元の不具合・フィード仕様変更等でAPI呼び出し件数が異常に増えないよう、以下の上限を設けている。

- **`MAX_ITEMS_SCORED_PER_RUN`**（既定60件、環境変数で変更可）: 1回の実行でスコアリングする件数の上限。超過分はAPIを呼ばずスキップし、ログに記録する
- **`MAX_DRAFTS_PER_DAY`**（既定1件、環境変数で変更可。2026-09-28に3件→1件へ変更）: 記事生成（Sonnet）を呼び出す件数の上限
- **要約テキストの切り詰め**（`collect.ts`、500文字）: 記事全文をsummaryとして返すフィードがあっても、プロンプトサイズが青天井にならないようにする
- **出力トークン上限の分離**（`claude-client.ts`）: スコアリングは`max_tokens: 300`、記事生成は`max_tokens: 4096`に固定し（2026-12-07に2048から引き上げ。箇条書き・段落区切りを含むMarkdown本文で出力が長くなり、JSONが途中で切れて生成失敗するのを防ぐため。1件あたりの最悪コスト増は約$0.03＝約5円）、1件あたりの最悪コストを既知の値にする
- **`concurrency`設定**（`ai-news-pipeline.yml`）: 手動実行と定期実行が同時に走ってAPI課金が二重発生することを防ぐ
- **収集の直近日数フィルタ**（`COLLECT_LOOKBACK_DAYS`、既定3日）: 実装中に「OpenAIの全期間アーカイブ（1,113件）を毎回スコアリングしてしまう」不具合を実際に発見し修正した際に追加。フィードが全期間のアーカイブを返しても直近分のみに絞る

これらの上限がすべて働いた場合の**理論上の1日あたり絶対上限**（実際の出力はこれよりかなり小さいことがほとんど）。下表は `MAX_DRAFTS_PER_DAY` が3件だった当時の試算のため、現在の既定1件では生成分のコストが約1/3になり、実際の上限はこれより低い:

| 期間 | 1日の絶対上限 | 1ヶ月の絶対上限 |
| --- | --- | --- |
| 〜2026/8/31（Sonnet導入価格） | 約$0.21（約32円） | 約$6.4（約960円） |
| 2026/9/1〜（Sonnet通常価格） | 約$0.25（約37円） | 約$7.4（約1,120円） |

コード側の対策とは別に、**Anthropic Console（`platform.claude.com`）でAPIキーに月次予算アラート・上限を設定しておくことを強く推奨する**。これはAnthropic側で強制される最終防御線であり、コード側の不具合とは独立して機能する。

## 品質担保の仕組み

- 生成プロンプトで単なる翻訳・転載を明示的に禁止し、「KusaBase視点の考察」セクションを必須にしている
- 記事構成は「この記事のポイント（要点3つ）→ニュース概要→何が変わったのか→こんな使い方ができる→KusaBase視点の考察→今後の予測」で固定し、見出しは `generate.ts` 側で付与する。「こんな使い方ができる」では立場の異なる具体的な活用シーンを2〜3個描かせ、読者が自分ならどう使うかを想像できる記事にする（発表にない機能を事実のように書かないよう、推測と分かる表現を指示している）
- 長くなりすぎないよう、本文全体1,200〜1,800字程度とセクションごとの文字数目安をプロンプトで指定している
- 読みやすさのため、プロンプトで「1段落2〜3文・段落間は空行」「3項目以上は箇条書き」等を指示したうえで、AIがルールを守らなかった場合の保険として `formatSectionBody()`（`generate.ts`）が本文を整形する。150字を超える段落の句点での分割、本文中の見出しの `###` への統一（記事全体の見出し階層を崩さないため）を行い、箇条書き・表・コードブロックには手を加えない
- 生成結果はMarkdown文字列ではなくJSON構造で受け取り、`src/content/config.ts` と同期させたZodスキーマ（frontmatter）と本文構造のスキーマ（要点がちょうど3個・全セクションが空でないこと）でバリデーションしてから書き出す。バリデーション失敗時はPRを作らずエラーログに記録する
- `draft: false` で生成するため、公開後の記事ページに「AI下書き」等の内部向け注記が出ないよう、`author` は既存記事と同じ通常表記（`KusaBase AI Lab編集部`）にしている。自動公開のため公開前の人間レビューは行わない（必要に応じて `AUTO_MERGE=false` で手動レビュー運用に戻す）

## 将来拡張

`collect.ts` / `score.ts` / `generate.ts` を独立モジュール化してあるため、将来的に以下を追加する場合もこの構造を流用できる（今回は未実装）。

- 週刊AIまとめ自動生成
- ニュースレター生成
- X / LinkedIn投稿生成
- AIエージェントランキング生成
- Medical AIレポート生成
