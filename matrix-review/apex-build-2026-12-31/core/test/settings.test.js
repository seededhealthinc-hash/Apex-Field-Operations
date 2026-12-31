import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateSettings,
  assertValidSettings,
  SettingsValidationError,
} from '../src/settings.js';

const validSettings = {
  serviceArea: { outwardPostcodes: ['sw6', 'SW11', 'SW6'] },
  schedule: { workingDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], startTime: '08:00', endTime: '17:30' },
  capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
};

test('valid settings pass and are normalised', () => {
  const { valid, errors, value } = validateSettings(validSettings);
  assert.equal(valid, true);
  assert.deepEqual(errors, []);
  assert.deepEqual(value.serviceArea.outwardPostcodes, ['SW6', 'SW11']); // upper + deduped
  assert.deepEqual(value.schedule.workingDays, [1, 2, 3, 4, 5]);
  assert.equal(value.schedule.slotDurationMinutes, 60);
  assert.equal(value.schedule.bufferMinutes, 0);
  assert.equal(value.capacity.maxConcurrentJobs, 2); // defaults to operatives
  assert.equal(value.autoConfirmEnabled, false); // opt-in only
});

test('centre postcode + radius is a valid service area', () => {
  const { valid, value } = validateSettings({
    ...validSettings,
    serviceArea: { centrePostcode: 'sw6 1aa', radiusMiles: 5 },
  });
  assert.equal(valid, true);
  assert.equal(value.serviceArea.centrePostcode, 'SW6 1AA');
  assert.equal(value.serviceArea.radiusMiles, 5);
});

test('missing service area is an actionable error', () => {
  for (const serviceArea of [undefined, {}, { outwardPostcodes: [] }]) {
    const { valid, errors, value } = validateSettings({ ...validSettings, serviceArea });
    assert.equal(valid, false);
    assert.equal(value, null);
    assert.ok(errors.some((e) => e.code === 'SERVICE_AREA_MISSING'));
  }
});

test('bad outward postcodes, centre/radius mismatch and bad radius fail', () => {
  const cases = [
    [{ outwardPostcodes: ['SW6 1AA'] }, 'OUTWARD_POSTCODE_INVALID'],
    [{ outwardPostcodes: ['not-a-postcode'] }, 'OUTWARD_POSTCODE_INVALID'],
    [{ centrePostcode: 'SW6 1AA' }, 'CENTRE_AND_RADIUS_TOGETHER'],
    [{ radiusMiles: 5 }, 'CENTRE_AND_RADIUS_TOGETHER'],
    [{ centrePostcode: 'SW6', radiusMiles: 5 }, 'CENTRE_POSTCODE_INVALID'],
    [{ centrePostcode: 'SW6 1AA', radiusMiles: 0 }, 'RADIUS_INVALID'],
    [{ centrePostcode: 'SW6 1AA', radiusMiles: 101 }, 'RADIUS_INVALID'],
  ];
  for (const [serviceArea, code] of cases) {
    const { valid, errors } = validateSettings({ ...validSettings, serviceArea });
    assert.equal(valid, false, code);
    assert.ok(errors.some((e) => e.code === code), code);
  }
});

test('schedule: days, times, slot and buffer are validated', () => {
  const cases = [
    [{ workingDays: [] }, 'WORKING_DAYS_MISSING'],
    [{ workingDays: [0] }, 'WORKING_DAY_INVALID'],
    [{ workingDays: ['Funday'] }, 'WORKING_DAY_INVALID'],
    [{ startTime: '8am' }, 'START_TIME_INVALID'],
    [{ endTime: '25:00' }, 'END_TIME_INVALID'],
    [{ startTime: '17:00', endTime: '09:00' }, 'END_NOT_AFTER_START'],
    [{ startTime: '09:00', endTime: '09:00' }, 'END_NOT_AFTER_START'],
    [{ slotDurationMinutes: 10 }, 'SLOT_DURATION_INVALID'],
    [{ slotDurationMinutes: 481 }, 'SLOT_DURATION_INVALID'],
    [{ startTime: '09:00', endTime: '10:00', slotDurationMinutes: 120 }, 'SLOT_LONGER_THAN_DAY'],
    [{ bufferMinutes: -1 }, 'BUFFER_INVALID'],
  ];
  for (const [patch, code] of cases) {
    const { valid, errors } = validateSettings({
      ...validSettings,
      schedule: { ...validSettings.schedule, ...patch },
    });
    assert.equal(valid, false, code);
    assert.ok(errors.some((e) => e.code === code), code);
  }
});

test('numeric and named working days mix, dedupe and sort', () => {
  const { valid, value } = validateSettings({
    ...validSettings,
    schedule: { ...validSettings.schedule, workingDays: [5, 'Mon', 1, 'sat'] },
  });
  assert.equal(valid, true);
  assert.deepEqual(value.schedule.workingDays, [1, 5, 6]);
});

test('capacity: jobs/day, 1-5 operatives, concurrency cap', () => {
  const cases = [
    [{ maxJobsPerDay: 0 }, 'MAX_JOBS_PER_DAY_INVALID'],
    [{ maxJobsPerDay: 2.5 }, 'MAX_JOBS_PER_DAY_INVALID'],
    [{ maxOperatives: 0 }, 'MAX_OPERATIVES_INVALID'],
    [{ maxOperatives: 6 }, 'MAX_OPERATIVES_INVALID'],
    [{ maxConcurrentJobs: 0 }, 'MAX_CONCURRENT_INVALID'],
    [{ maxOperatives: 2, maxConcurrentJobs: 3 }, 'CONCURRENT_EXCEEDS_OPERATIVES'],
  ];
  for (const [patch, code] of cases) {
    const { valid, errors } = validateSettings({
      ...validSettings,
      capacity: { ...validSettings.capacity, ...patch },
    });
    assert.equal(valid, false, code);
    assert.ok(errors.some((e) => e.code === code), code);
  }
  // Boundary values pass.
  assert.equal(
    validateSettings({ ...validSettings, capacity: { maxJobsPerDay: 1, maxOperatives: 1 } }).valid,
    true,
  );
  assert.equal(
    validateSettings({ ...validSettings, capacity: { maxJobsPerDay: 50, maxOperatives: 5 } }).valid,
    true,
  );
});

test('autoConfirmEnabled must be a boolean when present', () => {
  const bad = validateSettings({ ...validSettings, autoConfirmEnabled: 'yes' });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => e.code === 'AUTO_CONFIRM_NOT_BOOLEAN'));
  const good = validateSettings({ ...validSettings, autoConfirmEnabled: true });
  assert.equal(good.valid, true);
  assert.equal(good.value.autoConfirmEnabled, true);
});

test('all problems are reported at once, each with field and message', () => {
  const { valid, errors } = validateSettings({});
  assert.equal(valid, false);
  assert.ok(errors.length >= 5);
  for (const error of errors) {
    assert.ok(error.field && error.code && error.message);
  }
});

test('assertValidSettings returns normalised value or throws with errors', () => {
  assert.equal(assertValidSettings(validSettings).capacity.maxOperatives, 2);
  assert.throws(
    () => assertValidSettings({}),
    (err) => {
      assert.ok(err instanceof SettingsValidationError);
      assert.ok(err.errors.length >= 5);
      return true;
    },
  );
});
