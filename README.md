# Realtime YouTube Translate Plugin MVP

YouTube の動画音声を OpenAI Realtime Translation に WebRTC で送り、翻訳後の日本語音声だけを再生する Chrome/Brave 拡張の MVP です。

## 構成

- `server/session-server.mts`: `.env` の `OPENAI_API_KEY` を読み、短命の translation client secret を発行するローカルサーバー
- `extension/background.ts`: 短命 client secret の取得と OpenAI WebRTC SDP 交換
- `extension/offscreen.ts`: 以前の `tabCapture` 実験用。MVP の通常利用では使いません。
- `extension/content.ts`: YouTube 上の開始/停止 UI、動画音声 capture、翻訳音声再生、翻訳 transcript overlay
- `dist/extension/*.js` / `dist/server/*.mjs`: `npm run build` で生成され、Chrome と Node が実行するファイル

## 起動

```sh
npm run start
```

`start` は先に TypeScript をビルドしてからサーバーを起動します。

サーバーは既定で `http://127.0.0.1:8787` に起動します。

## Brave での読み込み

1. Brave で `brave://extensions` を開く。
2. Developer mode を有効にする。
3. `Load unpacked` でこのリポジトリの `dist/extension/` を選ぶ。
4. YouTube の英語動画を開く。
5. ページ下部に出る `翻訳開始` を押す。拡張アイコンからでも同じ操作ができます。
6. 停止するときは `翻訳停止` を押す。

## MVP の仕様

- 元音声は YouTube の `<video>` を一時的にミュートし、翻訳音声だけを再生します。
- 映像と翻訳音声の遅延補正はしません。
- 翻訳字幕は確認用の transcript overlay です。
