import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

loadEnv();

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8787);
const MODEL = process.env.OPENAI_TRANSLATION_MODEL ?? "gpt-realtime-translate";
const DEFAULT_TARGET_LANGUAGE = process.env.TARGET_LANGUAGE ?? "ja";

type JsonPayload = Record<string, unknown>;

type ClientSecretResult = {
  status: number;
  body: JsonPayload;
};

function loadEnv(): void {
  const envPath = resolve(process.cwd(), ".env");
  let contents = "";
  try {
    contents = readFileSync(envPath, "utf8");
  } catch {
    return;
  }

  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const equalsAt = trimmed.indexOf("=");
    if (equalsAt === -1) continue;
    const key = trimmed.slice(0, equalsAt).trim();
    let value = trimmed.slice(equalsAt + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        req.destroy(new Error("Request body is too large"));
      }
    });
    req.on("end", () => resolveBody(body));
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, statusCode: number, payload: JsonPayload): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function requestSafetyIdentifier(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? "local";
  return `local-extension-${Buffer.from(remote).toString("base64url").slice(0, 16)}`;
}

async function createClientSecret(
  req: IncomingMessage,
  targetLanguage: string,
): Promise<ClientSecretResult> {
  if (!process.env.OPENAI_API_KEY) {
    return {
      status: 500,
      body: {
        error: "OPENAI_API_KEY is missing. Put it in .env or export it before starting the server.",
      },
    };
  }

  const response = await fetch(
    "https://api.openai.com/v1/realtime/translations/client_secrets",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": requestSafetyIdentifier(req),
      },
      body: JSON.stringify({
        session: {
          model: MODEL,
          audio: {
            output: {
              language: targetLanguage,
            },
          },
        },
      }),
    },
  );

  const text = await response.text();
  let body: JsonPayload;
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: text };
  }

  return { status: response.status, body };
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      writeJson(res, 204, {});
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if (req.method === "GET" && url.pathname === "/health") {
      writeJson(res, 200, {
        ok: true,
        model: MODEL,
        defaultTargetLanguage: DEFAULT_TARGET_LANGUAGE,
        hasApiKey: Boolean(process.env.OPENAI_API_KEY),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/session") {
      const rawBody = await readBody(req);
      const parsed = (rawBody ? JSON.parse(rawBody) : {}) as {
        targetLanguage?: string;
      };
      const targetLanguage = parsed.targetLanguage ?? DEFAULT_TARGET_LANGUAGE;
      const result = await createClientSecret(req, targetLanguage);
      writeJson(res, result.status, result.body);
      return;
    }

    writeJson(res, 404, { error: "Not found" });
  } catch (error) {
    writeJson(res, 500, { error: errorMessage(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Session server listening on http://${HOST}:${PORT}`);
  console.log(`Model=${MODEL} target=${DEFAULT_TARGET_LANGUAGE}`);
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
