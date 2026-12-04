// Per-job loopback RPC control channel.
//
// Each running RPC job (foreground or background) opens an ephemeral
// `127.0.0.1` HTTP server authenticated with a random 256-bit Bearer token
// stored in `<jobsRoot>/<job-id>/control.json` (mode 0600 on POSIX, never
// inside `meta.json`). The server closes and deletes `control.json` when the
// job finishes, leaving zero resident daemon processes behind.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { paths, removeControlFile } from "./jobs.mjs";
import { pidAlive } from "./proc.mjs";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function writeControlFile(jobId, record) {
  const target = paths(jobId);
  fs.mkdirSync(target.dir, { recursive: true });
  const tmp = path.join(target.dir, `control.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, target.control);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(target.control, 0o600);
      } catch {
        /* best effort */
      }
    }
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
}

function readControlFile(jobId) {
  try {
    const data = JSON.parse(fs.readFileSync(paths(jobId).control, "utf8"));
    if (!data || !Number.isInteger(data.port) || data.port <= 0 || typeof data.token !== "string") {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject(Object.assign(new Error("request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Start a per-job loopback HTTP server bound to `127.0.0.1` and write its
 * connection details to `<jobsRoot>/<job-id>/control.json`.
 *
 * @param {string} jobId
 * @param {object} controller RPC controller returned by `runPiRpc`
 * @returns {Promise<{ port: number, close: () => Promise<void> }>}
 */
export function startControlServer(jobId, controller) {
  const token = crypto.randomBytes(32).toString("hex");
  const expectedAuth = `Bearer ${token}`;

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/rpc") {
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }

    const auth = req.headers.authorization || "";
    if (!timingSafeEqualString(auth, expectedAuth)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
      return;
    }

    const action = typeof body?.action === "string" ? body.action : "";
    try {
      let result;
      switch (action) {
        case "steer":
          result = await controller.steer(body.message);
          break;
        case "follow_up":
          result = await controller.followUp(body.message);
          break;
        case "abort":
          result = await controller.abort({
            bashOnly: Boolean(body.bashOnly),
            clearQueue: body.clearQueue !== false,
          });
          break;
        case "state":
          result = await controller.getState();
          break;
        case "stats":
          result = await controller.getSessionStats();
          break;
        default:
          sendJson(res, 400, { ok: false, error: `unknown control action: ${action || "(empty)"}` });
          return;
      }
      sendJson(res, result.ok ? 200 : 409, result);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error.message || "internal control error" });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      if (typeof server.unref === "function") server.unref();
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      try {
        writeControlFile(jobId, {
          port,
          token,
          pid: process.pid,
          startedAt: new Date().toISOString(),
        });
      } catch (error) {
        server.close();
        reject(error);
        return;
      }

      let closed = false;
      const close = () =>
        new Promise((done) => {
          removeControlFile(jobId);
          if (closed) {
            done();
            return;
          }
          closed = true;
          if (typeof server.closeAllConnections === "function") server.closeAllConnections();
          server.close(() => done());
        });

      resolve({ port, close });
    });
  });
}

/**
 * Send one control action to a running job's local RPC control server.
 *
 * @param {string} jobId
 * @param {{ action: string, message?: string, bashOnly?: boolean, clearQueue?: boolean }} payload
 * @param {{ timeoutMs?: number }} [o]
 * @returns {Promise<{ ok: boolean, data?: any, error?: string, statusCode?: number }>}
 */
export function sendControl(jobId, payload, { timeoutMs = 15_000 } = {}) {
  const info = readControlFile(jobId);
  if (!info) {
    return Promise.resolve({
      ok: false,
      error: `job ${jobId} has no active RPC control channel (it may have finished or was started in --mode json)`,
    });
  }
  if (info.pid && !pidAlive(info.pid)) {
    removeControlFile(jobId);
    return Promise.resolve({
      ok: false,
      error: `job ${jobId} process is no longer alive`,
    });
  }

  const body = JSON.stringify(payload);
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: info.port,
        path: "/rpc",
        method: "POST",
        headers: {
          Authorization: `Bearer ${info.token}`,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(text);
            resolve({ ...parsed, statusCode: res.statusCode });
          } catch {
            resolve({
              ok: false,
              statusCode: res.statusCode,
              error: text.trim() || `HTTP ${res.statusCode}`,
            });
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`control request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (error) => {
      resolve({ ok: false, error: `failed to reach job ${jobId} control server: ${error.message}` });
    });
    req.write(body);
    req.end();
  });
}

/**
 * Listen on the runner's own `process.stdin` during a foreground RPC run so
 * hosts that support `send_input` (e.g. Antigravity `manage_task`) can also
 * steer or abort directly over stdin:
 *   /steer <message>
 *   /follow-up <message>
 *   /abort
 *   /abort-bash
 *   <plain text>   (treated as /steer <plain text>)
 *
 * Returns a cleanup callback that detaches listeners and pauses stdin so the
 * Node event loop never hangs after Pi exits.
 *
 * @param {object} controller
 * @param {NodeJS.ReadableStream} [input]
 * @returns {() => void}
 */
export function attachStdinControl(controller, input = process.stdin) {
  if (!input || input.readableEnded || input.destroyed) return () => {};

  let buffer = "";
  const handleLine = (raw) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed === "/abort") {
      void controller.abort();
      return;
    }
    if (trimmed === "/abort-bash") {
      void controller.abort({ bashOnly: true });
      return;
    }
    const steerMatch = /^\/steer\s+([\s\S]+)$/.exec(trimmed);
    if (steerMatch) {
      void controller.steer(steerMatch[1]);
      return;
    }
    const followMatch = /^\/follow-?up\s+([\s\S]+)$/.exec(trimmed);
    if (followMatch) {
      void controller.followUp(followMatch[1]);
      return;
    }
    // Plain non-slash input defaults to mid-turn steering.
    if (!trimmed.startsWith("/")) {
      void controller.steer(trimmed);
    }
  };

  const onData = (chunk) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      handleLine(line);
      idx = buffer.indexOf("\n");
    }
  };

  const onEnd = () => {
    if (buffer.length > 0) {
      const tail = buffer;
      buffer = "";
      handleLine(tail);
    }
  };

  const onError = () => {
    /* ignore broken stdin pipe */
  };

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("error", onError);
  if (typeof input.resume === "function") input.resume();
  if (typeof input.unref === "function") input.unref();

  return () => {
    input.removeListener("data", onData);
    input.removeListener("end", onEnd);
    input.removeListener("error", onError);
    if (typeof input.pause === "function") input.pause();
  };
}
