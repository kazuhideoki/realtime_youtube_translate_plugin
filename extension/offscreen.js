let activeSession = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== "offscreen") return false;

  if (message.type === "START_TRANSLATION") {
    void startTranslation(message)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => {
        void sendToBackground({
          type: "ERROR",
          tabId: message.tabId,
          error: error.message,
        });
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }

  if (message.type === "STOP_TRANSLATION") {
    stopTranslation(message.reason ?? "停止しました");
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

async function startTranslation(config) {
  stopTranslation("新しい翻訳を開始します");

  const session = {
    tabId: config.tabId,
    pc: null,
    sourceStream: null,
    audioElement: new Audio(),
    transcript: "",
    stopped: false,
  };
  activeSession = session;

  await sendStatus(config.tabId, "タブ音声を接続しています");
  session.sourceStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: config.streamId,
      },
    },
    video: false,
  });

  await sendStatus(config.tabId, "OpenAI session を作成しています");
  const clientSecret = await fetchClientSecret(
    config.sessionEndpoint,
    config.targetLanguage,
  );

  await sendStatus(config.tabId, "WebRTC を接続しています");
  session.pc = new RTCPeerConnection();

  const [audioTrack] = session.sourceStream.getAudioTracks();
  if (!audioTrack) throw new Error("Captured tab stream has no audio track");
  session.pc.addTrack(audioTrack, session.sourceStream);

  session.audioElement.autoplay = true;
  session.audioElement.volume = 1;
  session.pc.ontrack = ({ streams }) => {
    session.audioElement.srcObject = streams[0];
    void session.audioElement.play().catch((error) => {
      void sendToBackground({
        type: "ERROR",
        tabId: config.tabId,
        error: `翻訳音声を再生できません: ${error.message}`,
      });
    });
  };

  session.pc.onconnectionstatechange = () => {
    const state = session.pc?.connectionState;
    if (state) void sendStatus(config.tabId, `WebRTC: ${state}`);
    if (state === "failed" || state === "disconnected") {
      void sendToBackground({
        type: "ERROR",
        tabId: config.tabId,
        error: `WebRTC connection ${state}`,
      });
    }
  };

  const events = session.pc.createDataChannel("oai-events");
  events.onmessage = ({ data }) => handleRealtimeEvent(config.tabId, data);

  const offer = await session.pc.createOffer();
  await session.pc.setLocalDescription(offer);

  const sdpResponse = await fetch(
    "https://api.openai.com/v1/realtime/translations/calls",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientSecret}`,
        "Content-Type": "application/sdp",
      },
      body: offer.sdp,
    },
  );

  if (!sdpResponse.ok) {
    throw new Error(`OpenAI WebRTC call failed: ${await sdpResponse.text()}`);
  }

  await session.pc.setRemoteDescription({
    type: "answer",
    sdp: await sdpResponse.text(),
  });

  await sendStatus(config.tabId, "翻訳音声を再生中");
}

function handleRealtimeEvent(tabId, data) {
  let event;
  try {
    event = JSON.parse(data);
  } catch {
    return;
  }

  if (event.type === "session.output_transcript.delta" && event.delta) {
    if (activeSession) activeSession.transcript += event.delta;
    void sendToBackground({
      type: "TRANSCRIPT_DELTA",
      tabId,
      delta: event.delta,
    });
  }

  if (event.type === "error") {
    void sendToBackground({
      type: "ERROR",
      tabId,
      error: JSON.stringify(event.error ?? event),
    });
  }
}

async function fetchClientSecret(sessionEndpoint, targetLanguage) {
  const response = await fetch(sessionEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ targetLanguage }),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error ?? `Session server failed: ${response.status}`);
  }

  if (!body.value) {
    throw new Error("Session server response did not include a client secret value");
  }

  return body.value;
}

function stopTranslation(reason) {
  if (!activeSession) return;
  const session = activeSession;
  activeSession = null;
  session.stopped = true;

  for (const track of session.sourceStream?.getTracks() ?? []) {
    track.stop();
  }
  session.pc?.close();
  session.audioElement.pause();
  session.audioElement.srcObject = null;

  void sendToBackground({
    type: "STOPPED",
    tabId: session.tabId,
    reason,
  });
}

async function sendStatus(tabId, text) {
  await sendToBackground({
    type: "STATUS",
    tabId,
    text,
  });
}

async function sendToBackground(message) {
  await chrome.runtime.sendMessage({
    source: "offscreen",
    ...message,
  });
}
