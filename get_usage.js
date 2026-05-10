const os = require('os');
const path = require('path');
const fs = require('fs');
const https = require('https');
const { execSync } = require('child_process');
const { loadConfig } = require('./config');
const { readLocalUsage } = require('./localUsage');

let pty;
try {
  pty = require('node-pty');
} catch {
  console.error('node-pty not found. Run `npm install` first.');
  process.exit(1);
}

function findClaude() {
  const home = os.homedir();
  const candidates = process.platform === 'win32'
    ? [
        path.join(home, '.local', 'bin', 'claude.exe'),
        path.join(home, 'AppData', 'Local', 'Programs', 'claude', 'claude.exe'),
      ]
    : [
        path.join(home, '.local', 'bin', 'claude'),
        path.join(home, '.claude', 'local', 'claude'),
        '/usr/local/bin/claude',
        '/usr/bin/claude',
      ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  try {
    const cmd = process.platform === 'win32' ? 'where claude' : 'which claude';
    return execSync(cmd, { encoding: 'utf-8' }).trim().split('\n')[0].trim();
  } catch { return null; }
}

function findCodex() {
  const home = os.homedir();
  const candidates = process.platform === 'win32'
    ? [
        path.join(home, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
        path.join(home, 'AppData', 'Roaming', 'npm', 'codex.exe'),
        path.join(home, '.local', 'bin', 'codex.exe'),
      ]
    : [
        path.join(home, '.local', 'bin', 'codex'),
        '/usr/local/bin/codex',
        '/usr/bin/codex',
      ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  try {
    const cmd = process.platform === 'win32' ? 'where codex' : 'which codex';
    return execSync(cmd, { encoding: 'utf-8' }).trim().split('\n')[0].trim();
  } catch { return null; }
}

const CLAUDE_PATH = findClaude();
if (!CLAUDE_PATH) {
  console.error('claude binary not found. Install Claude Code and run `claude` once to log in.');
  process.exit(1);
}
const CODEX_PATH = findCodex(); // optional — panel is skipped if missing

// ── State ──────────────────────────────────────────────────────
const CONFIG = loadConfig();
let usageData = null;    // parsed data from last fetch (Claude)
let codexData = null;    // parsed data from last fetch (Codex)
let elevenData = null;   // parsed data from last fetch (ElevenLabs)
let localUsage = null;   // local token totals (today/week) from ~/.claude/projects
let lastFetch = null;    // Date of last successful fetch
let fetching = false;
const REFRESH_MS = CONFIG.refreshMinutes * 60 * 1000;
const ELEVEN_KEY = (process.env.ELEVENLABS_API_KEY && process.env.ELEVENLABS_API_KEY.trim())
  || (typeof CONFIG.elevenLabsApiKey === 'string' ? CONFIG.elevenLabsApiKey.trim() : '')
  || null;
const PRICING = CONFIG.pricing || {};
const CLAUDE_PLAN = 'MAX 5x';

// ── ANSI helpers ───────────────────────────────────────────────
// Alternate screen buffer keeps live re-renders out of the main scrollback.
const ALT_ON  = '\x1b[?1049h';
const ALT_OFF = '\x1b[?1049l';
const HIDE    = '\x1b[?25l';
const SHOW    = '\x1b[?25h';
const CLR     = '\x1b[2J\x1b[H'; // clear screen + cursor home (within alt buffer)
const BOLD = '\x1b[1m';
const DIM  = '\x1b[90m';
const CYAN = '\x1b[36m';
const YEL  = '\x1b[33m';
const GRN  = '\x1b[32m';
const RED  = '\x1b[31m';
const RST  = '\x1b[0m';

function stripAnsi(str) {
  return str
    .replace(/\x1b\[\d+[ABCD]/g, ' ')
    .replace(/\x1b\[\d+;\d+[Hf]/g, ' ')
    .replace(/\x1b\[\??[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b[()][A-Z0-9]/g, '')
    .replace(/\x1b[>=<]/g, '')
    .replace(/\x1b\[>[0-9;]*[a-zA-Z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// ── Bar renderer ───────────────────────────────────────────────
function makeBar(pct, width = 30) {
  const filled = Math.round((pct / 100) * width);
  const empty = width - filled;
  let color = GRN;
  if (pct >= 75) color = RED;
  else if (pct >= 50) color = YEL;
  return `${color}${'█'.repeat(filled)}${DIM}${'░'.repeat(empty)}${RST} ${pct}%`;
}

// ── Number / cost formatters ───────────────────────────────────
function fmtNum(n) {
  if (n == null || !isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (abs >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (abs >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

function fmtUSD(n) {
  if (n == null || !isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1000) return `$${n.toFixed(0)}`;
  if (abs >= 100)  return `$${n.toFixed(1)}`;
  return `$${n.toFixed(2)}`;
}

function localApiCost(t) {
  if (!t) return 0;
  const p = (PRICING.claude) || {};
  const pIn  = p.perMillionInput       ?? 3;
  const pOut = p.perMillionOutput      ?? 15;
  const pCR  = p.perMillionCacheRead   ?? 0.30;
  const pCC  = p.perMillionCacheCreate ?? 3.75;
  return (
    (t.input || 0)       * pIn  +
    (t.output || 0)      * pOut +
    (t.cacheRead || 0)   * pCR  +
    (t.cacheCreate || 0) * pCC
  ) / 1e6;
}

function planWeeklyCost(plan, pct) {
  if (!plan || pct == null) return null;
  const eq = (PRICING.planWeeklyEquivalent || {})[plan];
  if (eq == null) return null;
  return (pct / 100) * eq;
}


// ── Countdown helpers ──────────────────────────────────────────
function parseResetDate(resetStr) {
  // Handles: "5pm (America/Buenos_Aires)" → today at 17:00 ART
  //          "Apr 23, 4pm (America/Buenos_Aires)" → Apr 23 at 16:00 ART
  //          "May 1 (America/Buenos_Aires)" → May 1 at 00:00 ART
  const tz = 'America/Buenos_Aires';
  const now = new Date();

  // Extract time like "5pm" or "4pm"
  const timeMatch = resetStr.match(/(\d{1,2})\s*(am|pm)/i);
  let hour = 0;
  if (timeMatch) {
    hour = parseInt(timeMatch[1]);
    if (timeMatch[2].toLowerCase() === 'pm' && hour !== 12) hour += 12;
    if (timeMatch[2].toLowerCase() === 'am' && hour === 12) hour = 0;
  }

  // Extract date like "Apr 23" or "May 1"
  const months = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
  const dateMatch = resetStr.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})/i);

  let target;
  if (dateMatch) {
    const month = months[dateMatch[1].toLowerCase()];
    const day = parseInt(dateMatch[2]);
    target = new Date(now.getFullYear(), month, day, hour, 0, 0);
    // If the target is far in the past, it's probably next year
    if (target < now && (now - target) > 180 * 24 * 3600 * 1000) {
      target.setFullYear(target.getFullYear() + 1);
    }
  } else {
    // No date → today at the given hour
    target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0);
    // If already past, it means tomorrow (for session resets)
    if (target <= now) {
      target.setDate(target.getDate() + 1);
    }
  }

  // ART is UTC-3. We built the Date in local time.
  // Convert: the reset is at `hour` in ART. Our local offset might differ.
  const localOffsetMin = now.getTimezoneOffset();  // minutes, positive = behind UTC
  const artOffsetMin = 180; // ART = UTC-3 = +180 minutes behind UTC
  const diffMin = artOffsetMin - localOffsetMin;
  target = new Date(target.getTime() + diffMin * 60 * 1000);

  return target;
}

// Codex /status prints resets in local time, no timezone suffix.
function parseCodexResetDate(resetStr) {
  const now = new Date();
  const timeMatch = resetStr.match(/(\d{1,2}):(\d{2})/);
  let hour = 0, minute = 0;
  if (timeMatch) {
    hour = parseInt(timeMatch[1]);
    minute = parseInt(timeMatch[2]);
  }
  const months = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
  const dateMatch = resetStr.match(/(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i);
  let target;
  if (dateMatch) {
    const day = parseInt(dateMatch[1]);
    const month = months[dateMatch[2].toLowerCase()];
    target = new Date(now.getFullYear(), month, day, hour, minute, 0);
    if (target < now && (now - target) > 180 * 24 * 3600 * 1000) {
      target.setFullYear(target.getFullYear() + 1);
    }
  } else {
    target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
  }
  return target;
}

function formatCountdown(ms) {
  if (ms <= 0) return `${BOLD}${GRN}Now!${RST}`;
  const totalSec = Math.floor(ms / 1000);
  const days  = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins  = Math.floor((totalSec % 3600) / 60);
  const secs  = totalSec % 60;

  const parts = [];
  if (days > 0)  parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0)  parts.push(`${mins}m`);
  parts.push(`${secs}s`);
  return parts.join(' ');
}

// ── Parse raw PTY output into structured data ──────────────────
function parseUsage(raw) {
  const clean = stripAnsi(raw).replace(/\s+/g, ' ');
  const data = {};

  const sessionMatch = clean.match(/Current\s*session\s*[█▌░\s]*(\d+)\s*%\s*used\s*Rese?t?s?\s*s?\s*(.+?)(?=Current|Extra|Esc|What|$)/i);
  if (sessionMatch) {
    data.session = { pct: parseInt(sessionMatch[1]), resets: sessionMatch[2].replace(/\s+/g, ' ').trim() };
  }

  const weekAllMatch = clean.match(/Current\s*week\s*\(all\s*models?\)\s*[█▌░\s]*(\d+)\s*%\s*used\s*Rese?t?s?\s*(.+?)(?=Current|Extra|Esc|What|$)/i);
  if (weekAllMatch) {
    data.weekAll = { pct: parseInt(weekAllMatch[1]), resets: weekAllMatch[2].replace(/\s+/g, ' ').trim() };
  }

  const weekSonnetMatch = clean.match(/Current\s*week\s*\(Sonnet\s*only\)\s*[█▌░\s]*(\d+)\s*%\s*used/i);
  if (weekSonnetMatch) {
    data.weekSonnet = { pct: parseInt(weekSonnetMatch[1]) };
  }

  const extraMatch = clean.match(/Extra\s*usage\s*[█▌░▏\s]*(\d+)\s*%\s*used\s*\$?\s*([\d.]+)\s*\/\s*\$?\s*([\d.]+)\s*spent\s*·?\s*Rese?t?s?\s*(.+?)(?=Esc|Last|$)/i);
  if (extraMatch) {
    data.extra = {
      pct: parseInt(extraMatch[1]),
      spent: extraMatch[2],
      total: extraMatch[3],
      resets: extraMatch[4].replace(/\s+/g, ' ').trim()
    };
  }

  const insightMatch = clean.match(/(\d+)\s*%\s*of\s*your\s*usage\s*was\s*while\s*(\d+\+?\s*sessions?\s*ran\s*in\s*parallel)/i);
  if (insightMatch) {
    data.insight = `${insightMatch[1]}% of your usage was while ${insightMatch[2]}`;
  }

  return (data.session || data.weekAll || data.extra) ? data : null;
}

// Parse codex /status box.
function parseCodexStatus(raw) {
  const clean = stripAnsi(raw).replace(/\s+/g, ' ');
  const data = {};

  const h5 = clean.match(/5h\s*limit\s*:?\s*\[[█░▌▏\s]*\]\s*(\d+)\s*%\s*left\s*\(\s*resets?\s+([^)]+?)\)/i);
  if (h5) {
    const pctLeft = parseInt(h5[1]);
    data.session5h = { pct: Math.max(0, Math.min(100, 100 - pctLeft)), pctLeft, resets: h5[2].replace(/\s+/g, ' ').trim() };
  }

  const wk = clean.match(/Weekly\s*limit\s*:?\s*\[[█░▌▏\s]*\]\s*(\d+)\s*%\s*left\s*\(\s*resets?\s+([^)]+?)\)/i);
  if (wk) {
    const pctLeft = parseInt(wk[1]);
    data.weekly = { pct: Math.max(0, Math.min(100, 100 - pctLeft)), pctLeft, resets: wk[2].replace(/\s+/g, ' ').trim() };
  }

  const acc = clean.match(/Account\s*:?\s*(\S+?@\S+?)\s*\(([^)]+)\)/i);
  if (acc) data.account = { email: acc[1].trim(), plan: acc[2].trim() };

  const mdl = clean.match(/Model\s*:?\s*([^\s│()]+)\s+\(([^)]+)\)/i);
  if (mdl) data.model = { name: mdl[1].trim(), detail: mdl[2].trim() };

  return (data.session5h || data.weekly) ? data : null;
}

// ── Fetch usage via PTY ────────────────────────────────────────
function fetchUsage() {
  return new Promise((resolve) => {
    if (fetching) return resolve(null);
    fetching = true;

    let output = '';
    const proc = pty.spawn(CLAUDE_PATH, [], {
      name: 'xterm-256color',
      cols: 120,
      rows: 50,
      cwd: path.join(os.homedir(), 'Desktop'),
      env: { ...process.env, TERM: 'xterm-256color' }
    });

    proc.onData((data) => { output += data; });

    // Send /usage after startup
    setTimeout(() => proc.write('/usage\r'), 8000);

    // Capture and exit
    setTimeout(() => {
      const data = parseUsage(output);
      // Close claude
      proc.write('\x1b');
      setTimeout(() => {
        proc.write('/exit\r');
        setTimeout(() => {
          try { proc.kill(); } catch(e) {}
          fetching = false;
          resolve(data);
        }, 2000);
      }, 1000);
    }, 20000);

    // Safety
    setTimeout(() => {
      try { proc.kill(); } catch(e) {}
      fetching = false;
      resolve(parseUsage(output));
    }, 35000);
  });
}

// Fetch codex /status — resolves to parsed data or null.
function fetchCodexUsage() {
  return new Promise((resolve) => {
    if (!CODEX_PATH) return resolve(null);

    let output = '';
    const proc = pty.spawn(CODEX_PATH, [], {
      name: 'xterm-256color',
      cols: 140,
      rows: 60,
      cwd: path.join(os.homedir(), 'Desktop'),
      env: { ...process.env, TERM: 'xterm-256color' }
    });

    proc.onData((data) => { output += data; });

    setTimeout(() => proc.write('/status'), 8000);
    setTimeout(() => proc.write('\r'),       9000);
    setTimeout(() => proc.write('\n'),       9500);

    setTimeout(() => {
      const data = parseCodexStatus(output);
      try { proc.kill(); } catch (e) {}
      resolve(data);
    }, 20000);

    setTimeout(() => {
      try { proc.kill(); } catch (e) {}
      resolve(parseCodexStatus(output));
    }, 35000);
  });
}

// Fetch ElevenLabs subscription via REST.
function fetchElevenUsage() {
  return new Promise((resolve) => {
    if (!ELEVEN_KEY) return resolve(null);
    const req = https.get('https://api.elevenlabs.io/v1/user/subscription', {
      headers: { 'xi-api-key': ELEVEN_KEY, 'Accept': 'application/json' },
      timeout: 15000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c.toString(); });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return resolve(null);
        try {
          const sub = JSON.parse(body);
          const used  = Number(sub.character_count) || 0;
          const limit = Number(sub.character_limit) || 0;
          const pct = limit > 0 ? Math.max(0, Math.min(100, Math.round((used / limit) * 100))) : null;
          resolve({
            tier: sub.tier || null,
            characters: { used, limit, pct },
            voices: {
              used: typeof sub.voice_slots_used === 'number' ? sub.voice_slots_used : null,
              limit: typeof sub.voice_limit === 'number' ? sub.voice_limit : null,
            },
            resetUnix: typeof sub.next_character_count_reset_unix === 'number'
              ? sub.next_character_count_reset_unix
              : null,
          });
        } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch {} resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// ── Render dashboard ───────────────────────────────────────────
function render({ loading = false } = {}) {
  const now = new Date();
  const sep = `${DIM}${'─'.repeat(54)}${RST}`;
  let lines = [];

  lines.push('');
  lines.push(`${BOLD}${CYAN}  ☁  AI Usage Dashboard${RST}`);
  lines.push(sep);

  if (loading) {
    lines.push(`  ${DIM}Fetching usage data...${RST}`);
    lines.push(sep);
  } else if (!usageData && !codexData && !elevenData) {
    lines.push(`  ${DIM}No usage data available.${RST}`);
    lines.push(sep);
  } else {
    if (usageData) {
      lines.push(`${BOLD}${CYAN}  Claude${RST} ${DIM}· ${CLAUDE_PLAN}${RST}`);
      lines.push('');

      if (usageData.session) {
        const d = usageData.session;
        const target = parseResetDate(d.resets);
        const cd = formatCountdown(target - now);
        lines.push(`${BOLD}  Current Session${RST}`);
        lines.push(`  ${makeBar(d.pct)}`);
        lines.push(`  ${DIM}Resets in:${RST} ${BOLD}${cd}${RST}`);
        lines.push('');
      }

      if (usageData.weekAll) {
        const d = usageData.weekAll;
        const target = parseResetDate(d.resets);
        const cd = formatCountdown(target - now);
        lines.push(`${BOLD}  Weekly (All Models)${RST}`);
        lines.push(`  ${makeBar(d.pct)}`);
        lines.push(`  ${DIM}Resets in:${RST} ${BOLD}${cd}${RST}`);
        lines.push('');
      }

      if (usageData.weekSonnet) {
        const d = usageData.weekSonnet;
        lines.push(`${BOLD}  Weekly (Sonnet Only)${RST}`);
        lines.push(`  ${makeBar(d.pct)}`);
        lines.push('');
      }

      if (usageData.extra) {
        const d = usageData.extra;
        const target = parseResetDate(d.resets);
        const cd = formatCountdown(target - now);
        lines.push(`${BOLD}  Extra Usage${RST}`);
        lines.push(`  ${makeBar(d.pct)}`);
        lines.push(`  ${DIM}$${d.spent} / $${d.total} spent · Resets in:${RST} ${BOLD}${cd}${RST}`);
        lines.push('');
      }

      if (usageData.insight) {
        lines.push(`  ${YEL}⚡ ${usageData.insight}${RST}`);
        lines.push('');
      }

      if (usageData.weekAll) {
        const cost = planWeeklyCost(CLAUDE_PLAN, usageData.weekAll.pct);
        if (cost != null) {
          lines.push(`  ${DIM}≈${RST} ${BOLD}${YEL}${fmtUSD(cost)}${RST} ${DIM}in API · this week${RST}`);
          lines.push('');
        }
      }
    }

    if (codexData) {
      lines.push(sep);
      const plan = codexData.account ? ` ${DIM}· ${codexData.account.plan}${RST}` : '';
      lines.push(`${BOLD}${CYAN}  Codex${RST}${plan}`);
      lines.push('');

      if (codexData.session5h) {
        const d = codexData.session5h;
        const target = parseCodexResetDate(d.resets);
        const cd = formatCountdown(target - now);
        lines.push(`${BOLD}  5h Limit${RST}`);
        lines.push(`  ${makeBar(d.pct)}`);
        lines.push(`  ${DIM}Resets in:${RST} ${BOLD}${cd}${RST}`);
        lines.push('');
      }

      if (codexData.weekly) {
        const d = codexData.weekly;
        const target = parseCodexResetDate(d.resets);
        const cd = formatCountdown(target - now);
        lines.push(`${BOLD}  Weekly Limit${RST}`);
        lines.push(`  ${makeBar(d.pct)}`);
        lines.push(`  ${DIM}Resets in:${RST} ${BOLD}${cd}${RST}`);
        lines.push('');

        const codexPlan = codexData.account?.plan;
        const cost = planWeeklyCost(codexPlan, d.pct);
        if (cost != null) {
          lines.push(`  ${DIM}≈${RST} ${BOLD}${YEL}${fmtUSD(cost)}${RST} ${DIM}in API · this week${RST}`);
          lines.push('');
        }
      }
    }

    if (elevenData && elevenData.characters && elevenData.characters.pct != null) {
      lines.push(sep);
      const tier = elevenData.tier ? ` ${DIM}· ${elevenData.tier}${RST}` : '';
      lines.push(`${BOLD}${CYAN}  ElevenLabs${RST}${tier}`);
      lines.push('');

      const c = elevenData.characters;
      lines.push(`${BOLD}  Characters${RST}`);
      lines.push(`  ${makeBar(c.pct)}`);
      const usedStr = c.used.toLocaleString();
      const limitStr = c.limit.toLocaleString();
      let line = `  ${DIM}${usedStr} / ${limitStr} chars used${RST}`;
      if (elevenData.resetUnix) {
        const remaining = elevenData.resetUnix * 1000 - now.getTime();
        line += ` ${DIM}· Resets in:${RST} ${BOLD}${formatCountdown(remaining)}${RST}`;
      }
      lines.push(line);
      lines.push('');

      if (elevenData.voices && elevenData.voices.limit != null) {
        const v = elevenData.voices;
        lines.push(`  ${DIM}Voice slots:${RST} ${BOLD}${v.used ?? 0} / ${v.limit}${RST}`);
        lines.push('');
      }
    }

    if (localUsage) {
      lines.push(sep);
      lines.push(`${BOLD}${CYAN}  Local Tokens${RST}`);
      lines.push('');

      const tokenTotal = (t) => (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheCreate || 0);

      const renderRow = (label, t) => {
        const total = tokenTotal(t);
        const cache = (t.cacheRead || 0) + (t.cacheCreate || 0);
        lines.push(`${BOLD}  ${label}${RST} ${DIM}·${RST} ${BOLD}${fmtNum(total)}${RST} ${DIM}tokens · ${t.messages || 0} msgs${RST}`);
        lines.push(`  ${DIM}In ${RST}${fmtNum(t.input || 0)}  ${DIM}Out ${RST}${fmtNum(t.output || 0)}  ${DIM}Cache ${RST}${fmtNum(cache)}`);
      };

      renderRow('Today',  localUsage.today);
      lines.push('');
      renderRow('7 days', localUsage.week);
      lines.push('');

      const todayCost = localApiCost(localUsage.today);
      const weekCost  = localApiCost(localUsage.week);
      lines.push(`  ${DIM}≈${RST} ${BOLD}${YEL}${fmtUSD(todayCost)}${RST} ${DIM}today · ${RST}${BOLD}${YEL}${fmtUSD(weekCost)}${RST} ${DIM}7d · API${RST}`);
      lines.push('');
    }

    lines.push(sep);

    if (lastFetch) {
      const nextRefresh = new Date(lastFetch.getTime() + REFRESH_MS);
      const refreshIn = formatCountdown(nextRefresh - now);
      lines.push(`  ${DIM}Last updated: ${lastFetch.toLocaleTimeString()} · Next refresh in ${refreshIn}${RST}`);
    }
  }

  lines.push(`  ${DIM}Ctrl+C to exit${RST}`);
  lines.push('');

  process.stdout.write(CLR + lines.join('\n'));
}

// ── Main ───────────────────────────────────────────────────────
// Note: fetchUsage() guards itself against re-entry via the shared `fetching`
// flag, so we don't add a refresh-level guard here (it would clobber that flag
// before fetchUsage runs and cause it to bail out immediately).
async function refresh() {
  const [data, codex, eleven, local] = await Promise.all([
    fetchUsage(),
    fetchCodexUsage(),
    fetchElevenUsage(),
    readLocalUsage().catch(() => null),
  ]);
  if (data) usageData = data;
  if (codex) codexData = codex;
  if (eleven) elevenData = eleven;
  if (local) localUsage = local;
  if (data || codex || eleven || local) lastFetch = new Date();
}

async function main() {
  process.stdout.write(ALT_ON + HIDE);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    process.stdout.write(SHOW + ALT_OFF);
  };
  process.on('SIGINT',  () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('exit', cleanup);

  render({ loading: true });
  await refresh();
  render();

  // Re-render every second so the countdowns tick in real time.
  setInterval(render, 1000);

  // Refresh data on the configured cadence (default 15 min, see config.js).
  setInterval(() => { refresh().then(render); }, REFRESH_MS);
}

main();
