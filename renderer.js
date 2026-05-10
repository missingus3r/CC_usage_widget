// ── State ──────────────────────────────────────────────────────
let usageData = null;
let codexData = null;
let elevenData = null;
let localUsage = null;
let lastFetch = null;
let nextFetchAt = null;
let REFRESH_MS = 15 * 60 * 1000; // overwritten from config at startup
let pricing = {
  claude: {
    perMillionInput: 3,
    perMillionOutput: 15,
    perMillionCacheRead: 0.30,
    perMillionCacheCreate: 3.75,
  },
  planWeeklyEquivalent: {
    'Pro': 80,
    'MAX 5x': 400,
    'MAX 20x': 1500,
    'Plus': 50,
    'Pro+': 200,
    'Business': 200,
    'Enterprise': 500,
  },
};
const CLAUDE_PLAN = 'MAX 5x';
const RETRY_MS = 60 * 1000;       // when a fetch fails but we already have data
const INITIAL_RETRY_MS = 10 * 1000; // when we have no data yet
let tickInterval = null;
let fetchTimer = null;
let fetching = false;
// Tracks `${section}:${resetsString}` pairs we've already force-refreshed for,
// so a countdown that sits at "Now!" for a while doesn't re-trigger every tick.
const firedResets = new Set();

// ── DOM refs ───────────────────────────────────────────────────
const content = document.getElementById('content');
const loading = document.getElementById('loading');
const footerUpdated = document.getElementById('footer-updated');
const footerNext = document.getElementById('footer-next');
const btnRefresh = document.getElementById('btn-refresh');

document.getElementById('btn-min').addEventListener('click', () => window.api.minimize());
document.getElementById('btn-close').addEventListener('click', () => window.api.close());
btnRefresh.addEventListener('click', () => doFetch());

// ── Auto-resize window to content ──────────────────────────────
let resizeRaf = null;
function adjustWindowSize() {
  if (resizeRaf) cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    const widget = document.querySelector('.widget');
    if (!widget) return;
    const h = Math.ceil(widget.getBoundingClientRect().height);
    if (window.api && window.api.resizeContent) window.api.resizeContent(h);
  });
}

// ── Tabs ───────────────────────────────────────────────────────
const tabButtons = document.querySelectorAll('.tab');
const tabPanels = {
  usage: document.getElementById('tab-usage'),
  keys: document.getElementById('tab-keys'),
  settings: document.getElementById('tab-settings'),
};
tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    tabButtons.forEach((b) => b.classList.toggle('active', b === btn));
    Object.entries(tabPanels).forEach(([name, el]) => {
      el.classList.toggle('hidden', name !== target);
    });
    if (target === 'keys') loadKeys();
    if (target === 'settings') loadSettings();
    adjustWindowSize();
  });
});

// ── API Keys ───────────────────────────────────────────────────
let apiKeys = [];
const keysList = document.getElementById('keys-list');
const keyNameInput = document.getElementById('key-name');
const keyValueInput = document.getElementById('key-value');
const keyAddBtn = document.getElementById('key-add-btn');
const keyStatus = document.getElementById('key-status');

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '•'.repeat(key.length);
  return key.slice(0, 4) + '•'.repeat(Math.max(8, key.length - 8)) + key.slice(-4);
}

function setStatus(msg, kind) {
  keyStatus.textContent = msg || '';
  keyStatus.className = 'key-status' + (kind ? ` ${kind}` : '');
  if (msg) {
    setTimeout(() => {
      if (keyStatus.textContent === msg) {
        keyStatus.textContent = '';
        keyStatus.className = 'key-status';
      }
    }, 2500);
  }
}

