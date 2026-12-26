# Okuru

ブラウザからブラウザへ、ファイルを直接送るアプリ（OneSend風）。サーバーにファイルを置かない。

- 送る側：ログイン（`ALLOWED_EMAIL` のアカウントだけ）→ ファイルを選ぶ → QRコード／6けたのコードを見せる
- 受け取る側：ログイン不要。iPhoneのカメラでQRを読むか、「受け取る」でコードを入れる
- 受け取る前に送る側が許可（「確認なしで送る」でオフにもできる）、PIN（4〜8けた）もかけられる
- 同時に複数の端末へ送れる。合計2GBまで（受け取る側はメモリにためるため）
- 受け取ったファイルは「保存」か「共有」（写真アプリに入れるときは共有→画像を保存）

しくみ
- 画面：GitHub Pages（`index.html` / `app.js`）
- つなぐための合図（SDP・ICE候補・PIN）だけ Supabase「quruquruyuki's Project」の Realtime broadcast（チャンネル `okuru-<コード>`）を通る。データベースの表は使わない
- ファイルの中身は WebRTC DataChannel（DTLSで暗号化）で端末どうしを直接流れる
- Edge Function `okuru`：ログイン確認と通信経路（STUN／TURN）を返すだけ
- 任意：Supabase のシークレットに `CF_TURN_KEY_ID` と `CF_TURN_API_TOKEN`（Cloudflare Realtime TURN）を入れると、携帯回線どうしなどSTUNだけではつながらない組み合わせでも中継経由で届く

動作確認：`?test=1` を付けると合図を同じブラウザ内の BroadcastChannel でやりとりする（ログイン不要）

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
