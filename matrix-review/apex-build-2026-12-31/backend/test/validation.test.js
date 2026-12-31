import assert from 'node:assert/strict';
import test from 'node:test';

import { validateRouteRequest, validateWaypoint } from '../src/routing/validation.js';

const NOW = new Date('2026-12-31T12:00:00.000Z');
const now = () => NOW;

test('accepts and normalises an address string', () => {
  assert.deepEqual(validateWaypoint('  10  Downing   Street, London '), {
    type: 'address',
    address: '10 Downing Street, London',
  });
});

test('accepts coordinates in both naming styles', () => {
  assert.deepEqual(validateWaypoint({ lat: 51.5, lng: -0.12 }), {
    type: 'coordinates',
    lat: 51.5,
    lng: -0.12,
  });
  assert.deepEqual(validateWaypoint({ latitude: 51.5, longitude: -0.12 }), {
    type: 'coordinates',
    lat: 51.5,
    lng: -0.12,
  });
});

test('accepts a place ID', () => {
  assert.deepEqual(validateWaypoint({ placeId: ' ChIJ123 ' }), {
    type: 'place_id',
    placeId: 'ChIJ123',
  });
});

test('rejects empty, missing, and non-object waypoints as INVALID_ADDRESS', () => {
  for (const bad of ['', '  ', 'ab', null, undefined, 42, [], {}]) {
    assert.throws(() => validateWaypoint(bad), (e) => e.code === 'INVALID_ADDRESS');
  }
});

test('rejects out-of-range and non-finite coordinates', () => {
  for (const bad of [
    { lat: 91, lng: 0 },
    { lat: 0, lng: -181 },
    { lat: Number.NaN, lng: 0 },
    { lat: 51.5 },
    { lat: '51.5', lng: -0.12 },
  ]) {
    assert.throws(() => validateWaypoint(bad), (e) => e.code === 'INVALID_ADDRESS');
  }
});

test('rejects ambiguous waypoints', () => {
  assert.throws(
    () => validateWaypoint({ address: '10 Downing Street', lat: 51.5, lng: -0.12 }),
    (e) => e.code === 'INVALID_ADDRESS',
  );
});

test('rejects control characters in an address', () => {
  assert.throws(
    () => validateWaypoint('10 Downing Street\nInjected: header'),
    (e) => e.code === 'INVALID_ADDRESS',
  );
});

test('route request defaults departure to now and rejects same origin/destination', () => {
  const req = validateRouteRequest(
    { origin: 'Leeds Station', destination: 'York Station' },
    { now },
  );
  assert.equal(req.departureTime.toISOString(), NOW.toISOString());

  assert.throws(
    () =>
      validateRouteRequest(
        { origin: 'Leeds Station', destination: 'leeds station' },
        { now },
      ),
    (e) => e.code === 'INVALID_REQUEST',
  );
});

test('route request rejects a past or invalid departure time', () => {
  assert.throws(
    () =>
      validateRouteRequest(
        {
          origin: 'Leeds Station',
          destination: 'York Station',
          departureTime: '2026-12-31T11:00:00.000Z',
        },
        { now },
      ),
    (e) => e.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () =>
      validateRouteRequest(
        { origin: 'Leeds Station', destination: 'York Station', departureTime: 'not-a-date' },
        { now },
      ),
    (e) => e.code === 'INVALID_REQUEST',
  );
});
