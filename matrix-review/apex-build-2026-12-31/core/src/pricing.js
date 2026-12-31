/**
 * Apex commercial pricing constants.
 *
 * Fixed by the business, not configurable at runtime:
 *  - £495 setup
 *  - £79/month
 *  - payments only via Levy & Loom
 *  - Apex never holds customer money
 */

export const APEX_PRICING = Object.freeze({
  currency: 'GBP',
  setupPence: 49500,
  setupGBP: 495,
  monthlyPence: 7900,
  monthlyGBP: 79,
  paymentRoute: 'Levy & Loom',
  apexHoldsCustomerMoney: false,
  freePlan: false,
});

export class PaymentRouteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PaymentRouteError';
    this.code = 'PAYMENT_ROUTE_NOT_ALLOWED';
  }
}

/** Format integer pence as GBP, e.g. 49500 -> "£495.00". */
export function formatGBP(pence) {
  if (!Number.isInteger(pence)) {
    throw new TypeError(`formatGBP expects integer pence, got: ${pence}`);
  }
  const sign = pence < 0 ? '-' : '';
  const abs = Math.abs(pence);
  const pounds = Math.floor(abs / 100);
  const remainder = String(abs % 100).padStart(2, '0');
  return `${sign}£${pounds}.${remainder}`;
}

/**
 * Unicode lookalikes that must fold to their Latin twin before comparison
 * (Matrix R5): "Ápex" and Cyrillic "Аpex" are Apex, however they are
 * spelled. Accented Latin, fullwidth, mathematical and circled letters
 * fold via NFKD + combining-mark stripping in normaliseName; Cyrillic,
 * Greek, Armenian and small-capital letters have no decomposition, so
 * they are mapped explicitly here. Keys are the lowercased forms.
 */
const CONFUSABLES = Object.freeze({
  // Cyrillic lookalikes
  '\u0430': 'a', '\u0432': 'b', '\u0435': 'e', '\u043a': 'k',
  '\u043c': 'm', '\u043d': 'h', '\u043e': 'o', '\u0440': 'p',
  '\u0441': 'c', '\u0442': 't', '\u0443': 'y', '\u0445': 'x',
  '\u0455': 's', '\u0456': 'i', '\u0458': 'j', '\u04bb': 'h',
  '\u04cf': 'l', '\u0501': 'd', '\u051b': 'q', '\u051d': 'w',
  // Greek lookalikes
  '\u03b1': 'a', '\u03b2': 'b', '\u03b5': 'e', '\u03b7': 'n',
  '\u03b9': 'i', '\u03ba': 'k', '\u03bc': 'u', '\u03bd': 'v',
  '\u03bf': 'o', '\u03c0': 'n', '\u03c1': 'p', '\u03c4': 't',
  '\u03c5': 'u', '\u03c7': 'x', '\u03c9': 'w',
  // Armenian lookalikes
  '\u0561': 'a', '\u0565': 'e', '\u056c': 'l', '\u056d': 'x',
  '\u0570': 'h', '\u057d': 's', '\u057f': 't', '\u0580': 'p',
  '\u0585': 'o',
  // Small capitals / modifier letters
  '\u1d00': 'a', '\u0299': 'b', '\u1d04': 'c', '\u1d05': 'd',
  '\u1d07': 'e', '\ua730': 'f', '\u0262': 'g', '\u029c': 'h',
  '\u026a': 'i', '\u1d0a': 'j', '\u1d0b': 'k', '\u029f': 'l',
  '\u1d0d': 'm', '\u0274': 'n', '\u1d0f': 'o', '\u1d18': 'p',
  '\u0280': 'r', '\ua731': 's', '\u1d1b': 't', '\u1d1c': 'u',
  '\u1d20': 'v', '\u1d21': 'w', '\u028f': 'y', '\u1d22': 'z',
  '\u0251': 'a', '\u0261': 'g', '\u0269': 'i',
  // Latin letters with no NFKD decomposition
  '\u00e6': 'ae', '\u0153': 'oe', '\u00df': 'ss', '\u00f8': 'o',
  '\u0111': 'd', '\u00f0': 'd', '\u0142': 'l', '\u00fe': 'th',
  '\u0127': 'h', '\u014b': 'n', '\u0192': 'f', '\u0131': 'i',
  '\u017f': 's',
});

/**
 * Normalise a holder name for comparison: NFKD decomposition (fullwidth,
 * mathematical, circled and ligature forms fold to ASCII), combining
 * marks stripped (Á -> A), case folded, known unicode lookalikes mapped
 * to Latin, then spacing/punctuation/zero-width characters removed.
 */
function normaliseName(value) {
  const folded = value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
  let mapped = '';
  for (const char of folded) mapped += CONFUSABLES[char] ?? char;
  return mapped.replace(/[^a-z0-9]+/g, '');
}

/**
 * The only permitted payment route is Levy & Loom.
 * Any other route (including a route that would have Apex hold the
 * customer's money) is rejected.
 */
export function assertPaymentRoute(route) {
  if (route !== APEX_PRICING.paymentRoute) {
    throw new PaymentRouteError(
      `Payments must go via ${APEX_PRICING.paymentRoute} only; ` +
        `Apex never holds customer money. Rejected route: ${String(route)}`,
    );
  }
  return true;
}

/**
 * Apex must never be the holder/custodian of customer funds.
 * Fail closed (Matrix D5 + R5): the holder must be a named non-Apex
 * holder. Any Apex variant ("Apex", "Apex Field Operations", "APEX Ltd",
 * "apex-field-operations", accented "Ápex", Cyrillic/Greek/fullwidth/
 * small-capital lookalikes, Seeded Health in any of those spellings, …)
 * is blocked, as are null/empty/non-string holders and holders that
 * normalise to nothing (punctuation/emoji only) — an unnamed holder
 * cannot be shown not to be Apex. This guard only excludes Apex; the
 * load-bearing route guard is assertPaymentRoute (Levy & Loom only).
 */
export function assertApexDoesNotHoldCustomerMoney(holder) {
  if (typeof holder !== 'string' || !holder.trim()) {
    throw new PaymentRouteError(
      'A named holder is required; Apex never holds customer money, ' +
        'payments go via Levy & Loom only.',
    );
  }
  const normalised = normaliseName(holder);
  if (!normalised) {
    throw new PaymentRouteError(
      'A named holder is required; Apex never holds customer money, ' +
        'payments go via Levy & Loom only.',
    );
  }
  if (normalised.includes('apex') || normalised.includes('seededhealth')) {
    throw new PaymentRouteError(
      'Apex never holds customer money; payments go via Levy & Loom only.',
    );
  }
  return true;
}
