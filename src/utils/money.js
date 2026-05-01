function toCents(value) {
  if (value == null || value === "") return 0;
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(number * 100);
}

function moneyPayload(value, currency = "USD") {
  return {
    amountCents: toCents(value),
    currency: currency || "USD",
  };
}

function convertAmountToUsdCents(value, { currency = "USD", fxToUsd = 1 } = {}) {
  if (currency === "USD") return { amountUsdCents: toCents(value), fxToUsd: 1, fxStatus: "ok" };
  if (!Number.isFinite(Number(fxToUsd))) {
    return { amountUsdCents: null, fxToUsd: null, fxStatus: "not_configured" };
  }
  return { amountUsdCents: Math.round(toCents(value) * Number(fxToUsd)), fxToUsd: Number(fxToUsd), fxStatus: "ok" };
}

module.exports = { toCents, moneyPayload, convertAmountToUsdCents };
