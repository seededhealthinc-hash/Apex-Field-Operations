/**
 * Quote safeguards (P0).
 *
 * Rules:
 *  1. Every new quote defaults to "Pending Review" — never Sent.
 *  2. A blank rate means NO price. It is never treated as £0 and never
 *     filled in from anywhere.
 *  3. A variable price is never invented: a variable line with no explicit
 *     rate entered by the tradesperson has no price. Estimates/ranges on
 *     the line do not become a price.
 *  4. An incomplete price blocks approval, with actionable issues naming
 *     exactly which line needs what.
 *  5. Fixed rate-card auto-confirm is allowed ONLY when every gate passes.
 *     Any missing/false gate fails closed back to Pending Review.
 *
 * Money is integer pence throughout. An explicit rate of 0 is a real,
 * entered price (£0); blank/null/undefined/'' is not. Line totals are
 * computed in integer arithmetic only — quantity as integer hundredths
 * times integer ratePence, half-up to whole pence — never as a float
 * product: 1.15 × 50p is exactly 57.5p and must round to 58p, where
 * Math.round(1.15 * 50) gives 57 because the float product is
 * 57.49999999999999 (Matrix PR3).
 *
 * Status transitions are enforced here too (Matrix D2): approve only from
 * Pending Review / Change Requested, auto-confirm only from Pending
 * Review. Terminal or unknown statuses can never be resurrected or
 * demoted by these functions. Quantities/rates/totals are bounded and
 * finite (D3), and returned quotes are deep-frozen clones.
 */

import { frozenClone } from './deep-freeze.js';

/** Hard bounds so no line can produce a £0-by-rounding or Infinity total. */
export const QUOTE_LIMITS = Object.freeze({
  minQuantity: 0.01,
  maxQuantity: 10_000,
  quantityDecimalPlaces: 2,
  maxRatePence: 100_000_000, // £1,000,000 per unit
  maxLineTotalPence: 1_000_000_000, // £10,000,000 per line
  maxTotalPence: 1_000_000_000, // £10,000,000 per quote
  maxLines: 500,
});

export const QuoteStatus = Object.freeze({
  PENDING_REVIEW: 'Pending Review',
  APPROVED: 'Approved',
  AUTO_CONFIRMED: 'Auto-confirmed',
  CHANGE_REQUESTED: 'Change Requested',
  REJECTED: 'Rejected',
});

export class QuoteApprovalBlockedError extends Error {
  constructor(issues) {
    super(
      'Quote cannot be approved yet: ' +
        issues.map((issue) => issue.message).join(' '),
    );
    this.name = 'QuoteApprovalBlockedError';
    this.code = 'QUOTE_APPROVAL_BLOCKED';
    this.issues = issues;
  }
}

function isBlankRate(ratePence) {
  return (
    ratePence === null ||
    ratePence === undefined ||
    (typeof ratePence === 'string' && ratePence.trim() === '')
  );
}

function lineLabel(line, index) {
  const description =
    line && typeof line.description === 'string' && line.description.trim()
      ? line.description.trim()
      : '(no description)';
  return `Line ${index + 1} "${description}"`;
}

/**
 * Inspect quote lines. Returns per-line pricing state plus every issue
 * that makes the price incomplete or invalid. Pure; never invents a rate.
 *
 * Line shape:
 *   {
 *     description: string,
 *     quantity?: number            (default 1; 0.01–10000, ≤2 decimal places)
 *     ratePence?: number | null    (integer pence; blank = no price)
 *     rateType?: 'fixed' | 'variable'   (default 'fixed')
 *     source?: 'rate-card' | 'manual'   (default 'manual')
 *     rateCardId?: string          (required for rate-card lines)
 *   }
 */
