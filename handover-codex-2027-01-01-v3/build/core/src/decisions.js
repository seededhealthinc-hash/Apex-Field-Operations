/**
 * Customer decision idempotency: approve / change / reject.
 *
 * Guarantees:
 *  - Replaying the same decisionId never re-applies and never sends a
 *    second customer message.
 *  - Repeating the same outcome under a NEW decisionId (double-tap,
 *    retry with a fresh key) also never sends a second customer message.
 *  - Approve/reject are terminal: a conflicting later decision is
 *    blocked with a reason and sends nothing.
 *  - "Change requested" is not terminal: after a revision the customer
 *    can still approve or reject.
 *  - Approval requires the exact reviewedVersion from the visible
 *    review on EVERY approve (round 3): omitted, missing, wrong-type
 *    or stale versions block, stay Pending Review and send nothing.
 *    A server-recorded review never substitutes for the carried
 *    version, so another tab refreshing the review cannot authorise
 *    an older view. Exact idempotent replay still reconciles first.
 *  - Only an applied Approve produces a customer send (APEX-016,
 *    Matrix PR3): change and reject apply, record history and consume
 *    their decisionId, but emit no customer-send effect and add nothing
 *    to customerSends — on the first application and on any replay.
 *  - A supplied quote must be THIS quote (quote.id === state.quoteId);
 *    approving with a different quote's price check is blocked (D1).
 *  - Approving an incompletely priced quote is blocked (see quote.js),
 *    sends nothing, and does NOT consume the decisionId, so the same
 *    decision can be retried once the price is fixed.
 *  - The decision state's own status is validated (Matrix R1): only
 *    Pending Review / Change Requested may transition. Auto-confirmed,
 *    Sent, lowercase or unknown statuses block with no send and no
 *    decisionId consumption, and a malformed state (missing
 *    processedDecisionIds/customerSends/history, bad quoteId) returns a
 *    blocked result instead of throwing a raw TypeError.
 *
 * This module is pure: it returns `effects` describing the customer send
 * to perform. It performs no I/O itself, so "no duplicate send" is
 * testable as "no duplicate effect".
 */

import { approvalIssues, QuoteStatus } from './quote.js';
import { frozenClone } from './deep-freeze.js';

export const DecisionType = Object.freeze({
  APPROVE: 'approve',
  CHANGE: 'change',
  REJECT: 'reject',
});

const STATUS_FOR_DECISION = Object.freeze({
  approve: QuoteStatus.APPROVED,
  change: QuoteStatus.CHANGE_REQUESTED,
  reject: QuoteStatus.REJECTED,
});

const TERMINAL_STATUSES = new Set([QuoteStatus.APPROVED, QuoteStatus.REJECTED]);

// R1: the only statuses a customer decision may transition FROM.
// Auto-confirmed is a decided booking, not an invitation to approve /
// change / reject it again; Sent and any unknown/lowercase status fail
// closed the same way.
const TRANSITIONABLE_STATUSES = new Set([
  QuoteStatus.PENDING_REVIEW,
  QuoteStatus.CHANGE_REQUESTED,
]);

/**
 * Shape-check a caller-held decision state before trusting any of it.
 * Returns a list of issues (empty when well-formed). Status *value* is
 * checked separately in applyDecision so terminal/duplicate handling for
 * Approved/Rejected keeps its existing behaviour.
 */
function decisionStateIssues(state) {
  const issues = [];
  const issue = (message) =>
    issues.push({ code: 'INVALID_DECISION_STATE', lineIndex: null, message });
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    issue('Decision state is missing or malformed; reload it from the server. Nothing was sent.');
    return issues;
  }
  if (typeof state.quoteId !== 'string' || state.quoteId.length === 0) {
    issue('Decision state has no valid quoteId; reload it from the server. Nothing was sent.');
  }
  if (
    !Array.isArray(state.processedDecisionIds) ||
    state.processedDecisionIds.some((id) => typeof id !== 'string')
  ) {
    issue(
      'Decision state processedDecisionIds is missing or malformed, so ' +
        'duplicate sends cannot be ruled out. Nothing was sent.',
    );
  }
  if (!Array.isArray(state.customerSends)) {
    issue('Decision state customerSends is missing or malformed. Nothing was sent.');
  }
  if (!Array.isArray(state.history)) {
    issue('Decision state history is missing or malformed. Nothing was sent.');
  }
  return issues;
}

