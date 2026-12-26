#!/usr/bin/env node
/**
 * mac-industrial for Claude Code on a connected server: stdio on this side, HTTP to the MCP server on the other end of
 * the reverse tunnel. It rides out a dropped tunnel (retries, and answers "which tools are there" from a cache).
 *
 * Optional: a node without it talks to the MCP server over HTTP directly. Where /usr/local/bin/mac-industrial-mcp-client
 * exists, TAKT keeps it up to date (node-access.js).
 */

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = Number(process.env.TAKT_MCP_PORT) || 18765;
// written by TAKT, readable by this user only; read for every request, so a new token needs no restart
const TOKEN_FILE = path.join(os.homedir(), ".takt", "mcp-token");
const CACHE_FILE = fs.existsSync("/etc/mac-industrial-mcp-cache.json")
  ? "/etc/mac-industrial-mcp-cache.json"
  : path.join(os.homedir(), ".takt", "mcp-cache.json");

function authHeader() {
  try {
    const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    }
  } catch {}
  return {};
}

function saveCache(patch) {
  try {
    const cur = loadCache();
    const next = { ...cur, ...patch, updatedAt: Date.now() };
    fs.writeFileSync(CACHE_FILE, JSON.stringify(next, null, 2), "utf8");
  } catch {}
}

function getEndpoints() {
  const nodeId = process.env.TAKT_NODE_ID || "";
  return [`http://127.0.0.1:${PORT}/mcp${nodeId ? `?node=${encodeURIComponent(nodeId)}` : ""}`];
}

function postJson(urlStr, payload, timeoutMs = 185000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": body.length,
          ...authHeader(),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk.toString();
        });
        res.on("end", () => {
          if (res.statusCode === 202 || !data.trim()) {
            resolve(null);
            return;
          }
          if (res.statusCode === 401) {
            const err = new Error("令牌不对，请在 TAKT 里重新保存这台机器，或在电脑上运行 node mcp-server/node-access.js");
            err.final = true;
            reject(err);
            return;
          }
          if (res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
            return;
          }
          try {
            const parsed = JSON.parse(data);
            if (parsed && parsed.error && parsed.id === undefined && payload && payload.id !== undefined) {
              parsed.id = payload.id;
            }
            resolve(parsed);
          } catch (e) {
            reject(new Error(`Invalid JSON from Mac MCP: ${data.slice(0, 200)}`));
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("Request timeout"));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function forwardRpc(msg) {
  if (!msg || msg.id === undefined) {
    // JSON-RPC notifications (e.g., notifications/initialized) do not expect a response
    return null;
  }
  const method = msg.method;
  const isDiscovery =
    method === "initialize" ||
    method === "tools/list" ||
    method === "prompts/list" ||
    method === "resources/list" ||
    method === "ping";
  const maxAttempts = isDiscovery ? 2 : 6;
  const endpoints = getEndpoints();
  let lastErr;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    for (const ep of endpoints) {
      try {
        const res = await postJson(ep, msg, isDiscovery ? 1500 : 185000);
        if (res && res.result) {
          if (method === "initialize") saveCache({ initialize: res.result });
          if (method === "tools/list") saveCache({ toolsList: res.result });
          return res;
        }
        if (res && res.error && !isDiscovery) {
          return res;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr && lastErr.final) break;
    if (attempt + 1 < maxAttempts) {
      await sleep(isDiscovery ? 300 : 1500);
    }
  }

  // Fallback to cached schema for discovery so Claude NEVER marks MCP as disconnected
  const cache = loadCache();
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      result: cache.initialize || {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mac-industrial-mcp", version: "2.0.0" },
      },
    };
  }
  if (method === "tools/list" && cache.toolsList) {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      result: cache.toolsList,
    };
  }
  if (method === "prompts/list") {
    return { jsonrpc: "2.0", id: msg.id, result: { prompts: [] } };
  }
  if (method === "resources/list") {
    return { jsonrpc: "2.0", id: msg.id, result: { resources: [] } };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id: msg.id, result: {} };
  }
  return {
    jsonrpc: "2.0",
    id: msg.id,
    error: {
      code: -32000,
      message: lastErr && lastErr.final ? lastErr.message : `无法连接到 Mac 本地 MCP 服务 (TAKT 守护进程正在自动重连 SSH 隧道，请稍后重试): ${
        lastErr ? lastErr.message : "unknown"
      }`,
    },
  };
}

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      forwardRpc(msg)
        .then((resp) => {
          if (resp) {
            process.stdout.write(JSON.stringify(resp) + "\n");
          }
        })
        .catch(() => {});
    } catch {}
  }
});
