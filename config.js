const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  refreshMinutes: 15,
  pricing: {
    // Per-1M-token rates (USD) used to translate raw local token counts into
    // an estimated API cost. Defaults to Sonnet 4.6 list pricing.
    claude: {
      perMillionInput: 3,
      perMillionOutput: 15,
      perMillionCacheRead: 0.30,
      perMillionCacheCreate: 3.75,
    },
    // Estimated weekly API equivalent (USD) for each plan tier — used to turn
    // "% of weekly plan consumed" into a dollar figure. Override per plan.
    planWeeklyEquivalent: {
      'Pro': 80,
      'MAX 5x': 400,
      'MAX 20x': 1500,
      'Plus': 50,
      'Pro+': 200,
      'Business': 200,
      'Enterprise': 500,
    },
  },
};

const CONFIG_PATH = path.join(__dirname, 'config.json');

function mergePricing(parsed) {
  const userPricing = (parsed && parsed.pricing) || {};
  return {
    claude: { ...DEFAULTS.pricing.claude, ...(userPricing.claude || {}) },
    planWeeklyEquivalent: {
      ...DEFAULTS.pricing.planWeeklyEquivalent,
      ...(userPricing.planWeeklyEquivalent || {}),
    },
  };
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    const cfg = { ...DEFAULTS, ...parsed };
    cfg.pricing = mergePricing(parsed);
    if (!(typeof cfg.refreshMinutes === 'number' && cfg.refreshMinutes > 0)) {
      cfg.refreshMinutes = DEFAULTS.refreshMinutes;
    }
    if (!Array.isArray(cfg.apiKeys)) cfg.apiKeys = [];
    return cfg;
  } catch {
    return { ...DEFAULTS, apiKeys: [], pricing: mergePricing(null) };
  }
}

function saveConfig(patch) {
  const current = loadConfig();
  const merged = { ...current, ...patch };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf-8');
  return merged;
}

module.exports = { loadConfig, saveConfig, DEFAULTS, CONFIG_PATH };