export function createDecisionState({ quoteId, reviewedQuoteVersion = null } = {}) {
  if (!quoteId || typeof quoteId !== 'string') {
    throw new TypeError('createDecisionState requires a string quoteId.');
  }
  if (
    reviewedQuoteVersion !== null &&
    (!Number.isSafeInteger(reviewedQuoteVersion) || reviewedQuoteVersion < 1)
  ) {
    throw new TypeError('reviewedQuoteVersion must be a positive integer or null.');
  }
  return frozenClone({
    quoteId,
    status: QuoteStatus.PENDING_REVIEW,
    // APEX-016 round 2: the quote version the reviewer last saw. An
    // approval is bound to it; a revision that bumps quote.version
    // makes this stale until a fresh review records the new version.
    reviewedQuoteVersion,
    processedDecisionIds: [],
    customerSends: [],
    history: [],
  });
}

/** Record a fresh review of the current quote version (pure). */
export function recordQuoteReview(state, quoteVersion) {
  const stateIssues = decisionStateIssues(state);
  if (stateIssues.length > 0) {
    throw new TypeError(stateIssues.map((issue) => issue.message).join(' '));
  }
  if (!Number.isSafeInteger(quoteVersion) || quoteVersion < 1) {
    throw new TypeError('recordQuoteReview requires a positive integer quoteVersion.');
  }
  return frozenClone({ ...state, reviewedQuoteVersion: quoteVersion });
}

function result(state, fields) {
  return {
    state,
    applied: false,
    duplicate: false,
    blocked: false,
    effects: [],
    issues: [],
    code: null,
    reason: null,
    ...fields,
  };
}

/**
 * Apply one customer decision.
 *
 * decision = {
 *   decisionId: string,               // idempotency key, required
 *   type: 'approve' | 'change' | 'reject',
 *   quote?: object,                   // required to approve (price check)
 *   note?: string,                    // what to change (for 'change')
 *   at?: string,                      // caller-supplied timestamp
 * }
 *
 * Returns { state, applied, duplicate, blocked, effects, issues, reason }.
 * The input state is never mutated.
 */
