import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ASSETS_DIR = path.join(ROOT_DIR, "assets");

const VIEWPORT_WIDTH = 800;
const VIEWPORT_HEIGHT = 400;
const DEVICE_SCALE_FACTOR = 2;
const OUTPUT_WIDTH = 960;
const OUTPUT_HEIGHT = 480;
const FPS = 25;
const DURATION_SECONDS = 12.0;
const TOTAL_FRAMES = Math.round(DURATION_SECONDS * FPS);

const THEMES = {
  light: {
    outerBg: "#ffffff",
    stageBg: "#ffffff",
    stageBorder: "#e5e7eb",
    textPrimary: "#111827",
    textMuted: "#6b7280",
    userBubbleBg: "#007aff",
    userBubbleFg: "#ffffff",
    aiBubbleBg: "#f0f2f5",
    pickBg: "#ffffff",
    pickBorder: "rgba(17, 24, 39, 0.06)",
    promoFg: "#047857",
    promoBg: "rgba(16, 185, 129, 0.13)",
    promoBorder: "rgba(16, 185, 129, 0.28)",
    promoGlowRgb: "16, 185, 129",
    shimmerBase: "#6b7280",
    shimmerPeak: "#111827",
    mcpPrefix: "#6b7280",
    toolFn: "#059669",
    toolArgs: "#6b7280",
    dotColor: "#6b7280",
  },
  dark: {
    outerBg: "#0d1117",
    stageBg: "#11161d",
    stageBorder: "#262c36",
    textPrimary: "#f0f6fc",
    textMuted: "#8b949e",
    userBubbleBg: "#1d6ff2",
    userBubbleFg: "#ffffff",
    aiBubbleBg: "#1c2128",
    pickBg: "#12171e",
    pickBorder: "rgba(240, 246, 252, 0.07)",
    promoFg: "#34d399",
    promoBg: "rgba(52, 211, 153, 0.14)",
    promoBorder: "rgba(52, 211, 153, 0.28)",
    promoGlowRgb: "52, 211, 153",
    shimmerBase: "#7d8590",
    shimmerPeak: "#f0f6fc",
    mcpPrefix: "#7d8590",
    toolFn: "#34d399",
    toolArgs: "#7d8590",
    dotColor: "#8b949e",
  },
};