function renderKeys() {
  if (!apiKeys.length) {
    keysList.innerHTML = `<div class="keys-empty">No API keys saved yet.</div>`;
    adjustWindowSize();
    return;
  }
  keysList.innerHTML = apiKeys.map((k, idx) => {
    const visible = !!k._visible;
    const display = visible ? k.key : maskKey(k.key);
    return `
      <div class="key-card" data-idx="${idx}">
        <div class="key-card-head">
          <span class="key-card-name">${escapeHtml(k.name)}</span>
          <div class="key-card-actions">
            <button class="key-icon-btn js-toggle" title="${visible ? 'Hide' : 'Show'}">${visible ? '🙈' : '👁'}</button>
            <button class="key-icon-btn js-copy" title="Copy">⧉</button>
            <button class="key-icon-btn danger js-delete" title="Delete">✕</button>
          </div>
        </div>
        <div class="key-value js-value">${escapeHtml(display)}</div>
      </div>`;
  }).join('');

  adjustWindowSize();

  keysList.querySelectorAll('.key-card').forEach((card) => {
    const idx = +card.dataset.idx;
    card.querySelector('.js-toggle').addEventListener('click', () => {
      apiKeys[idx]._visible = !apiKeys[idx]._visible;
      renderKeys();
    });
    card.querySelector('.js-copy').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      try {
        await navigator.clipboard.writeText(apiKeys[idx].key);
        btn.classList.add('copied');
        btn.textContent = '✓';
        setTimeout(() => {
          btn.classList.remove('copied');
          btn.textContent = '⧉';
        }, 1200);
      } catch {
        setStatus('Copy failed', 'error');
      }
    });
    card.querySelector('.js-delete').addEventListener('click', async () => {
      apiKeys.splice(idx, 1);
      await persistKeys();
      renderKeys();
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function loadKeys() {
  try {
    const list = await window.api.getApiKeys();
    apiKeys = (Array.isArray(list) ? list : []).map((k) => ({
      id: k.id || `k-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: k.name || '',
      key: k.key || '',
      _visible: false,
    }));
    renderKeys();
  } catch {
    apiKeys = [];
    renderKeys();
  }
}

async function persistKeys() {
  const payload = apiKeys.map(({ id, name, key }) => ({ id, name, key }));
  try {
    await window.api.saveApiKeys(payload);
  } catch {
    setStatus('Save failed', 'error');
  }
}

keyAddBtn.addEventListener('click', async () => {
  const name = keyNameInput.value.trim();
  const key = keyValueInput.value.trim();
  if (!name || !key) {
    setStatus('Name and key are required', 'error');
    return;
  }
  if (apiKeys.some((k) => k.name.toLowerCase() === name.toLowerCase())) {
    setStatus('A key with that name already exists', 'error');
    return;
  }
  apiKeys.push({
    id: `k-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    key,
    _visible: false,
  });
  await persistKeys();
  keyNameInput.value = '';
  keyValueInput.value = '';
  setStatus('Added', 'success');
  renderKeys();
});

keyValueInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') keyAddBtn.click();
});

// ── Settings ───────────────────────────────────────────────────
const autoLaunchCheckbox = document.getElementById('setting-autolaunch');
const settingStatus = document.getElementById('setting-status');

function setSettingStatus(msg, kind) {
  settingStatus.textContent = msg || '';
  settingStatus.className = 'setting-status' + (kind ? ` ${kind}` : '');
  if (msg) {
    setTimeout(() => {
      if (settingStatus.textContent === msg) {
        settingStatus.textContent = '';
        settingStatus.className = 'setting-status';
      }
    }, 2500);
  }
}

async function loadSettings() {
  try {
    const enabled = await window.api.getAutoLaunch();
    autoLaunchCheckbox.checked = !!enabled;
  } catch {
    autoLaunchCheckbox.checked = false;
  }
}

autoLaunchCheckbox.addEventListener('change', async () => {
  const desired = autoLaunchCheckbox.checked;
  try {
    const actual = await window.api.setAutoLaunch(desired);
    autoLaunchCheckbox.checked = !!actual;
    if (actual === desired) {
      setSettingStatus(desired ? 'Will start at login' : 'Auto-launch disabled', 'success');
    } else {
      setSettingStatus('Could not update setting', 'error');
    }
  } catch {
    autoLaunchCheckbox.checked = !desired;
    setSettingStatus('Could not update setting', 'error');
  }
});

// ── Reset date parser ──────────────────────────────────────────
// `referenceTime` anchors "next occurrence" math to when the data was
// fetched, not to the wall clock at tick time. Without this, a string
// like "Resets 10am" would silently roll forward to tomorrow once 10am
// passes, making the countdown jump to ~23h instead of crossing zero.
function parseResetDate(resetStr, referenceTime) {
  const now = referenceTime || new Date();

  const timeMatch = resetStr.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  let hour = 0;
  let minute = 0;
  if (timeMatch) {
    hour = parseInt(timeMatch[1]);
    minute = timeMatch[2] ? parseInt(timeMatch[2]) : 0;
    const ampm = timeMatch[3].toLowerCase();
    if (ampm === 'pm' && hour !== 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
  }

  const months = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
  const dateMatch = resetStr.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})/i);

  let target;
  if (dateMatch) {
    const month = months[dateMatch[1].toLowerCase()];
    const day = parseInt(dateMatch[2]);
    target = new Date(now.getFullYear(), month, day, hour, minute, 0);
    if (target < now && (now - target) > 180 * 24 * 3600 * 1000) {
      target.setFullYear(target.getFullYear() + 1);
    }
  } else {
    target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
  }

  // Convert from ART (UTC-3) to local
  const localOffsetMin = now.getTimezoneOffset();
  const artOffsetMin = 180;
  const diffMin = artOffsetMin - localOffsetMin;
  target = new Date(target.getTime() + diffMin * 60 * 1000);

  return target;
}

