import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QuoteStatus,
  createQuote,
  inspectQuoteLines,
  approveQuote,
  approvalIssues,
  evaluateAutoConfirm,
  autoConfirmQuote,
  QuoteApprovalBlockedError,
} from '../src/quote.js';

const pricedLines = [
  { description: 'Call-out', ratePence: 6000 },
  { description: 'Labour', quantity: 2, ratePence: 4500 },
];

test('new quote defaults to Pending Review, never Sent', () => {
  const quote = createQuote({ id: 'q1', lines: pricedLines, status: 'Sent' });
  assert.equal(quote.status, QuoteStatus.PENDING_REVIEW);
  assert.equal(quote.status, 'Pending Review');
  assert.equal(quote.isPriceComplete, true);
  assert.equal(quote.totalPence, 15000);
});

test('caller-supplied total is never trusted; total is recomputed', () => {
  const quote = createQuote({ id: 'q1', lines: pricedLines, totalPence: 1 });
  assert.equal(quote.totalPence, 15000);
});

test('blank rate = no price (not £0, no partial total)', () => {
  for (const blank of [null, undefined, '']) {
    const quote = createQuote({
      id: 'q1',
      lines: [...pricedLines, { description: 'Materials', ratePence: blank }],
    });
    assert.equal(quote.isPriceComplete, false);
    assert.equal(quote.totalPence, null);
    assert.equal(quote.lines[2].ratePence, null);
    assert.equal(quote.lines[2].lineTotalPence, null);
    assert.ok(quote.priceIssues.some((i) => i.code === 'BLANK_RATE'));
  }
});

test('explicit £0 rate is a real entered price', () => {
  const quote = createQuote({
    id: 'q1',
    lines: [{ description: 'Free check', ratePence: 0 }],
  });
  assert.equal(quote.isPriceComplete, true);
  assert.equal(quote.totalPence, 0);
});

test('variable price is never invented from estimates or ranges', () => {
  const quote = createQuote({
    id: 'q1',
    lines: [
      {
        description: 'Materials (depends)',
        rateType: 'variable',
        estimatePence: 20000,
        estimateRangePence: [10000, 30000],
      },
    ],
  });
  assert.equal(quote.isPriceComplete, false);
  assert.equal(quote.totalPence, null);
  const issue = quote.priceIssues.find((i) => i.code === 'VARIABLE_PRICE_NOT_ENTERED');
  assert.ok(issue);
  assert.match(issue.message, /will not invent/);
});

test('variable line with an explicitly entered rate is priced', () => {
  const quote = createQuote({
    id: 'q1',
    lines: [{ description: 'Materials', rateType: 'variable', ratePence: 12345 }],
  });
  assert.equal(quote.isPriceComplete, true);
  assert.equal(quote.totalPence, 12345);
});

test('incomplete price blocks approval with actionable issues', () => {
  const quote = createQuote({
    id: 'q1',
    lines: [
      { description: 'Call-out', ratePence: 6000 },
      { description: 'Materials', ratePence: null },
    ],
  });
  assert.throws(
    () => approveQuote(quote),
    (err) => {
      assert.ok(err instanceof QuoteApprovalBlockedError);
      assert.equal(err.code, 'QUOTE_APPROVAL_BLOCKED');
      assert.equal(err.issues.length, 1);
      assert.equal(err.issues[0].lineIndex, 1);
      assert.match(err.issues[0].message, /Line 2 "Materials"/);
      assert.match(err.issues[0].message, /Enter a rate/);
      return true;
    },
  );
  // Still Pending Review: a blocked approval changes nothing.
  assert.equal(quote.status, 'Pending Review');
});

test('approval issues are recomputed, ignoring stale stored state', () => {
  const stale = {
    id: 'q1',
    status: 'Pending Review',
    isPriceComplete: true,
    totalPence: 999,
    lines: [{ description: 'Materials', ratePence: null }],
  };
  assert.equal(approvalIssues(stale).length, 1);
  assert.throws(() => approveQuote(stale), QuoteApprovalBlockedError);
});

