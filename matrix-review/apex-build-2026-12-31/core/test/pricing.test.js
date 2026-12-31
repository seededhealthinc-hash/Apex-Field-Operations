import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  APEX_PRICING,
  formatGBP,
  assertPaymentRoute,
  assertApexDoesNotHoldCustomerMoney,
  PaymentRouteError,
} from '../src/pricing.js';

test('pricing constants: £495 setup + £79/month', () => {
  assert.equal(APEX_PRICING.setupGBP, 495);
  assert.equal(APEX_PRICING.setupPence, 49500);
  assert.equal(APEX_PRICING.monthlyGBP, 79);
  assert.equal(APEX_PRICING.monthlyPence, 7900);
  assert.equal(APEX_PRICING.currency, 'GBP');
  assert.equal(APEX_PRICING.freePlan, false);
});

test('pricing constants are frozen', () => {
  assert.throws(() => {
    APEX_PRICING.setupPence = 1;
  }, TypeError);
});

test('payment route is Levy & Loom only; Apex never holds customer money', () => {
  assert.equal(APEX_PRICING.paymentRoute, 'Levy & Loom');
  assert.equal(APEX_PRICING.apexHoldsCustomerMoney, false);
  assert.equal(assertPaymentRoute('Levy & Loom'), true);
  for (const route of ['Stripe', 'Apex', 'apex', '', null, undefined]) {
    assert.throws(() => assertPaymentRoute(route), PaymentRouteError);
  }
  assert.throws(() => assertApexDoesNotHoldCustomerMoney('Apex'), PaymentRouteError);
  assert.equal(assertApexDoesNotHoldCustomerMoney('Levy & Loom'), true);
});

test('formatGBP renders pence exactly', () => {
  assert.equal(formatGBP(49500), '£495.00');
  assert.equal(formatGBP(7900), '£79.00');
  assert.equal(formatGBP(0), '£0.00');
  assert.equal(formatGBP(123456), '£1234.56');
  assert.throws(() => formatGBP(10.5), TypeError);
});