export function inspectQuoteLines(lines) {
  const issues = [];
  const inspected = [];

  if (Array.isArray(lines) && lines.length > QUOTE_LIMITS.maxLines) {
    issues.push({
      code: 'TOO_MANY_LINES',
      lineIndex: null,
      message: `A quote can have at most ${QUOTE_LIMITS.maxLines} lines.`,
    });
    return frozenClone({ lines: inspected, issues, isPriceComplete: false, totalPence: null });
  }

  if (!Array.isArray(lines) || lines.length === 0) {
    issues.push({
      code: 'NO_LINES',
      lineIndex: null,
      message: 'Add at least one priced line before this quote can be approved.',
    });
    return frozenClone({ lines: inspected, issues, isPriceComplete: false, totalPence: null });
  }

  let totalPence = 0;

  lines.forEach((rawLine, index) => {
    const line = rawLine ?? {};
    const label = lineLabel(line, index);
    const quantity = line.quantity === undefined ? 1 : line.quantity;
    const rateType = line.rateType === undefined ? 'fixed' : line.rateType;
    const source = line.source === undefined ? 'manual' : line.source;
    let lineTotalPence = null;
    let priced = true;

    if (typeof line.description !== 'string' || !line.description.trim()) {
      priced = false;
      issues.push({
        code: 'MISSING_DESCRIPTION',
        lineIndex: index,
        message: `${label}: add a description so the customer knows what this line is.`,
      });
    }

    if (
      typeof quantity !== 'number' ||
      !Number.isFinite(quantity) ||
      quantity < QUOTE_LIMITS.minQuantity ||
      quantity > QUOTE_LIMITS.maxQuantity ||
      Math.abs(quantity * 100 - Math.round(quantity * 100)) > 1e-9
    ) {
      priced = false;
      issues.push({
        code: 'INVALID_QUANTITY',
        lineIndex: index,
        message:
          `${label}: enter a quantity between ${QUOTE_LIMITS.minQuantity} and ` +
          `${QUOTE_LIMITS.maxQuantity}, to at most ` +
          `${QUOTE_LIMITS.quantityDecimalPlaces} decimal places.`,
      });
    }

    if (rateType !== 'fixed' && rateType !== 'variable') {
      priced = false;
      issues.push({
        code: 'INVALID_RATE_TYPE',
        lineIndex: index,
        message: `${label}: rate type must be "fixed" or "variable".`,
      });
    }

    if (isBlankRate(line.ratePence)) {
      // Blank rate = no price. For a variable line this is also where an
      // invented price would sneak in — it must not: no estimate, range,
      // average or default is ever substituted.
      priced = false;
      issues.push({
        code: rateType === 'variable' ? 'VARIABLE_PRICE_NOT_ENTERED' : 'BLANK_RATE',
        lineIndex: index,
        message:
          rateType === 'variable'
            ? `${label}: this is a variable price and no rate has been entered. Enter the rate yourself — Apex will not invent one.`
            : `${label}: the rate is blank, so this line has no price. Enter a rate (enter 0 only if it is genuinely free).`,
      });
    } else if (
      !Number.isSafeInteger(line.ratePence) ||
      line.ratePence < 0 ||
      line.ratePence > QUOTE_LIMITS.maxRatePence
    ) {
      priced = false;
      issues.push({
        code: 'INVALID_RATE',
        lineIndex: index,
        message:
          `${label}: enter the rate as a whole number of pence, 0 or more, ` +
          `up to ${QUOTE_LIMITS.maxRatePence} pence.`,
      });
    }

    if (priced) {
      // Integer arithmetic only (Matrix PR3): quantity is validated to
      // at most 2 decimal places, so it is an exact count of hundredths.
      // total pence = hundredths × ratePence / 100, rounded half-up:
      // floor((numerator + 50) / 100). Bounds keep the numerator a safe
      // integer (≤ 1,000,000 × 100,000,000 = 1e14 < 2^53), so no float
      // product can shave a half-penny off (1.15 × 50p = 58p, not 57p).
      const quantityHundredths = Math.round(quantity * 100);
      const numerator = quantityHundredths * line.ratePence;
      lineTotalPence = Math.floor((numerator + 50) / 100);
      if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(lineTotalPence)) {
        priced = false;
        lineTotalPence = null;
        issues.push({
          code: 'LINE_TOTAL_OUT_OF_RANGE',
          lineIndex: index,
          message: `${label}: this line total is out of range; check the quantity and rate.`,
        });
      } else if (line.ratePence > 0 && lineTotalPence === 0) {
        // A priced line must never round down to a £0 complete total.
        priced = false;
        lineTotalPence = null;
        issues.push({
          code: 'LINE_TOTAL_ROUNDS_TO_ZERO',
          lineIndex: index,
          message:
            `${label}: this quantity and rate round to £0. ` +
            'Enter a quantity/rate that prices the line, or 0 if it is genuinely free.',
        });
      } else if (lineTotalPence > QUOTE_LIMITS.maxLineTotalPence) {
        priced = false;
        lineTotalPence = null;
        issues.push({
          code: 'LINE_TOTAL_OUT_OF_RANGE',
          lineIndex: index,
          message: `${label}: this line total is over the maximum allowed; check the quantity and rate.`,
        });
      } else {
        totalPence += lineTotalPence;
      }
    }

    inspected.push({
      ...line,
      description:
        typeof line.description === 'string' ? line.description.trim() : line.description,
      quantity,
      rateType,
      source,
      ratePence: isBlankRate(line.ratePence) ? null : line.ratePence,
      lineTotalPence,
      isPriced: priced,
    });
  });

  if (
    issues.length === 0 &&
    (!Number.isSafeInteger(totalPence) || totalPence > QUOTE_LIMITS.maxTotalPence)
  ) {
    issues.push({
      code: 'TOTAL_OUT_OF_RANGE',
      lineIndex: null,
      message: 'This quote total is over the maximum allowed; check the quantities and rates.',
    });
  }

  const isPriceComplete = issues.length === 0;
  return frozenClone({
    lines: inspected,
    issues,
    isPriceComplete,
    // No partial totals: an incomplete price has NO total, so nothing
    // downstream can accidentally quote a made-up number.
    totalPence: isPriceComplete ? totalPence : null,
  });
}