// Codex /status prints resets in local time, with formats like
// "23:51" or "18:51 on 28 Apr".
function parseCodexResetDate(resetStr, referenceTime) {
  const now = referenceTime || new Date();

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

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

function attachResetDates(data, parser, sections, fetchedAt) {
  if (!data) return;
  for (const k of sections) {
    const s = data[k];
    if (s && s.resets) s.resetAt = parser(s.resets, fetchedAt);
  }
}

// ── Countdown formatter ────────────────────────────────────────
function fmtCountdown(ms) {
  if (ms <= 0) return 'Now!';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  parts.push(`${sec}s`);
  return parts.join(' ');
}

// ── Bar color class ────────────────────────────────────────────
function barClass(pct) {
  if (pct >= 75) return 'red';
  if (pct >= 50) return 'yellow';
  return 'green';
}

function pctColor(pct) {
  if (pct >= 75) return '#ef4444';
  if (pct >= 50) return '#facc15';
  return '#4ade80';
}

// ── Number formatter (compact) ─────────────────────────────────
function fmtNum(n) {
  if (n == null || !isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (abs >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (abs >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

// ── USD formatter ──────────────────────────────────────────────
function fmtUSD(n) {
  if (n == null || !isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1000) return `$${n.toFixed(0)}`;
  if (abs >= 100)  return `$${n.toFixed(1)}`;
  return `$${n.toFixed(2)}`;
}

// ── Cost helpers ───────────────────────────────────────────────
function localApiCost(t) {
  if (!t) return 0;
  const p = pricing.claude;
  return (
    (t.input || 0)       * p.perMillionInput +
    (t.output || 0)      * p.perMillionOutput +
    (t.cacheRead || 0)   * p.perMillionCacheRead +
    (t.cacheCreate || 0) * p.perMillionCacheCreate
  ) / 1e6;
}

function planWeeklyCost(plan, pct) {
  if (!plan || pct == null) return null;
  const eq = pricing.planWeeklyEquivalent[plan];
  if (eq == null) return null;
  return (pct / 100) * eq;
}

// ── Build sections HTML (static parts) ─────────────────────────
function buildSections() {
  if (!usageData && !codexData && !elevenData && !localUsage) return;

  let html = '';

  if (usageData) {
  html += '<div class="provider-header">Claude · MAX 5x</div>';

  if (usageData.session) {
    html += `
      <div class="section">
        <div class="section-header">
          <span class="section-label">Current Session</span>
          <span class="section-pct" style="color:${pctColor(usageData.session.pct)}">${usageData.session.pct}%</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${barClass(usageData.session.pct)}" style="width:${usageData.session.pct}%"></div></div>
        <div class="countdown">
          Resets in <span class="countdown-value" id="cd-session">—</span>
        </div>
      </div>`;
  }

  if (usageData.weekAll) {
    html += `
      <div class="section">
        <div class="section-header">
          <span class="section-label">Weekly · All Models</span>
          <span class="section-pct" style="color:${pctColor(usageData.weekAll.pct)}">${usageData.weekAll.pct}%</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${barClass(usageData.weekAll.pct)}" style="width:${usageData.weekAll.pct}%"></div></div>
        <div class="countdown">
          Resets in <span class="countdown-value" id="cd-week">—</span>
        </div>
      </div>`;
  }

  if (usageData.weekSonnet) {
    html += `
      <div class="section">
        <div class="section-header">
          <span class="section-label">Weekly · Sonnet Only</span>
          <span class="section-pct" style="color:${pctColor(usageData.weekSonnet.pct)}">${usageData.weekSonnet.pct}%</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${barClass(usageData.weekSonnet.pct)}" style="width:${usageData.weekSonnet.pct}%"></div></div>
      </div>`;
  }

  if (usageData.extra) {
    html += `
      <div class="section">
        <div class="section-header">
          <span class="section-label">Extra Usage</span>
          <span class="section-pct" style="color:${pctColor(usageData.extra.pct)}">${usageData.extra.pct}%</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${barClass(usageData.extra.pct)}" style="width:${usageData.extra.pct}%"></div></div>
        <div class="spent">
          <span class="spent-value">$${usageData.extra.spent}</span> / $${usageData.extra.total} spent
        </div>
        <div class="countdown">
          Resets in <span class="countdown-value" id="cd-extra">—</span>
        </div>
      </div>`;
  }

  if (usageData.insight) {
    html += `<div class="divider"></div>`;
    html += `<div class="insight"><span>⚡</span><span>${usageData.insight}</span></div>`;
  }

  if (usageData.weekAll) {
    const weekCost = planWeeklyCost(CLAUDE_PLAN, usageData.weekAll.pct);
    const eq = pricing.planWeeklyEquivalent[CLAUDE_PLAN];
    if (weekCost != null) {
      html += `
        <div class="api-cost" title="Estimated API equivalent for ${usageData.weekAll.pct}% of the ${CLAUDE_PLAN} weekly plan (≈ ${fmtUSD(eq)}/wk).">
          ≈ <span class="api-cost-value">${fmtUSD(weekCost)}</span>
          <span class="api-cost-suffix">in API · this week</span>
        </div>`;
    }
  }
  } // end Claude block

  if (codexData) {
    if (usageData) html += `<div class="divider"></div>`;
    const acct = codexData.account ? ` · ${codexData.account.plan}` : '';
    html += `<div class="provider-header">Codex${acct}</div>`;

    if (codexData.session5h) {
      const p = codexData.session5h.pct;
      html += `
        <div class="section">
          <div class="section-header">
            <span class="section-label">5h limit</span>
            <span class="section-pct" style="color:${pctColor(p)}">${p}%</span>
          </div>
          <div class="bar-track"><div class="bar-fill ${barClass(p)}" style="width:${p}%"></div></div>
          <div class="countdown">
            Resets in <span class="countdown-value" id="cd-codex-5h">—</span>
          </div>
        </div>`;
    }

    if (codexData.weekly) {
      const p = codexData.weekly.pct;
      html += `
        <div class="section">
          <div class="section-header">
            <span class="section-label">Weekly limit</span>
            <span class="section-pct" style="color:${pctColor(p)}">${p}%</span>
          </div>
          <div class="bar-track"><div class="bar-fill ${barClass(p)}" style="width:${p}%"></div></div>
          <div class="countdown">
            Resets in <span class="countdown-value" id="cd-codex-week">—</span>
          </div>
        </div>`;

      const codexPlan = codexData.account?.plan;
      const weekCost = planWeeklyCost(codexPlan, p);
      const eq = codexPlan ? pricing.planWeeklyEquivalent[codexPlan] : null;
      if (weekCost != null) {
        html += `
          <div class="api-cost" title="Estimated API equivalent for ${p}% of the ${codexPlan} weekly plan (≈ ${fmtUSD(eq)}/wk).">
            ≈ <span class="api-cost-value">${fmtUSD(weekCost)}</span>
            <span class="api-cost-suffix">in API · this week</span>
          </div>`;
      }
    }
  }

  if (elevenData && elevenData.characters && elevenData.characters.pct != null) {
    if (usageData || codexData) html += `<div class="divider"></div>`;
    const tier = elevenData.tier ? ` · ${elevenData.tier}` : '';
    html += `<div class="provider-header">ElevenLabs${tier}</div>`;

    const c = elevenData.characters;
    html += `
      <div class="section">
        <div class="section-header">
          <span class="section-label">Characters</span>
          <span class="section-pct" style="color:${pctColor(c.pct)}">${c.pct}%</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${barClass(c.pct)}" style="width:${c.pct}%"></div></div>
        <div class="spent">
          <span class="spent-value">${fmtNum(c.used)}</span> / ${fmtNum(c.limit)} used
        </div>
        ${elevenData.resetUnix ? `<div class="countdown">
          Resets in <span class="countdown-value" id="cd-eleven">—</span>
        </div>` : ''}
      </div>`;

    const v = elevenData.voices;
    if (v && v.limit != null) {
      html += `
        <div class="section">
          <div class="section-header">
            <span class="section-label">Voice slots</span>
            <span class="section-pct" style="color:#a1a1aa">${v.used ?? 0} / ${v.limit}</span>
          </div>
        </div>`;
    }
  }

  if (localUsage) {
    const tokenTotal = (t) => t.input + t.output + t.cacheRead + t.cacheCreate;

    const stackedBar = (t) => {
      const total = tokenTotal(t);
      if (total === 0) return `<div class="local-stacked-bar empty"></div>`;
      const inPct    = (t.input  / total) * 100;
      const outPct   = (t.output / total) * 100;
      const cachePct = ((t.cacheRead + t.cacheCreate) / total) * 100;
      return `
        <div class="local-stacked-bar">
          <div class="seg seg-in"    style="width:${inPct}%"    title="Input ${fmtNum(t.input)}"></div>
          <div class="seg seg-out"   style="width:${outPct}%"   title="Output ${fmtNum(t.output)}"></div>
          <div class="seg seg-cache" style="width:${cachePct}%" title="Cache ${fmtNum(t.cacheRead + t.cacheCreate)}"></div>
        </div>`;
    };

    const legend = (t) => `
      <div class="local-legend">
        <span class="leg"><i class="dot dot-in"></i>In <b>${fmtNum(t.input)}</b></span>
        <span class="leg"><i class="dot dot-out"></i>Out <b>${fmtNum(t.output)}</b></span>
        <span class="leg"><i class="dot dot-cache"></i>Cache <b>${fmtNum(t.cacheRead + t.cacheCreate)}</b></span>
        <span class="leg leg-msgs">${t.messages} msgs</span>
      </div>`;

    const row = (label, t) => `
      <div class="local-row">
        <div class="local-row-head">
          <span class="local-row-label">${label}</span>
          <span class="local-row-total">${fmtNum(tokenTotal(t))}</span>
        </div>
        ${stackedBar(t)}
        ${legend(t)}
      </div>`;

    const sparkline = () => {
      const totals = localUsage.daily.map(d => tokenTotal(d.totals));
      const maxT   = Math.max(1, ...totals);
      const maxM   = Math.max(1, ...localUsage.daily.map(d => d.totals.messages));
      const lastIdx = localUsage.daily.length - 1;
      return `
        <div class="local-spark-title">Last 7 days · tokens · messages</div>
        <div class="local-sparkline">
          ${localUsage.daily.map((d, i) => {
            const t   = totals[i];
            const msg = d.totals.messages;
            const hT  = t   > 0 ? Math.max(3, (t   / maxT) * 100) : 0;
            const hM  = msg > 0 ? Math.max(3, (msg / maxM) * 100) : 0;
            const isToday = i === lastIdx;
            return `
              <div class="spark-col${isToday ? ' spark-today' : ''}" title="${d.label} ${d.date}&#10;${fmtNum(t)} tokens · ${msg} msgs">
                <div class="spark-track">
                  <div class="spark-bar spark-bar-tok" style="height:${hT}%"></div>
                  <div class="spark-bar spark-bar-msg" style="height:${hM}%"></div>
                </div>
                <span class="spark-label">${d.label[0]}</span>
              </div>`;
          }).join('')}
        </div>`;
    };

    const todayCost = localApiCost(localUsage.today);
    const weekCost  = localApiCost(localUsage.week);

    if (usageData || codexData || elevenData) html += `<div class="divider"></div>`;
    html += `
      <div class="section local-section">
        <div class="section-header">
          <span class="section-label">Local Tokens</span>
        </div>
        ${row('Today', localUsage.today)}
        ${row('7 days', localUsage.week)}
        ${sparkline()}
        <div class="api-cost" title="Estimated API cost for these tokens at Sonnet list pricing.">
          Today ≈ <span class="api-cost-value">${fmtUSD(todayCost)}</span>
          <span class="api-cost-sep">·</span>
          7d ≈ <span class="api-cost-value">${fmtUSD(weekCost)}</span>
          <span class="api-cost-suffix">API</span>
        </div>
      </div>`;
  }

  content.innerHTML = html;
  adjustWindowSize();
}

// ── Tick: update countdowns every second ───────────────────────
function tick() {
  const now = new Date();
  let forceRefresh = false;

  // `rolling5h` sections (Claude Current Session, Codex 5h limit) snap to a
  // fresh 5-hour placeholder when the original reset passes, so the UI matches
  // the new window Claude/Codex actually opens until the next fetch confirms it.
  const updateSection = (prefix, data, section, elId, rolling5h) => {
    const d = data?.[section];
    if (!d || !d.resetAt) return;
    const el = document.getElementById(elId);
    if (!el) return;
    let remaining = d.resetAt.getTime() - now.getTime();
    if (remaining <= 0) {
      const key = `${prefix}:${section}:${d.resetAt.getTime()}`;
      if (!firedResets.has(key)) {
        firedResets.add(key);
        forceRefresh = true;
        if (rolling5h) {
          d.resetAt = new Date(now.getTime() + FIVE_HOURS_MS);
          remaining = FIVE_HOURS_MS;
        }
      }
    }
    el.textContent = fmtCountdown(Math.max(0, remaining));
  };

  updateSection('claude', usageData, 'session', 'cd-session', true);
  updateSection('claude', usageData, 'weekAll', 'cd-week', false);
  updateSection('claude', usageData, 'extra', 'cd-extra', false);
  updateSection('codex', codexData, 'session5h', 'cd-codex-5h', true);
  updateSection('codex', codexData, 'weekly', 'cd-codex-week', false);

  if (elevenData?.resetUnix) {
    const el = document.getElementById('cd-eleven');
    if (el) {
      const remaining = elevenData.resetUnix * 1000 - now.getTime();
      el.textContent = fmtCountdown(remaining);
      if (remaining <= 0) {
        const key = `eleven:${elevenData.resetUnix}`;
        if (!firedResets.has(key)) {
          firedResets.add(key);
          forceRefresh = true;
        }
      }
    }
  }

  // Footer: next refresh
  if (nextFetchAt) {
    footerNext.textContent = `↻ ${fmtCountdown(nextFetchAt - now)}`;
  } else if (fetching) {
    footerNext.textContent = `↻ fetching…`;
  }

  if (forceRefresh && !fetching) doFetch();
}

// ── Scheduling ─────────────────────────────────────────────────
function scheduleNextFetch(delay) {
  if (fetchTimer) clearTimeout(fetchTimer);
  nextFetchAt = new Date(Date.now() + delay);
  fetchTimer = setTimeout(() => {
    fetchTimer = null;
    doFetch();
  }, delay);
}

// ── Fetch usage ────────────────────────────────────────────────
async function doFetch() {
  if (fetching) return;
  if (fetchTimer) { clearTimeout(fetchTimer); fetchTimer = null; }
  fetching = true;
  nextFetchAt = null;
  btnRefresh.classList.add('spinning');

  if (!usageData) {
    loading.style.display = 'flex';
  }

  let data = null;
  let codex = null;
  let eleven = null;
  let local = null;
  try {
    [data, codex, eleven, local] = await Promise.all([
      window.api.fetchUsage().catch(() => null),
      window.api.fetchCodexUsage().catch(() => null),
      window.api.fetchElevenUsage().catch(() => null),
      window.api.fetchLocalUsage().catch(() => null),
    ]);
  } finally {
    btnRefresh.classList.remove('spinning');
    fetching = false;
  }

  const fetchedAt = new Date();

  if (local) localUsage = local;
  if (codex) {
    codexData = codex;
    attachResetDates(codex, parseCodexResetDate, ['session5h', 'weekly'], fetchedAt);
    window.api.sendCodexUsage(codex);
  }
  if (eleven && !eleven.error) {
    elevenData = eleven;
    window.api.sendElevenUsage(eleven);
  }

  const gotAny = !!(data || codex || (eleven && !eleven.error));

  if (data) {
    usageData = data;
    attachResetDates(data, parseResetDate, ['session', 'weekAll', 'extra'], fetchedAt);
    window.api.sendUsage(data);
  }

  if (gotAny) {
    lastFetch = new Date();
    loading.style.display = 'none';
    const timeStr = lastFetch.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    footerUpdated.textContent = `Updated ${timeStr}`;
    buildSections();
    scheduleNextFetch(REFRESH_MS);
  } else if (!usageData && !codexData && !elevenData) {
    loading.querySelector('span').textContent = 'Could not fetch data. Retrying...';
    scheduleNextFetch(INITIAL_RETRY_MS);
  } else {
    if (local) buildSections();
    // Keep the old data visible but retry sooner than REFRESH_MS.
    scheduleNextFetch(RETRY_MS);
  }

  tick();
}

// ── Init ───────────────────────────────────────────────────────
(async () => {
  try {
    const cfg = await window.api.getConfig();
    if (cfg?.refreshMinutes > 0) REFRESH_MS = cfg.refreshMinutes * 60 * 1000;
    if (cfg?.pricing) {
      if (cfg.pricing.claude) {
        pricing.claude = { ...pricing.claude, ...cfg.pricing.claude };
      }
      if (cfg.pricing.planWeeklyEquivalent) {
        pricing.planWeeklyEquivalent = {
          ...pricing.planWeeklyEquivalent,
          ...cfg.pricing.planWeeklyEquivalent,
        };
      }
    }
  } catch {}
  window.api.onRefresh(() => doFetch());
  adjustWindowSize();
  doFetch();
  tickInterval = setInterval(tick, 1000);
  window.addEventListener('load', adjustWindowSize);
})();
