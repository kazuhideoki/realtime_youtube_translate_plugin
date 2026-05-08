(() => {
type StartTranslationMessage = {
  target: "offscreen";
  type: "START_TRANSLATION";
  tabId: number;
  streamId: string;
  sessionEndpoint: string;
  targetLanguage: string;
};

type StopTranslationMessage = {
  target: "offscreen";
  type: "STOP_TRANSLATION";
  tabId: number;
  reason?: string;
};

type OffscreenMessage = StartTranslationMessage | StopTranslationMessage;

type ActiveSession = {
  tabId: number;
  pc: RTCPeerConnection | null;
  sourceStream: MediaStream | null;
  audioElement: HTMLAudioElement;
  transcript: string;
  stopped: boolean;
};

type RealtimeEvent = {
  type?: string;
  delta?: string;
  error?: unknown;
};

type SessionServerResponse = {
  value?: string;
  error?: string;
};

type BackgroundMessage =
  | { type: "ERROR"; tabId: number; error: string }
  | { type: "TRANSCRIPT_DELTA"; tabId: number; delta: string }
  | { type: "STOPPED"; tabId: number; reason: string }
  | { type: "STATUS"; tabId: number; text: string };

let activeSession: ActiveSession | null = null;

chrome.runtime.onMessage.addListener((message: OffscreenMessage, sender, sendResponse) => {
  if (!message || message.target !== "offscreen") return false;

  if (message.type === "START_TRANSLATION") {
    void startTranslation(message)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => {
        const messageText = errorMessage(error);
        void sendToBackground({
          type: "ERROR",
          tabId: message.tabId,
          error: messageText,
        });
        sendResponse({ ok: false, error: messageText });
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

async function startTranslation(config: StartTranslationMessage) {
  stopTranslation("新しい翻訳を開始します");

  const session: ActiveSession = {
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
    } as MediaTrackConstraints,
    video: false,
  });

  await sendStatus(config.tabId, "OpenAI session を作成しています");
  const clientSecret = await fetchClientSecret(
    config.sessionEndpoint,
    config.targetLanguage,
  );

  await sendStatus(config.tabId, "WebRTC を接続しています");
  const pc = new RTCPeerConnection();
  session.pc = pc;

  const [audioTrack] = session.sourceStream.getAudioTracks();
  if (!audioTrack) throw new Error("Captured tab stream has no audio track");
  pc.addTrack(audioTrack, session.sourceStream);

  session.audioElement.autoplay = true;
  session.audioElement.volume = 1;
  pc.ontrack = ({ streams }: RTCTrackEvent) => {
    session.audioElement.srcObject = streams[0];
    void session.audioElement.play().catch((error) => {
      void sendToBackground({
        type: "ERROR",
        tabId: config.tabId,
        error: `翻訳音声を再生できません: ${error.message}`,
      });
    });
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (state) void sendStatus(config.tabId, `WebRTC: ${state}`);
    if (state === "failed" || state === "disconnected") {
      void sendToBackground({
        type: "ERROR",
        tabId: config.tabId,
        error: `WebRTC connection ${state}`,
      });
    }
  };

  const events = pc.createDataChannel("oai-events");
  events.onmessage = ({ data }: MessageEvent<string>) => handleRealtimeEvent(config.tabId, data);

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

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

  await pc.setRemoteDescription({
    type: "answer",
    sdp: await sdpResponse.text(),
  });

  await sendStatus(config.tabId, "翻訳音声を再生中");
}

function handleRealtimeEvent(tabId: number, data: string) {
  let event: RealtimeEvent;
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

async function fetchClientSecret(sessionEndpoint: string, targetLanguage: string) {
  const response = await fetch(sessionEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ targetLanguage }),
  });

  const body = (await response.json().catch(() => ({}))) as SessionServerResponse;
  if (!response.ok) {
    throw new Error(body.error ?? `Session server failed: ${response.status}`);
  }

  if (!body.value) {
    throw new Error("Session server response did not include a client secret value");
  }

  return body.value;
}

function stopTranslation(reason: string) {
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

async function sendStatus(tabId: number, text: string) {
  await sendToBackground({
    type: "STATUS",
    tabId,
    text,
  });
}

async function sendToBackground(message: BackgroundMessage) {
  await chrome.runtime.sendMessage({
    source: "offscreen",
    ...message,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
})();
