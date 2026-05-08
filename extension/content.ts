(() => {
  type StatusKind = "status" | "error" | "stopped";

  type ContentMessage =
    | { type: "YT_TRANSLATE_PING" }
    | { type: "YT_TRANSLATE_STATUS"; kind: StatusKind; text: string }
    | { type: "YT_TRANSLATE_TRANSCRIPT_DELTA"; delta: string }
    | { type: "YT_TRANSLATE_TOGGLE" };

  type TranslationAnswerResponse = {
    ok: boolean;
    error?: string;
    answerSdp?: string;
  };

  type CurrentSession = {
    pc: RTCPeerConnection;
    outputAudio: HTMLAudioElement;
    capturedStream: MediaStream;
    video: HTMLVideoElement;
    previousMuted: boolean;
    previousVolume: number;
  };

  type RealtimeEvent = {
    type?: string;
    delta?: string;
    error?: {
      message?: string;
    };
  };

  function requireElement<T extends Element>(element: T | null, description: string): T {
    if (!element) throw new Error(`${description} was not found`);
    return element;
  }

  if (window.__ytRealtimeTranslateMvpLoaded) return;
  window.__ytRealtimeTranslateMvpLoaded = true;

  const overlay = document.createElement("div");
  overlay.id = "yt-realtime-translate-mvp";
  overlay.innerHTML = `
    <div class="yt-rt-header">
      <span class="yt-rt-state">
        <span class="yt-rt-dot"></span>
        <span class="yt-rt-status">待機中</span>
      </span>
      <button class="yt-rt-toggle" type="button">翻訳開始</button>
    </div>
    <div class="yt-rt-text"></div>
  `;

  const style = document.createElement("style");
  style.textContent = `
    #yt-realtime-translate-mvp {
      position: fixed;
      left: 50%;
      bottom: 88px;
      z-index: 2147483647;
      width: min(860px, calc(100vw - 32px));
      transform: translateX(-50%);
      padding: 12px 14px;
      border: 1px solid rgba(255, 255, 255, 0.22);
      border-radius: 8px;
      background: rgba(7, 11, 18, 0.86);
      color: #f8fafc;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 18px;
      line-height: 1.5;
      box-shadow: 0 14px 32px rgba(0, 0, 0, 0.35);
      opacity: 0.92;
      pointer-events: auto;
      transition: opacity 160ms ease;
    }

    #yt-realtime-translate-mvp.yt-rt-visible {
      opacity: 0.96;
    }

    #yt-realtime-translate-mvp .yt-rt-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 6px;
      color: #cbd5e1;
      font-size: 12px;
      line-height: 1.2;
    }

    #yt-realtime-translate-mvp .yt-rt-state {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    #yt-realtime-translate-mvp .yt-rt-dot {
      flex: 0 0 auto;
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: #64748b;
    }

    #yt-realtime-translate-mvp[data-kind="status"] .yt-rt-dot {
      background: #38bdf8;
    }

    #yt-realtime-translate-mvp[data-kind="error"] .yt-rt-dot {
      background: #ef4444;
    }

    #yt-realtime-translate-mvp[data-kind="stopped"] .yt-rt-dot {
      background: #94a3b8;
    }

    #yt-realtime-translate-mvp .yt-rt-toggle {
      flex: 0 0 auto;
      min-width: 88px;
      height: 28px;
      border: 1px solid rgba(148, 163, 184, 0.45);
      border-radius: 6px;
      background: #f8fafc;
      color: #0f172a;
      font: 600 12px/1 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      cursor: pointer;
    }

    #yt-realtime-translate-mvp .yt-rt-toggle:disabled {
      cursor: wait;
      opacity: 0.65;
    }

    #yt-realtime-translate-mvp .yt-rt-text {
      min-height: 1.5em;
      max-height: 7.5em;
      overflow: hidden;
      text-shadow: 0 2px 4px rgba(0, 0, 0, 0.5);
      white-space: pre-wrap;
      word-break: break-word;
    }
  `;

  document.documentElement.append(style, overlay);

  const statusEl = requireElement(overlay.querySelector<HTMLElement>(".yt-rt-status"), "status element");
  const textEl = requireElement(overlay.querySelector<HTMLElement>(".yt-rt-text"), "text element");
  const toggleButton = requireElement(
    overlay.querySelector<HTMLButtonElement>(".yt-rt-toggle"),
    "toggle button",
  );

  let transcript = "";
  let hideTimer: number | null = null;
  let running = false;
  let busy = false;
  let currentSession: CurrentSession | null = null;

  toggleButton.addEventListener("click", () => {
    void toggleTranslation();
  });

  async function toggleTranslation(): Promise<boolean | undefined> {
    if (busy) return;
    busy = true;
    toggleButton.disabled = true;
    toggleButton.textContent = running ? "停止中" : "開始中";
    try {
      if (running) {
        stopElementCapture("ユーザーが停止しました");
      } else {
        await startElementCapture();
      }
    } catch (error) {
      failElementCapture(errorMessage(error));
    } finally {
      busy = false;
      toggleButton.disabled = false;
      updateToggleLabel();
    }

    return running;
  }

  chrome.runtime.onMessage.addListener((message: ContentMessage, sender, sendResponse) => {
    if (message.type === "YT_TRANSLATE_PING") {
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === "YT_TRANSLATE_STATUS") {
      setStatus(message.kind, message.text);
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === "YT_TRANSLATE_TRANSCRIPT_DELTA") {
      appendTranscript(message.delta);
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === "YT_TRANSLATE_TOGGLE") {
      void toggleTranslation()
        .then((isRunning) => sendResponse({ ok: true, running: Boolean(isRunning) }))
        .catch((error) => {
          const message = errorMessage(error);
          setStatus("error", message);
          sendResponse({ ok: false, error: message, running: false });
        });
      return true;
    }

    return false;
  });

  async function startElementCapture() {
    const video = document.querySelector("video");
    if (!video) throw new Error("YouTube video element was not found");
    if (typeof video.captureStream !== "function") {
      throw new Error("This browser does not support HTMLVideoElement.captureStream()");
    }

    setStatus("status", "動画音声を取得しています");
    transcript = "";
    textEl.textContent = "動画音声を取得しています";

    const capturedStream = video.captureStream();
    const audioTracks = capturedStream.getAudioTracks();
    if (audioTracks.length === 0) {
      throw new Error("The video stream did not expose an audio track");
    }

    const previousMuted = video.muted;
    const previousVolume = video.volume;
    video.muted = true;
    video.volume = 0;

    const pc = new RTCPeerConnection();
    const outputAudio = new Audio();
    outputAudio.autoplay = true;

    currentSession = {
      pc,
      outputAudio,
      capturedStream,
      video,
      previousMuted,
      previousVolume,
    };

    audioTracks.forEach((track: MediaStreamTrack) => pc.addTrack(track, capturedStream));

    pc.ontrack = (event) => {
      outputAudio.srcObject = event.streams[0];
      void outputAudio.play().catch((error) => {
        failElementCapture(`翻訳音声の再生に失敗しました: ${error.message}`);
      });
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        stopElementCapture(`WebRTC connection ${pc.connectionState}`);
      }
    };

    const dataChannel = pc.createDataChannel("oai-events");
    dataChannel.addEventListener("open", () => setStatus("status", "翻訳音声を再生中"));
    dataChannel.addEventListener("message", (event) => handleRealtimeEvent(event.data));

    setStatus("status", "OpenAI WebRTC を接続しています");
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const response = (await chrome.runtime.sendMessage({
      type: "CREATE_TRANSLATION_ANSWER",
      offerSdp: offer.sdp,
    })) as TranslationAnswerResponse | undefined;
    if (!response?.ok) throw new Error(response?.error ?? "OpenAI SDP exchange failed");

    await pc.setRemoteDescription({ type: "answer", sdp: response.answerSdp });
    running = true;
    updateToggleLabel();
  }

  function stopElementCapture(reason?: string) {
    if (!currentSession) {
      running = false;
      setStatus("stopped", reason ?? "停止しました");
      return;
    }

    cleanupCurrentSession();
    running = false;
    setStatus("stopped", reason ?? "停止しました");
  }

  function failElementCapture(message: string) {
    cleanupCurrentSession();
    running = false;
    setStatus("error", message);
  }

  function cleanupCurrentSession() {
    if (!currentSession) return;
    const session = currentSession;
    currentSession = null;
    session.capturedStream.getTracks().forEach((track) => track.stop());
    if (session.pc.connectionState !== "closed") session.pc.close();
    session.outputAudio.pause();
    session.outputAudio.srcObject = null;
    session.video.muted = session.previousMuted;
    session.video.volume = session.previousVolume;
  }

  function handleRealtimeEvent(rawEvent: string) {
    let event: RealtimeEvent;
    try {
      event = JSON.parse(rawEvent);
    } catch {
      return;
    }

    if (event.type === "session.output_transcript.delta" && event.delta) {
      appendTranscript(event.delta);
      return;
    }

    if (event.type === "error") {
      failElementCapture(event.error?.message ?? "OpenAI Realtime error");
    }
  }

  function setStatus(kind: StatusKind, text: string) {
    overlay.dataset.kind = kind;
    statusEl.textContent = text;
    overlay.classList.add("yt-rt-visible");

    if (kind === "stopped") {
      running = false;
      transcript = "";
      textEl.textContent = "";
      clearHideTimer();
    } else if (kind === "error") {
      running = false;
      textEl.textContent = text;
      clearHideTimer();
    } else {
      running = true;
      if (!textEl.textContent) textEl.textContent = text;
      clearHideTimer();
    }

    updateToggleLabel();
  }

  function appendTranscript(delta: string) {
    clearHideTimer();
    running = true;
    overlay.dataset.kind = "status";
    statusEl.textContent = "翻訳中";
    overlay.classList.add("yt-rt-visible");
    transcript = (transcript + delta).slice(-700);
    textEl.textContent = transcript.trimStart();
    updateToggleLabel();
  }

  function scheduleHide() {
    clearHideTimer();
    hideTimer = window.setTimeout(() => {
      overlay.classList.remove("yt-rt-visible");
    }, 3000);
  }

  function clearHideTimer() {
    if (!hideTimer) return;
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }

  function updateToggleLabel() {
    if (busy) return;
    toggleButton.textContent = running ? "翻訳停止" : "翻訳開始";
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
})();
