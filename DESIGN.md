# Living Cast 設計

Cast Memory v2.7.0 をフォークした新拡張。Cast Memory 本体は凍結する。

## 核

- 初回セットアップ：提案 → 修正 → 開始ボタン → 確認 → 登録 → 設定会話を隠して本編開始。
- 動的プロンプト：宣言ルールは拡張が持ち、フェーズと状態に応じて必要な部品だけ注入する。
- 関係状態：親しさ・信頼・好意・欲求・警戒・身体的距離の許容を分け、数値はUI、モデルには言葉で渡す。
- 自主性：ほしいもの、守りたいもの、問題、次の一手をキャラごとに持つ。
- Living World：疑い、約束、期限、第三者、危険を進行中の糸として持ち、熟したものを1つだけ因果で表に出す。
- 記憶：Cast Memory のキャラ別主観記憶、情報非対称性、書込済み範囲だけ隠す方式を引き継ぐ。

## 更新

場面終了時のサブモデル書き込みで、記憶、関係状態の増減、自主性、進行中の糸を同じ1回で更新する。
増減には上限を付け、1場面で初対面から恋人級へ跳ばないようにする。

## 移行

`cast_memory` があり `living_cast` が無いチャットでは、旧データを複製して移行する。
旧データは消さない。同時有効化は二重注入になるため避ける。


## v0.2.0 UI

The fork-era sheet, location float, and consultation window were removed. Living Cast now has one launcher and a dedicated five-tab app for setup, characters/parameters, memory, living world, and settings.


## v0.2.1 setup parked

The initial setup phase is disabled in UI, banner, and prompt injection while conventional character creation, memory, relationship state, and living-world threads are tested. Legacy setup state is normalized back to conventional play and hidden setup messages are restored.