test('empty quote and bad quantity/rate block approval actionably', () => {
  assert.ok(approvalIssues(createQuote({ id: 'q1', lines: [] })).some((i) => i.code === 'NO_LINES'));
  const bad = inspectQuoteLines([
    { description: 'Labour', quantity: 0, ratePence: 4500 },
    { description: 'Parts', ratePence: -5 },
    { description: 'Parts 2', ratePence: 10.5 },
  ]);
  assert.equal(bad.isPriceComplete, false);
  assert.equal(bad.totalPence, null);
  assert.deepEqual(
    bad.issues.map((i) => i.code),
    ['INVALID_QUANTITY', 'INVALID_RATE', 'INVALID_RATE'],
  );
});

test('complete quote approves without mutating the original', () => {
  const quote = createQuote({ id: 'q1', lines: pricedLines });
  const approved = approveQuote(quote);
  assert.equal(approved.status, QuoteStatus.APPROVED);
  assert.equal(approved.totalPence, 15000);
  assert.equal(quote.status, 'Pending Review');
});

// --- Auto-confirm: fixed rate-card only, all gates ---

const rateCardLines = [
  { description: 'Boiler service', ratePence: 9000, rateType: 'fixed', source: 'rate-card', rateCardId: 'rc-boiler-service' },
  { description: 'Call-out', ratePence: 6000, rateType: 'fixed', source: 'rate-card', rateCardId: 'rc-callout' },
];
const allGates = {
  autoConfirmEnabled: true,
  withinServiceArea: true,
  scheduleAvailable: true,
  capacityAvailable: true,
  customerContactPresent: true,
};

test('auto-confirm succeeds only when every gate passes', () => {
  const quote = createQuote({ id: 'q1', lines: rateCardLines });
  const { quote: confirmed, autoConfirmed, reasons } = autoConfirmQuote(quote, allGates);
  assert.equal(autoConfirmed, true);
  assert.deepEqual(reasons, []);
  assert.equal(confirmed.status, QuoteStatus.AUTO_CONFIRMED);
  assert.equal(confirmed.totalPence, 15000);
});

test('each missing/false gate fails closed to Pending Review', () => {
  const quote = createQuote({ id: 'q1', lines: rateCardLines });
  for (const gate of Object.keys(allGates)) {
    for (const gates of [{ ...allGates, [gate]: false }, { ...allGates, [gate]: undefined }]) {
      const { quote: result, autoConfirmed, reasons } = autoConfirmQuote(quote, gates);
      assert.equal(autoConfirmed, false, gate);
      assert.equal(result.status, 'Pending Review', gate);
      assert.ok(reasons.length >= 1, gate);
    }
  }
  // No gates object at all: fails closed.
  assert.equal(autoConfirmQuote(quote).autoConfirmed, false);
  assert.equal(evaluateAutoConfirm(quote, {}).eligible, false);
});

test('variable, manual or unidentified lines can never auto-confirm', () => {
  const variants = [
    [{ description: 'Materials', rateType: 'variable', ratePence: 5000, source: 'rate-card', rateCardId: 'rc-x' }],
    [{ description: 'Labour', ratePence: 5000, source: 'manual' }],
    [{ description: 'Labour', ratePence: 5000, source: 'rate-card' }], // no rateCardId
    [...rateCardLines, { description: 'Extra', ratePence: 100, source: 'manual' }],
  ];
  for (const lines of variants) {
    const quote = createQuote({ id: 'q1', lines });
    const { autoConfirmed, reasons } = autoConfirmQuote(quote, allGates);
    assert.equal(autoConfirmed, false);
    assert.ok(reasons.some((r) => /only fixed rate-card lines/.test(r)));
  }
});

test('incomplete price can never auto-confirm, even with all gates', () => {
  const quote = createQuote({
    id: 'q1',
    lines: [{ description: 'Boiler service', ratePence: null, source: 'rate-card', rateCardId: 'rc-1' }],
  });
  const { quote: result, autoConfirmed, reasons } = autoConfirmQuote(quote, allGates);
  assert.equal(autoConfirmed, false);
  assert.equal(result.status, 'Pending Review');
  assert.ok(reasons.some((r) => /price is incomplete/.test(r)));
});
