(() => {
const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";
const SESSION_ENDPOINT = "http://127.0.0.1:8787/session";
const TARGET_LANGUAGE = "ja";

type ExtensionResponse = {
  ok: boolean;
  error?: string;
  running?: boolean;
  answerSdp?: string;
};

type RuntimeMessage =
  | {
      type: "CREATE_TRANSLATION_ANSWER";
      offerSdp?: string;
    }
  | {
      source: "offscreen";
      type: "STATUS";
      tabId: number;
      text: string;
    }
  | {
      source: "offscreen";
      type: "TRANSCRIPT_DELTA";
      tabId: number;
      delta: string;
    }
  | {
      source: "offscreen";
      type: "ERROR";
      tabId: number;
      error: string;
    }
  | {
      source: "offscreen";
      type: "STOPPED";
      tabId: number;
      reason?: string;
    };

type SessionInfo = {
  startedAt: number;
  title: string;
};

const sessionsByTab = new Map<number, SessionInfo>();
let creatingOffscreenDocument: Promise<void> | null = null;

chrome.action.onClicked.addListener(async (tab) => {
  try {
    if (!tab.id || !tab.url || !isYouTubeUrl(tab.url)) {
      await setBadge("!", "#b45309");
      return;
    }

    await ensureContentScript(tab.id);
    const response = (await chrome.tabs.sendMessage(tab.id, {
      type: "YT_TRANSLATE_TOGGLE",
    })) as ExtensionResponse | undefined;
    if (!response?.ok) {
      throw new Error(response?.error ?? "content script did not toggle translation");
    }
    await setBadge(response.running ? "ON" : "", response.running ? "#15803d" : "#4b5563");
  } catch (error) {
    console.error("[background] action failed", error);
    await setBadge("ERR", "#b91c1c");
    if (tab.id) await notifyTab(tab.id, "error", errorMessage(error));
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleRuntimeMessage(message as RuntimeMessage | undefined, sender)
    .then((response) => sendResponse(response ?? { ok: true }))
    .catch((error) => {
      console.error("[background] runtime message failed", error);
      sendResponse({ ok: false, error: errorMessage(error) });
    });
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (sessionsByTab.has(tabId)) {
    void stopTab(tabId, "タブが閉じられました");
  }
});

async function startTab(tab: chrome.tabs.Tab & { id: number }) {
  await setBadge("...", "#2563eb");
  await ensureContentScript(tab.id);
  await notifyTab(tab.id, "status", "タブ音声を取得しています");
  await ensureOffscreenDocument();

  const streamId = await getMediaStreamId(tab.id);

  sessionsByTab.set(tab.id, {
    startedAt: Date.now(),
    title: tab.title ?? "YouTube",
  });

  const response = (await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "START_TRANSLATION",
    tabId: tab.id,
    streamId,
    sessionEndpoint: SESSION_ENDPOINT,
    targetLanguage: TARGET_LANGUAGE,
  })) as ExtensionResponse | undefined;

  if (!response?.ok) {
    sessionsByTab.delete(tab.id);
    throw new Error(response?.error ?? "offscreen document did not start");
  }

  await setBadge("ON", "#15803d");
  await chrome.action.setTitle({
    tabId: tab.id,
    title: "Stop realtime YouTube translation",
  });
}

async function stopTab(tabId: number, reason: string) {
  sessionsByTab.delete(tabId);
  await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "STOP_TRANSLATION",
    tabId,
    reason,
  }).catch(() => undefined);
  await notifyTab(tabId, "stopped", reason).catch(() => undefined);
  await chrome.action.setTitle({
    tabId,
    title: "Start realtime YouTube translation",
  }).catch(() => undefined);
  await setBadge("", "#4b5563");
}

async function handleRuntimeMessage(
  message: RuntimeMessage | undefined,
  sender: chrome.runtime.MessageSender,
): Promise<ExtensionResponse> {
  if (message?.type === "CREATE_TRANSLATION_ANSWER") {
    if (!sender.tab?.url || !isYouTubeUrl(sender.tab.url)) {
      throw new Error("YouTube tab is required");
    }
    return createTranslationAnswer(message.offerSdp);
  }

  if (!message || message.source !== "offscreen") return { ok: true };
  const tabId = message.tabId;

  if (message.type === "STATUS") {
    await notifyTab(tabId, "status", message.text);
    return { ok: true };
  }

  if (message.type === "TRANSCRIPT_DELTA") {
    await chrome.tabs.sendMessage(tabId, {
      type: "YT_TRANSLATE_TRANSCRIPT_DELTA",
      delta: message.delta,
    });
    return { ok: true };
  }

  if (message.type === "ERROR") {
    sessionsByTab.delete(tabId);
    await setBadge("ERR", "#b91c1c");
    await notifyTab(tabId, "error", message.error);
    return { ok: true };
  }

  if (message.type === "STOPPED") {
    sessionsByTab.delete(tabId);
    await notifyTab(tabId, "stopped", message.reason ?? "停止しました");
    await setBadge("", "#4b5563");
    return { ok: true };
  }

  return { ok: true };
}

async function createTranslationAnswer(offerSdp: string | undefined): Promise<ExtensionResponse> {
  if (!offerSdp) throw new Error("offer SDP is required");

  const sessionResponse = await fetch(SESSION_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ target_language: TARGET_LANGUAGE }),
  });
  if (!sessionResponse.ok) {
    throw new Error(`session server failed: ${sessionResponse.status} ${await sessionResponse.text()}`);
  }

  const session = (await sessionResponse.json()) as {
    client_secret?: { value?: string };
    value?: string;
  };
  const clientSecret = session?.client_secret?.value ?? session?.value;
  if (!clientSecret) throw new Error("session response did not include a client secret");

  const answerResponse = await fetch("https://api.openai.com/v1/realtime/translations/calls", {
    method: "POST",
    headers: {
      authorization: `Bearer ${clientSecret}`,
      "content-type": "application/sdp",
      accept: "application/sdp",
    },
    body: offerSdp,
  });

  if (!answerResponse.ok) {
    throw new Error(`OpenAI WebRTC failed: ${answerResponse.status} ${await answerResponse.text()}`);
  }

  return { ok: true, answerSdp: await answerResponse.text() };
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  const contexts = (await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  })) as chrome.runtime.ExtensionContext[];
  if (contexts.length > 0) return;

  if (!creatingOffscreenDocument) {
    creatingOffscreenDocument = chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ["AUDIO_PLAYBACK", "USER_MEDIA", "WEB_RTC"],
      justification: "Capture YouTube tab audio, send it through WebRTC, and play translated audio.",
    });
  }

  await creatingOffscreenDocument;
  creatingOffscreenDocument = null;
}

async function ensureContentScript(tabId: number) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "YT_TRANSLATE_PING" });
    return;
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
  }
}

async function notifyTab(tabId: number, kind: "status" | "error" | "stopped", text: string) {
  await chrome.tabs.sendMessage(tabId, {
    type: "YT_TRANSLATE_STATUS",
    kind,
    text,
  });
}

async function getMediaStreamId(tabId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(streamId);
    });
  });
}

function isYouTubeUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.hostname === "www.youtube.com" || parsed.hostname === "m.youtube.com";
  } catch {
    return false;
  }
}

async function setBadge(text: string, color: string) {
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
})();
