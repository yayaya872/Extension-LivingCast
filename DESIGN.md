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


## v0.3.0 章立て・分岐・結末

設定フェーズで構想を受け取り、世界・キャラ・場所に加えて5〜8章の章立て、
各章の分岐条件、3〜5本の結末候補を登録する。章立ては台本ではなく羅針盤。

- 本編へ注入するのは現在章の目的・葛藤・転換点・分岐条件・保留条件・
  ルートフラグだけ。未来章と結末は最終章まで出さない。
- 場面終了時のサブモデルが、選択・関係状態・境界・約束・秘密・証拠・
  期限・進行中の糸から分岐条件とフラグを判定する。
- 章の目的または転換点が実際に解決した時だけ次章へ進む。
- 想定外の行動は分岐として記録し、残りの章立てを組み替える。
- 物語タブで現在章、分岐条件、フラグ、章立て、結末候補、分岐履歴を管理する。