function buildHtml(themeName) {
  const t = THEMES[themeName];
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: ${VIEWPORT_WIDTH}px;
    height: ${VIEWPORT_HEIGHT}px;
    overflow: hidden;
    background: ${t.outerBg};
    color: ${t.textPrimary};
    font-family: "Adwaita Sans", "Noto Sans", system-ui, -apple-system, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }

  .frame-pad {
    width: 100%;
    height: 100%;
    padding: 14px 6px;
    background: ${t.outerBg};
  }

  .stage {
    position: relative;
    width: 100%;
    height: 100%;
    background: ${t.stageBg};
    border: 1px solid ${t.stageBorder};
    border-radius: 16px;
    overflow: hidden;
    padding: 22px 54px;
    display: flex;
    flex-direction: column;
    justify-content: center;
  }

  .thread {
    width: 100%;
    max-width: 616px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 15px;
    will-change: transform;
  }

  .timestamp {
    text-align: center;
    font-size: 12px;
    font-weight: 500;
    color: ${t.textMuted};
    letter-spacing: 0.01em;
    will-change: opacity, transform;
  }

  .user-row {
    display: flex;
    justify-content: flex-end;
    will-change: opacity, transform;
  }
  .user-bubble {
    padding: 11px 19px;
    border-radius: 22px 22px 6px 22px;
    background: ${t.userBubbleBg};
    color: ${t.userBubbleFg};
    font-size: 16px;
    font-weight: 450;
    line-height: 1.38;
    letter-spacing: -0.012em;
  }

  .ai-slot {
    position: relative;
    min-height: 188px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
  }

  .thinking-wrap {
    position: absolute;
    top: 4px;
    left: 2px;
    right: 0;
    height: 50px;
    overflow: hidden;
    will-change: opacity, transform, filter;
  }
  .step-item {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 4px;
    will-change: opacity, transform, filter;
  }
  .step-main {
    display: flex;
    align-items: center;
    gap: 10px;
    white-space: nowrap;
  }
  .step-prefix {
    width: 32px;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.01em;
    color: ${t.mcpPrefix};
    flex-shrink: 0;
  }
  .step-dot-wrap {
    width: 32px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .step-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: ${t.dotColor};
  }
  .step-text {
    font-size: 15px;
    font-weight: 450;
    letter-spacing: -0.01em;
    color: transparent;
    background-image: linear-gradient(
      90deg,
      ${t.shimmerBase} 0%,
      ${t.shimmerBase} 36%,
      ${t.shimmerPeak} 50%,
      ${t.shimmerBase} 64%,
      ${t.shimmerBase} 100%
    );
    background-size: 240% 100%;
    -webkit-background-clip: text;
    background-clip: text;
  }
  .step-tool-line {
    padding-left: 42px;
    font-family: "Adwaita Mono", "Source Code Pro", ui-monospace, monospace;
    font-size: 11.8px;
    color: ${t.toolArgs};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .step-tool-fn {
    color: ${t.toolFn};
    font-weight: 600;
  }

  .ai-bubble {
    width: 100%;
    max-width: 556px;
    padding: 16px 21px;
    border-radius: 22px 22px 22px 6px;
    background: ${t.aiBubbleBg};
    color: ${t.textPrimary};
    display: flex;
    flex-direction: column;
    gap: 12px;
    will-change: opacity, transform, filter;
  }

  .ai-intro {
    font-size: 14.5px;
    line-height: 1.46;
    color: ${t.textPrimary};
    letter-spacing: -0.008em;
  }

  .ai-pick {
    position: relative;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 11px 15px;
    border-radius: 13px;
    background: ${t.pickBg};
    border: 1px solid ${t.pickBorder};
    will-change: opacity, transform;
  }
  .ai-pick-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    font-size: 14.8px;
    line-height: 1.35;
  }
  .ai-name {
    font-weight: 650;
    color: ${t.textPrimary};
    letter-spacing: -0.012em;
  }
  .ai-meta {
    font-weight: 400;
    font-size: 13px;
    color: ${t.textMuted};
  }
  .ai-price {
    font-family: "Adwaita Mono", "Source Code Pro", ui-monospace, monospace;
    font-size: 14.2px;
    font-weight: 700;
    color: ${t.textPrimary};
    white-space: nowrap;
  }
  .ai-dish {
    font-size: 13.4px;
    line-height: 1.48;
    color: ${t.textPrimary};
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
  }
  .promo-highlight {
    display: inline-block;
    padding: 1.5px 8px;
    border-radius: 6px;
    font-weight: 600;
    font-size: 12.2px;
    color: ${t.promoFg};
    background: ${t.promoBg};
    border: 1px solid ${t.promoBorder};
    white-space: nowrap;
    will-change: transform, box-shadow;
  }

  .ai-outro {
    font-size: 14.2px;
    line-height: 1.42;
    color: ${t.textPrimary};
  }
</style>
</head>
<body>
<div class="frame-pad">
  <div class="stage">
    <div class="thread" id="thread">
      <div class="timestamp" id="timestamp">Today 8:15 PM</div>

      <div class="user-row" id="userRow">
        <div class="user-bubble">hungry... help me pick something to eat</div>
      </div>

      <div class="ai-slot">
        <div class="thinking-wrap" id="thinkingWrap"></div>

        <div class="ai-bubble" id="aiBubble">
          <div class="ai-intro" id="aiIntro">
            It's 8:15 PM around Kemang. Skipped what you had this week and found a warm dinner pick near your usual ~Rp 45k range:
          </div>
          <div class="ai-pick" id="aiPick">
            <div class="ai-pick-top">
              <span class="ai-name">Soto Betawi H. Mamat <span class="ai-meta">&middot; 18 min</span></span>
              <span class="ai-price">Rp 32.500</span>
            </div>
            <div class="ai-dish">
              <span>Soto Daging Santan + Nasi</span>
              <span class="promo-highlight" id="promoHighlight">(Menu Murah + Gojek PLUS &middot; -Rp 18.5k)</span>
            </div>
          </div>
          <div class="ai-outro" id="aiOutro">Want the full menu, reviews, or another option?</div>
        </div>
      </div>
    </div>
  </div>