/**
 * Create a quote. Always starts at Pending Review, whatever status the
 * caller asks for. The total is recomputed from the lines, never trusted
 * from the caller.
 */
export function createQuote({ id, customerId = null, lines = [], version = 1 } = {}) {
  if (!id || typeof id !== 'string') {
    throw new TypeError('createQuote requires a string id.');
  }
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError('createQuote version must be a positive integer.');
  }
  const inspected = inspectQuoteLines(lines);
  return frozenClone({
    id,
    customerId,
    // Quote revision (APEX-016 round 2): approval binds to the version
    // that was reviewed. Any line/amount revision bumps it (see
    // reviseQuote), so a stale review can never approve a new amount.
    version,
    status: QuoteStatus.PENDING_REVIEW,
    lines: inspected.lines,
    isPriceComplete: inspected.isPriceComplete,
    totalPence: inspected.totalPence,
    priceIssues: inspected.issues,
  });
}

/**
 * Revise a quote's lines while it is still reviewable. Returns a new
 * Pending Review quote; the version bumps whenever the inspected lines
 * (and therefore the amount a reviewer saw) change in any way, so an
 * approval carrying the old reviewed version is stale and blocked.
 * A byte-identical re-save keeps the version (nothing changed).
 */
export function reviseQuote(quote, lines) {
  if (
    quote === null ||
    typeof quote !== 'object' ||
    typeof quote.id !== 'string' ||
    quote.id === ''
  ) {
    throw new TypeError('reviseQuote requires a quote with a string id.');
  }
  if (!APPROVABLE_STATUSES.has(quote.status)) {
    throw new QuoteApprovalBlockedError([
      {
        code: 'INVALID_STATUS',
        lineIndex: null,
        message:
          `This quote is "${String(quote.status ?? 'unknown')}" and cannot be revised. ` +
          'Only a Pending Review or Change Requested quote can be revised.',
      },
    ]);
  }
  const currentVersion =
    Number.isSafeInteger(quote.version) && quote.version >= 1 ? quote.version : 1;
  const inspected = inspectQuoteLines(lines);
  const changed =
    JSON.stringify(inspected.lines) !== JSON.stringify(quote.lines ?? []) ||
    inspected.totalPence !== (quote.totalPence ?? null);
  return frozenClone({
    ...quote,
    version: changed ? currentVersion + 1 : currentVersion,
    status: QuoteStatus.PENDING_REVIEW,
    lines: inspected.lines,
    isPriceComplete: inspected.isPriceComplete,
    totalPence: inspected.totalPence,
    priceIssues: inspected.issues,
  });
}

/**
 * Issues blocking approval, recomputed from the lines (a stale stored
 * total/status is never trusted). Empty array = approvable.
 */
const APPROVABLE_STATUSES = new Set([
  QuoteStatus.PENDING_REVIEW,
  QuoteStatus.CHANGE_REQUESTED,
]);