export function applyDecision(state, decision = {}) {
  const {
    decisionId,
    type,
    quote = null,
    note = null,
    at = null,
    reviewedVersion = undefined,
  } = decision !== null && typeof decision === 'object' ? decision : {};
  // Round 3: only the canonical reviewedVersion carried from the
  // visible review counts. Aliases/recorded reviews do not substitute.
  const carriedReviewedVersion = reviewedVersion;

  if (!decisionId || typeof decisionId !== 'string') {
    return result(state, {
      blocked: true,
      reason: 'A decisionId (idempotency key) is required; without one a repeat could send twice.',
    });
  }
  if (!Object.values(DecisionType).includes(type)) {
    return result(state, {
      blocked: true,
      reason: `Unknown decision type "${String(type)}"; expected approve, change or reject.`,
    });
  }

  // R1: never trust a malformed state enough to read processedDecisionIds
  // off it (that used to throw a raw TypeError). Blocked, no send, and the
  // decisionId is not consumed.
  const stateIssues = decisionStateIssues(state);
  if (stateIssues.length > 0) {
    return result(state, {
      blocked: true,
      code: 'INVALID_DECISION_STATE',
      issues: frozenClone(stateIssues),
      reason: stateIssues.map((issue) => issue.message).join(' '),
    });
  }

  // Exact replay: same key, whatever it did before, does nothing again.
  if (state.processedDecisionIds.includes(decisionId)) {
    return result(state, {
      duplicate: true,
      reason: `Decision ${decisionId} was already processed; no duplicate customer send.`,
    });
  }

  const targetStatus = STATUS_FOR_DECISION[type];

  // Same outcome again under a fresh key (double-tap / client retry):
  // still no second customer send.
  if (state.status === targetStatus) {
    return result(state, {
      duplicate: true,
      reason: `Quote is already "${targetStatus}"; no duplicate customer send.`,
    });
  }

  // Terminal states reject conflicting decisions.
  if (TERMINAL_STATUSES.has(state.status)) {
    return result(state, {
      blocked: true,
      reason:
        `Quote is already "${state.status}", which is final. ` +
        `A "${type}" decision cannot override it; start a new quote instead.`,
    });
  }

  // R1: only Pending Review / Change Requested may transition. An
  // Auto-confirmed quote is already booked — a customer decision must not
  // approve it again (second send), change it, or reject it. Sent,
  // lowercase and unknown statuses fail closed identically: blocked, no
  // send, decisionId not consumed.
  if (!TRANSITIONABLE_STATUSES.has(state.status)) {
    const message =
      `Quote status "${String(state.status)}" cannot accept a "${type}" ` +
      'decision; only Pending Review or Change Requested can. ' +
      'Nothing was sent.';
    return result(state, {
      blocked: true,
      code: 'INVALID_STATUS',
      issues: frozenClone([
        { code: 'INVALID_STATUS', lineIndex: null, message },
      ]),
      reason: message,
    });
  }

  // D1: a supplied quote must be this decision state's quote. Without
  // this, a complete quote B could approve/send for incomplete quote A.
  // Blocked attempts send nothing and do not consume the decisionId.
  if (quote !== null && quote !== undefined && quote.id !== state.quoteId) {
    return result(state, {
      blocked: true,
      issues: frozenClone([
        {
          code: 'QUOTE_ID_MISMATCH',
          lineIndex: null,
          message:
            `This decision is for quote "${state.quoteId}" but the supplied ` +
            `quote is "${String(quote.id ?? 'unknown')}". ` +
            'Supply the matching quote; nothing was sent.',
        },
      ]),
      reason:
        `Quote id mismatch: decision is for "${state.quoteId}", ` +
        `supplied quote is "${String(quote.id ?? 'unknown')}". Nothing was sent.`,
    });
  }

  // Approval needs a complete price. Blocked attempts send nothing and
  // do not consume the decisionId, so the retry after fixing the price
  // (even with the same key) still works.
  if (type === DecisionType.APPROVE) {
    if (!quote) {
      return result(state, {
        blocked: true,
        reason: 'Approving needs the quote so its price can be checked first.',
      });
    }
    // APEX-016 round 3: approval binds to the exact version in the
    // visible review, carried on this request. Omitted/missing,
    // wrong-type, non-integer or stale versions are all blocked:
    // stays Pending Review, no customer send, decisionId not consumed,
    // so a deliberate fresh review can approve (even reusing this
    // key). The recorded review in state is deliberately NOT consulted
    // here — another session/tab refreshing it must not authorise an
    // older view that omitted or carries an old version.
    const currentVersion =
      Number.isSafeInteger(quote.version) && quote.version >= 1 ? quote.version : null;
    if (
      currentVersion === null ||
      !Number.isSafeInteger(carriedReviewedVersion) ||
      carriedReviewedVersion < 1 ||
      carriedReviewedVersion !== currentVersion
    ) {
      const message =
        currentVersion === null
          ? 'This quote has no valid version to review. Reload the current quote and approve that version; nothing was sent.'
          : carriedReviewedVersion === undefined || carriedReviewedVersion === null
            ? `Approval needs the exact reviewed version from the quote you are looking at (current version ${currentVersion}). Review the current quote and approve that version; nothing was sent.`
            : `This quote changed after it was reviewed, or the reviewed version was not valid (reviewed version ${String(carriedReviewedVersion)}, current version ${currentVersion}). Review the current quote and approve that version; nothing was sent.`;
      return result(state, {
        blocked: true,
        code: 'STALE_QUOTE_VERSION',
        issues: frozenClone([
          { code: 'STALE_QUOTE_VERSION', lineIndex: null, message },
        ]),
        reason: message,
      });
    }
    const issues = approvalIssues(quote);
    if (issues.length > 0) {
      return result(state, {
        blocked: true,
        issues,
        reason:
          'Quote cannot be approved yet: ' +
          issues.map((issue) => issue.message).join(' '),
      });
    }
  }

  if (type === DecisionType.CHANGE && (!note || !String(note).trim())) {
    return result(state, {
      blocked: true,
      reason: 'A change request needs a note saying what to change.',
    });
  }

  // APEX-016 / Matrix PR3: only Approve messages the customer. A change
  // request or a rejection is recorded for the tradesperson and sends
  // the customer nothing — no effect, no customerSends entry — so a
  // replay of either can never produce a send either.
  const send =
    type === DecisionType.APPROVE
      ? frozenClone({
          type: 'customer-send',
          template: 'quote-approved',
          quoteId: state.quoteId,
          quoteVersion:
            quote && Number.isSafeInteger(quote.version) ? quote.version : null,
          decisionId,
          at,
        })
      : null;

  const nextState = frozenClone({
    ...state,
    status: targetStatus,
    processedDecisionIds: [...state.processedDecisionIds, decisionId],
    customerSends: send ? [...state.customerSends, send] : [...state.customerSends],
    history: [
      ...state.history,
      frozenClone({
        decisionId,
        type,
        fromStatus: state.status,
        toStatus: targetStatus,
        note: type === DecisionType.CHANGE ? String(note).trim() : note,
        quoteVersion:
          quote && Number.isSafeInteger(quote.version) ? quote.version : null,
        at,
      }),
    ],
  });

  return result(nextState, { applied: true, effects: send ? [send] : [] });
}