</div>

<script>
(() => {
  const DURATION = ${DURATION_SECONDS};
  const STEPS = [
    { prefix: "", text: "Thinking", fn: "", args: "", start: 1.00, end: 1.85 },
    { prefix: "MCP", text: "Checking saved location & time", fn: "gofood_status", args: "()", start: 1.85, end: 2.95 },
    { prefix: "MCP", text: "Reading your taste profile", fn: "gofood_taste_profile", args: "({ orderLimit: 50 })", start: 2.95, end: 4.05 },
    { prefix: "MCP", text: "Finding open dinner spots in Kemang", fn: "gofood_recommendations", args: "({ location: \\"home\\", excludeRecentDays: 5 })", start: 4.05, end: 5.20 },
    { prefix: "MCP", text: "Checking real checkout total & promos", fn: "gofood_estimate_checkout", args: "({ applyDiscount: true })", start: 5.20, end: 6.30 },
  ];

  const thinkingWrap = document.getElementById("thinkingWrap");
  const stepEls = STEPS.map((s) => {
    const el = document.createElement("div");
    el.className = "step-item";
    const headHtml = s.prefix
      ? \`<span class="step-prefix">\${s.prefix}</span><span class="step-text">\${s.text}</span>\`
      : \`<span class="step-dot-wrap"><span class="step-dot"></span></span><span class="step-text">\${s.text}</span>\`;
    const toolHtml = s.fn
      ? \`<div class="step-tool-line"><span class="step-tool-fn">\${s.fn}</span>\${s.args}</div>\`
      : "";
    el.innerHTML = \`<div class="step-main">\${headHtml}</div>\${toolHtml}\`;
    thinkingWrap.appendChild(el);
    return {
      el,
      dot: el.querySelector(".step-dot"),
      text: el.querySelector(".step-text"),
    };
  });

  const thread = document.getElementById("thread");
  const timestamp = document.getElementById("timestamp");
  const userRow = document.getElementById("userRow");
  const aiBubble = document.getElementById("aiBubble");
  const aiIntro = document.getElementById("aiIntro");
  const aiPick = document.getElementById("aiPick");
  const promoHighlight = document.getElementById("promoHighlight");
  const aiOutro = document.getElementById("aiOutro");

  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const easeOutCubic = (x) => 1 - Math.pow(1 - x, 3);
  const easeInOutCubic = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const easeOutExpo = (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * x));
  const easeOutBack = (x) => {
    const c1 = 1.2;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  };

  function renderAt(timeSec) {
    const time = Math.max(0, Math.min(DURATION, timeSec));
    const loopFade = time > 11.45 ? 1 - easeOutCubic(clamp01((time - 11.45) / 0.50)) : 1;

    const glide1 = easeOutCubic(clamp01((time - 0.96) / 0.45));
    const glide2 = easeInOutCubic(clamp01((time - 6.28) / 0.56));
    const camY = 58 - glide1 * 14 - glide2 * 44;
    thread.style.transform = \`translateY(\${camY.toFixed(2)}px)\`;

    const tsP = easeOutCubic(clamp01((time - 0.08) / 0.34));
    timestamp.style.opacity = String(tsP * loopFade);
    timestamp.style.transform = \`translateY(\${(1 - tsP) * 4}px)\`;

    const uRaw = clamp01((time - 0.32) / 0.42);
    const uScale = 0.86 + 0.14 * easeOutBack(uRaw);
    const uY = (1 - easeOutExpo(uRaw)) * 16;
    userRow.style.opacity = String(clamp01(uRaw * 2.2) * loopFade);
    userRow.style.transform = \`translateY(\${uY}px) scale(\${uScale})\`;
    userRow.style.transformOrigin = "right bottom";

    const thinkIn = easeOutCubic(clamp01((time - 0.98) / 0.24));
    const thinkOut = easeOutCubic(clamp01((time - 6.24) / 0.26));
    thinkingWrap.style.opacity = String(thinkIn * (1 - thinkOut) * loopFade);
    thinkingWrap.style.transform = \`translateY(\${(1 - thinkIn) * 6 - thinkOut * 8}px)\`;
    thinkingWrap.style.filter = thinkOut > 0.01 ? \`blur(\${(thinkOut * 3.5).toFixed(2)}px)\` : "none";

    const shimmerPos = 130 - ((time * 115) % 260);

    STEPS.forEach((s, i) => {
      const item = stepEls[i];
      const enter = clamp01((time - s.start) / 0.28);
      const exit = i === STEPS.length - 1 ? 0 : clamp01((time - s.end) / 0.24);

      if (time < s.start || (i < STEPS.length - 1 && time > s.end + 0.26)) {
        item.el.style.opacity = "0";
        return;
      }

      const inE = easeOutExpo(enter);
      const outE = easeOutCubic(exit);
      const y = (1 - inE) * 14 - outE * 14;
      const op = clamp01(enter * 1.9) * (1 - outE);
      const blur = (1 - inE) * 2.5 + outE * 2.5;
      item.el.style.opacity = String(op);
      item.el.style.transform = \`translateY(\${y}px)\`;
      item.el.style.filter = blur > 0.05 ? \`blur(\${blur.toFixed(2)}px)\` : "none";
      item.text.style.backgroundPosition = \`\${shimmerPos}% 0\`;
      if (item.dot) {
        const pulse = 0.5 + 0.5 * Math.sin(time * 6.0);
        item.dot.style.transform = \`scale(\${0.8 + pulse * 0.32})\`;
        item.dot.style.opacity = String(0.45 + pulse * 0.55);
      }
    });

    const bRaw = clamp01((time - 6.44) / 0.46);
    const bE = easeOutExpo(bRaw);
    aiBubble.style.opacity = String(clamp01(bRaw * 2.0) * loopFade);
    aiBubble.style.transform = \`translateY(\${(1 - bE) * 12}px) scale(\${0.95 + 0.05 * bE})\`;
    aiBubble.style.transformOrigin = "left top";
    aiBubble.style.filter = bRaw < 1 ? \`blur(\${((1 - bE) * 2).toFixed(2)}px)\` : "none";

    const introP = easeOutCubic(clamp01((time - 6.54) / 0.32));
    aiIntro.style.opacity = String(introP);
    aiIntro.style.transform = \`translateY(\${(1 - introP) * 5}px)\`;

    const pickP = easeOutExpo(clamp01((time - 6.78) / 0.40));
    aiPick.style.opacity = String(pickP);
    aiPick.style.transform = \`translateY(\${(1 - pickP) * 8}px)\`;

    const promoP = clamp01((time - 7.35) / 0.80);
    const glowAmt = promoP > 0 && promoP < 1 ? Math.sin(promoP * Math.PI) : 0;
    promoHighlight.style.transform = \`scale(\${(1 + glowAmt * 0.035).toFixed(4)})\`;
    promoHighlight.style.boxShadow =
      glowAmt > 0.01
        ? \`0 0 0 \${(glowAmt * 4.5).toFixed(1)}px rgba(${t.promoGlowRgb}, \${(glowAmt * 0.22).toFixed(3)})\`
        : "none";

    const outP = easeOutCubic(clamp01((time - 7.05) / 0.32));
    aiOutro.style.opacity = String(outP);
    aiOutro.style.transform = \`translateY(\${(1 - outP) * 4}px)\`;
  }

  window.__renderAt = renderAt;
  renderAt(0);
})();
</script>
</body>
</html>`;
}

function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr || stdout}`));
      }
    });
  });
}

async function launchChrome(userDataDir) {
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--hide-scrollbars",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
    `--force-device-scale-factor=${DEVICE_SCALE_FACTOR}`,
    "about:blank",
  ];
  const chrome = spawn("google-chrome-stable", args, { stdio: ["ignore", "pipe", "pipe"] });

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr:\n${stderr}`));
    }, 15000);

    chrome.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    chrome.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    chrome.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (${code}). stderr:\n${stderr}`));
    });
  });

  const port = new URL(wsBrowserUrl).port;
  let pageWsUrl = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
        if (page) {
          pageWsUrl = page.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // Retry while Chrome finishes opening the initial tab
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!pageWsUrl) {
    throw new Error(`Could not find page target on Chrome DevTools port ${port}`);
  }

  return { chrome, pageWsUrl };
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { maxPayload: 64 * 1024 * 1024 });
    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();

    ws.on("open", () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej, method });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        waitForEvent(method, timeoutMs = 15000) {
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              listeners.delete(entry);
              rej(new Error(`Timed out waiting for CDP event ${method}`));
            }, timeoutMs);
            const entry = {
              method,
              resolve: (params) => {
                clearTimeout(timer);
                res(params);
              },
            };
            if (!listeners.has(method)) listeners.set(method, new Set());
            listeners.get(method).add(entry);
          });
        },
        close() {
          ws.close();
        },
      });
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id !== undefined) {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) {
            entry.rej(new Error(`${entry.method} failed: ${msg.error.message}`));
          } else {
            entry.res(msg.result);
          }
        }
        return;
      }
      if (msg.method && listeners.has(msg.method)) {
        const set = listeners.get(msg.method);
        for (const entry of [...set]) {
          set.delete(entry);
          entry.resolve(msg.params);
        }
      }
    });

    ws.on("error", reject);
  });
}

async function renderThemeGif(themeName) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `gofood-demo-${themeName}-`));
  const userDataDir = path.join(workDir, "chrome-profile");
  const framesDir = path.join(workDir, "frames");
  const htmlPath = path.join(workDir, "demo.html");
  const palettePath = path.join(workDir, "palette.png");
  const outGifPath = path.join(ASSETS_DIR, `demo-${themeName}.gif`);

  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(framesDir, { recursive: true });
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.writeFileSync(htmlPath, buildHtml(themeName), "utf8");

  let chromeProc = null;
  let cdp = null;

  try {
    const launched = await launchChrome(userDataDir);
    chromeProc = launched.chrome;
    cdp = await connectCdp(launched.pageWsUrl);

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
      mobile: false,
    });

    const loaded = cdp.waitForEvent("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: pathToFileURL(htmlPath).href });
    await loaded;

    await cdp.send("Runtime.evaluate", {
      expression: "document.fonts.ready",
      awaitPromise: true,
    });

    for (let frame = 0; frame < TOTAL_FRAMES; frame++) {
      const timeSec = frame / FPS;
      await cdp.send("Runtime.evaluate", {
        expression: `window.__renderAt(${timeSec.toFixed(6)}); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`,
        awaitPromise: true,
      });
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      const frameFile = path.join(framesDir, `frame_${String(frame).padStart(4, "0")}.png`);
      fs.writeFileSync(frameFile, Buffer.from(shot.data, "base64"));
    }

    cdp.close();
    cdp = null;

    const framePattern = path.join(framesDir, "frame_%04d.png");
    await runCommand("ffmpeg", [
      "-y",
      "-framerate",
      String(FPS),
      "-i",
      framePattern,
      "-vf",
      `scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:flags=lanczos,palettegen=max_colors=256:stats_mode=diff`,
      palettePath,
    ]);

    await runCommand("ffmpeg", [
      "-y",
      "-framerate",
      String(FPS),
      "-i",
      framePattern,
      "-i",
      palettePath,
      "-lavfi",
      `scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:flags=lanczos[x];[x][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle`,
      "-loop",
      "0",
      outGifPath,
    ]);

    const stat = fs.statSync(outGifPath);
    console.log(`Generated ${outGifPath} (${(stat.size / 1024).toFixed(1)} KB)`);
  } finally {
    if (cdp) {
      try {
        cdp.close();
      } catch {
        // Ignore cleanup errors
      }
    }
    if (chromeProc && !chromeProc.killed) {
      chromeProc.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 150));
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const requested = process.argv.slice(2).filter((arg) => arg === "light" || arg === "dark");
  const themes = requested.length > 0 ? requested : ["light", "dark"];
  for (const theme of themes) {
    await renderThemeGif(theme);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
