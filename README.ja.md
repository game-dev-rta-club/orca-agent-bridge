# GitHub Agent Bridge for Orca

[English](README.md) · 日本語 · [設定とトラブルシューティング（英語）](docs/guide.md) · [MIT](LICENSE)

GitHub のプルリクエスト（PR）に人がコメントすると、その PR を作った Orca のチャットに届きます。返答が必要な PR を bot の「対応が必要」にまとめたり、特定のキーワードを含むコメントを集めたりできます。

![スキルの導入画面と、コメントの通知先・返答待ちの PR を設定する画面。表示はサンプルです](docs/overview.png)

macOS 向けのコミュニティ製プラグインです。**初期状態では監視はオフです。** 対象のリポジトリと使う機能を選んでから監視を始めます。

## インストール

Orca 1.4.314 以降を使います。監視する Mac では、Node.js 22.14 以降、Orca CLI、GitHub.com にログインした [GitHub CLI](https://cli.github.com/) をプラグインから実行できるようにします。

1. Orca の **Settings → Plugins** で **GitHub Agent Bridge** を検索します。**Add plugin → From a Git URL…** に `https://github.com/game-dev-rta-club/orca-agent-bridge` を入力しても導入できます。
2. 公開者が **game-dev-rta-club** であることと、要求される権限を確認して有効にします。右サイドバーで **GitHub Bridge** を開きます。
3. **全体 → エージェントの管理** の「スキル全文」で内容を確認し、使っている Codex または Claude Code の「導入」を押します。この Mac のユーザー単位で[スキル](skills/github-agent-bridge-pr-marker/SKILL.md)が入ります。導入後は新しいチャットを開きます。

**PR を投稿する前に、チャット ID を共有してよいか確認してください。** スキルはエージェントに、名前と Orca のチャット ID を PR 本文に記録するよう指示します。本文の Markdown を読める人には ID が見えます。公開リポジトリでは誰でも確認できます。コメントやレビューには ID を付けません。スキルは監視対象外の PR でも働くことがあります。

## まず 1 つのリポジトリで使う

**監視を有効にする Mac は 1 台だけ**にします。ほかの Mac ではスキルを導入し、監視はオフのままにします。別の Mac に通知を届ける場合は Orca でペアリングしておきます。

1. `gh api user --jq .login` でログイン名を確認します。[設定例](examples/single-account.json)を自分だけが読める場所に `~/.config/github-agent-bridge/config.json` として保存します。設定がすでにある場合はそれを使います。
2. 設定例の `example-human` 3 か所をログイン名に置き換え、`include` に監視したい `所有者/リポジトリ名` を 1 つ指定します。エージェント専用のアカウントがある場合は[別アカウント用の設定例](examples/config.json)を使い、`agents` にそのログイン名を入れます。トークンは記入しません。
3. **Settings → Plugins → GitHub Agent Bridge** に、設定ファイルと状態の保存先の絶対パスを入力します。下のコマンドで、入力例をこの順番で表示できます。

```sh
printf '%s\n' "$HOME/.config/github-agent-bridge/config.json" "$HOME/.local/state/github-agent-bridge"
```

4. サイドバーを再読み込みし、監視対象を確認します。コメントを送るには「担当エージェントに通知する」をオンにします。返答待ちの PR を管理するには「自分の返答待ちのPRを管理する」をオンにして「PRを管理するbot」を選びます。項目が灰色の場合は監視する Mac にもスキルを導入してください。
5. プラグイン設定の **Monitor GitHub on this computer** をオンにします。最終確認時刻や警告はステータスバーから確認できます。

`include` が空の配列なら監視対象はありません。項目自体を省略すると、今後追加されるものも含めて、アカウントからアクセスできる**すべてのリポジトリ**が対象になります。`exclude` による除外が優先されます。

## 権限と送信先

プラグインは Mac のユーザー権限で動く **trusted worker** です。Orca に要求する権限は `settings:own` と `storage:own` です。ローカルファイルの読み書きやコマンドの実行もできます。`gh` で対象の PR を読み、Orca CLI で宛先を確認して通知します。非公開リポジトリのコメントやリンクも担当チャットや指定した bot に届くため、ペアリング先を含めて共有してよい宛先を選んでください。GitHub から届く文章は外部の投稿として扱ってください。

「届いたら👀を付ける」をオンにすると、GitHub に自分のアカウントでリアクションを付けます。初期状態はオフです。監視機能が GitHub に催促のコメントを自動投稿することはありません。サイドバーは [11 言語](docs/guide.md#github-bridge-panel)に対応し、エージェントに送る定型文は英語です。

## 停止と削除

最初に **Monitor GitHub on this computer** をオフにします。進行中の処理は完了することがあります。各 Mac の「エージェントの管理」で「−」を押し、「スキルを外す」で確認してからプラグインを無効化または削除します。スキルを外しただけでは監視は止まりません。投稿済みの ID、配信済みのメッセージ、bot の項目、設定と配信履歴は残ります。再開する場合は状態の保存先を維持してください。

詳しい設定、更新方法やトラブルシューティングは[ガイド（英語）](docs/guide.md)にまとめています。