export function approvalIssues(quote) {
  const issues = [...inspectQuoteLines(quote?.lines ?? []).issues];
  if (!APPROVABLE_STATUSES.has(quote?.status)) {
    issues.push({
      code: 'INVALID_STATUS',
      lineIndex: null,
      message:
        `This quote is "${String(quote?.status ?? 'unknown')}", which cannot be approved. ` +
        'Only a Pending Review or Change Requested quote can be approved; ' +
        'a final quote needs a new quote instead.',
    });
  }
  return frozenClone(issues);
}

export function assertQuoteApprovable(quote) {
  const issues = approvalIssues(quote);
  if (issues.length > 0) {
    throw new QuoteApprovalBlockedError(issues);
  }
  return true;
}

/**
 * Approve a quote (tradesperson review step). Blocked — with actionable
 * issues — while the price is incomplete. Returns a new quote object;
 * the input is not mutated. Approval here is not a customer send.
 */
export function approveQuote(quote) {
  assertQuoteApprovable(quote);
  const inspected = inspectQuoteLines(quote.lines);
  return frozenClone({
    ...quote,
    status: QuoteStatus.APPROVED,
    lines: inspected.lines,
    isPriceComplete: true,
    totalPence: inspected.totalPence,
    priceIssues: [],
  });
}

/**
 * Auto-confirm gates. ALL must pass; anything missing or false fails
 * closed. Gates are supplied by the caller from live checks (service
 * area, schedule, capacity) — this module decides, it does not fetch.
 *
 *   gates = {
 *     autoConfirmEnabled,     // tradesperson opted in
 *     withinServiceArea,      // job inside their service area
 *     scheduleAvailable,      // a slot is actually available
 *     capacityAvailable,      // capacity for that slot/day
 *     customerContactPresent, // we can actually reach the customer
 *   }
 *
 * Plus intrinsic quote gates: price complete, and EVERY line a fixed
 * rate-card line (variable, manual or blank lines can never auto-confirm).
 */
const EXTERNAL_GATES = [
  ['autoConfirmEnabled', 'Auto-confirm is not switched on for this tradesperson.'],
  ['withinServiceArea', 'The job is outside the service area.'],
  ['scheduleAvailable', 'No schedule slot is available for this job.'],
  ['capacityAvailable', 'There is no capacity left for this slot.'],
  ['customerContactPresent', 'No customer contact details to send the confirmation to.'],
];

export function evaluateAutoConfirm(quote, gates = {}) {
  const reasons = [];
  const inspected = inspectQuoteLines(quote?.lines ?? []);

  if (quote?.status !== QuoteStatus.PENDING_REVIEW) {
    reasons.push(
      `This quote is "${String(quote?.status ?? 'unknown')}"; ` +
        'only a Pending Review quote can auto-confirm. ' +
        'A final or already-decided quote is never changed by auto-confirm.',
    );
  }

  if (!inspected.isPriceComplete) {
    reasons.push(
      'The price is incomplete: ' +
        inspected.issues.map((issue) => issue.message).join(' '),
    );
  }

  inspected.lines.forEach((line, index) => {
    if (line.rateType !== 'fixed' || line.source !== 'rate-card' || !line.rateCardId) {
      reasons.push(
        `${lineLabel(line, index)}: only fixed rate-card lines can auto-confirm; ` +
          'variable or manually priced lines need a human review.',
      );
    }
  });

  for (const [gate, message] of EXTERNAL_GATES) {
    if (gates[gate] !== true) {
      reasons.push(message);
    }
  }

  return { eligible: reasons.length === 0, reasons };
}

/**
 * Auto-confirm only when every gate passes. Otherwise the quote stays
 * exactly where a human can review it: Pending Review, with the reasons.
 */
export function autoConfirmQuote(quote, gates = {}) {
  const { eligible, reasons } = evaluateAutoConfirm(quote, gates);
  if (!eligible) {
    // Fail closed WITHOUT demoting/resurrecting: a Pending Review quote
    // stays Pending Review, and any other status is left exactly as it was.
    return {
      quote: frozenClone({ ...quote }),
      autoConfirmed: false,
      reasons,
    };
  }
  const inspected = inspectQuoteLines(quote.lines);
  return {
    quote: frozenClone({
      ...quote,
      status: QuoteStatus.AUTO_CONFIRMED,
      lines: inspected.lines,
      isPriceComplete: true,
      totalPence: inspected.totalPence,
      priceIssues: [],
    }),
    autoConfirmed: true,
    reasons: [],
  };
}
