/**
 * Tradesperson settings validation: service area, schedule, capacity.
 *
 * validateSettings(settings) -> { valid, errors, value }
 *   errors: [{ field, code, message }] — every problem, each actionable.
 *   value:  normalised settings when valid, otherwise null.
 *
 * Settings shape:
 *   {
 *     serviceArea: {
 *       outwardPostcodes?: string[],   // e.g. ['SW6', 'SW11']
 *       centrePostcode?: string,       // e.g. 'SW6 1AA' (with radiusMiles)
 *       radiusMiles?: number,
 *     },
 *     schedule: {
 *       workingDays: (1-7 | 'Mon'..'Sun')[],  // 1 = Monday
 *       startTime: 'HH:MM',
 *       endTime: 'HH:MM',
 *       slotDurationMinutes?: number,  // default 60
 *       bufferMinutes?: number,        // default 0
 *     },
 *     capacity: {
 *       maxJobsPerDay: number,
 *       maxOperatives: number,         // Apex serves 1-5 operatives
 *       maxConcurrentJobs?: number,    // default = maxOperatives
 *     },
 *     autoConfirmEnabled?: boolean,    // default false
 *   }
 */

const DAY_NAMES = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };
// UK outward code, e.g. M1, SW6, EH10, EC1A.
const OUTWARD_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/;
// Full UK postcode (permissive on the inward part's spacing).
const FULL_POSTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class SettingsValidationError extends Error {
  constructor(errors) {
    super('Settings are not valid: ' + errors.map((e) => e.message).join(' '));
    this.name = 'SettingsValidationError';
    this.code = 'SETTINGS_INVALID';
    this.errors = errors;
  }
}

function timeToMinutes(value) {
  const match = typeof value === 'string' ? TIME_RE.exec(value) : null;
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function validateServiceArea(serviceArea, errors) {
  const area = serviceArea ?? {};
  const rawOutward = area.outwardPostcodes;
  const hasOutward = Array.isArray(rawOutward) && rawOutward.length > 0;
  const hasCentre =
    typeof area.centrePostcode === 'string' && area.centrePostcode.trim() !== '';
  const hasRadius = area.radiusMiles !== undefined && area.radiusMiles !== null;

  if (!hasOutward && !hasCentre && !hasRadius) {
    errors.push({
      field: 'serviceArea',
      code: 'SERVICE_AREA_MISSING',
      message:
        'Set a service area: add outward postcodes (e.g. SW6) or a centre postcode with a radius in miles.',
    });
    return null;
  }

  let outwardPostcodes = [];
  if (rawOutward !== undefined) {
    if (!Array.isArray(rawOutward)) {
      errors.push({
        field: 'serviceArea.outwardPostcodes',
        code: 'OUTWARD_POSTCODES_NOT_ARRAY',
        message: 'Outward postcodes must be a list, e.g. ["SW6", "SW11"].',
      });
    } else {
      const seen = new Set();
      for (const entry of rawOutward) {
        const normalised =
          typeof entry === 'string' ? entry.replace(/\s+/g, '').toUpperCase() : '';
        if (!OUTWARD_RE.test(normalised)) {
          errors.push({
            field: 'serviceArea.outwardPostcodes',
            code: 'OUTWARD_POSTCODE_INVALID',
            message: `"${String(entry)}" is not an outward postcode. Use the first part only, e.g. SW6.`,
          });
        } else if (!seen.has(normalised)) {
          seen.add(normalised);
          outwardPostcodes.push(normalised);
        }
      }
    }
  }

  let centrePostcode = null;
  let radiusMiles = null;
  if (hasCentre !== hasRadius) {
    errors.push({
      field: 'serviceArea',
      code: 'CENTRE_AND_RADIUS_TOGETHER',
      message: 'A centre postcode and a radius in miles must be set together.',
    });
  }
  if (hasCentre) {
    const normalised = area.centrePostcode.trim().toUpperCase();
    if (!FULL_POSTCODE_RE.test(normalised)) {
      errors.push({
        field: 'serviceArea.centrePostcode',
        code: 'CENTRE_POSTCODE_INVALID',
        message: `"${area.centrePostcode}" is not a full UK postcode, e.g. SW6 1AA.`,
      });
    } else {
      centrePostcode = normalised;
    }
  }
  if (hasRadius) {
    if (
      typeof area.radiusMiles !== 'number' ||
      !Number.isFinite(area.radiusMiles) ||
      area.radiusMiles <= 0 ||
      area.radiusMiles > 100
    ) {
      errors.push({
        field: 'serviceArea.radiusMiles',
        code: 'RADIUS_INVALID',
        message: 'Radius must be more than 0 and at most 100 miles.',
      });
    } else {
      radiusMiles = area.radiusMiles;
    }
  }

  return { outwardPostcodes, centrePostcode, radiusMiles };
}

function validateSchedule(schedule, errors) {
  const sched = schedule ?? {};

  let workingDays = [];
  if (!Array.isArray(sched.workingDays) || sched.workingDays.length === 0) {
    errors.push({
      field: 'schedule.workingDays',
      code: 'WORKING_DAYS_MISSING',
      message: 'Pick at least one working day (1 = Monday to 7 = Sunday, or "Mon".."Sun").',
    });
  } else {
    const seen = new Set();
    for (const day of sched.workingDays) {
      let value = null;
      if (Number.isInteger(day) && day >= 1 && day <= 7) {
        value = day;
      } else if (typeof day === 'string' && DAY_NAMES[day.trim().toLowerCase().slice(0, 3)]) {
        value = DAY_NAMES[day.trim().toLowerCase().slice(0, 3)];
      }
      if (value === null) {
        errors.push({
          field: 'schedule.workingDays',
          code: 'WORKING_DAY_INVALID',
          message: `"${String(day)}" is not a working day. Use 1-7 (Monday-Sunday) or "Mon".."Sun".`,
        });
      } else if (!seen.has(value)) {
        seen.add(value);
        workingDays.push(value);
      }
    }
    workingDays.sort((a, b) => a - b);
  }

  const startMinutes = timeToMinutes(sched.startTime);
  const endMinutes = timeToMinutes(sched.endTime);
  if (startMinutes === null) {
    errors.push({
      field: 'schedule.startTime',
      code: 'START_TIME_INVALID',
      message: 'Start time must be 24-hour HH:MM, e.g. 08:00.',
    });
  }
  if (endMinutes === null) {
    errors.push({
      field: 'schedule.endTime',
      code: 'END_TIME_INVALID',
      message: 'End time must be 24-hour HH:MM, e.g. 17:30.',
    });
  }
  if (startMinutes !== null && endMinutes !== null && endMinutes <= startMinutes) {
    errors.push({
      field: 'schedule.endTime',
      code: 'END_NOT_AFTER_START',
      message: 'End time must be after start time on the same day.',
    });
  }

  const slotDurationMinutes =
    sched.slotDurationMinutes === undefined ? 60 : sched.slotDurationMinutes;
  if (
    !Number.isInteger(slotDurationMinutes) ||
    slotDurationMinutes < 15 ||
    slotDurationMinutes > 480
  ) {
    errors.push({
      field: 'schedule.slotDurationMinutes',
      code: 'SLOT_DURATION_INVALID',
      message: 'Slot duration must be a whole number of minutes between 15 and 480.',
    });
  } else if (
    startMinutes !== null &&
    endMinutes !== null &&
    endMinutes > startMinutes &&
    slotDurationMinutes > endMinutes - startMinutes
  ) {
    errors.push({
      field: 'schedule.slotDurationMinutes',
      code: 'SLOT_LONGER_THAN_DAY',
      message: 'Slot duration is longer than the working day, so no slot would ever fit.',
    });
  }

  const bufferMinutes = sched.bufferMinutes === undefined ? 0 : sched.bufferMinutes;
  if (!Number.isInteger(bufferMinutes) || bufferMinutes < 0 || bufferMinutes > 240) {
    errors.push({
      field: 'schedule.bufferMinutes',
      code: 'BUFFER_INVALID',
      message: 'Buffer between jobs must be a whole number of minutes between 0 and 240.',
    });
  }

  return {
    workingDays,
    startTime: sched.startTime ?? null,
    endTime: sched.endTime ?? null,
    slotDurationMinutes,
    bufferMinutes,
  };
}

function validateCapacity(capacity, errors) {
  const cap = capacity ?? {};

  const maxJobsPerDay = cap.maxJobsPerDay;
  if (!Number.isInteger(maxJobsPerDay) || maxJobsPerDay < 1 || maxJobsPerDay > 50) {
    errors.push({
      field: 'capacity.maxJobsPerDay',
      code: 'MAX_JOBS_PER_DAY_INVALID',
      message: 'Max jobs per day must be a whole number between 1 and 50.',
    });
  }

  const maxOperatives = cap.maxOperatives;
  if (!Number.isInteger(maxOperatives) || maxOperatives < 1 || maxOperatives > 5) {
    errors.push({
      field: 'capacity.maxOperatives',
      code: 'MAX_OPERATIVES_INVALID',
      message: 'Operatives must be a whole number between 1 and 5 — Apex is built for independents of 1 to 5 operatives.',
    });
  }

  const maxConcurrentJobs =
    cap.maxConcurrentJobs === undefined ? maxOperatives : cap.maxConcurrentJobs;
  if (!Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs < 1) {
    errors.push({
      field: 'capacity.maxConcurrentJobs',
      code: 'MAX_CONCURRENT_INVALID',
      message: 'Max concurrent jobs must be a whole number of at least 1.',
    });
  } else if (
    Number.isInteger(maxOperatives) &&
    maxOperatives >= 1 &&
    maxConcurrentJobs > maxOperatives
  ) {
    errors.push({
      field: 'capacity.maxConcurrentJobs',
      code: 'CONCURRENT_EXCEEDS_OPERATIVES',
      message: 'Max concurrent jobs cannot be more than the number of operatives.',
    });
  }

  return { maxJobsPerDay, maxOperatives, maxConcurrentJobs };
}

export function validateSettings(settings = {}) {
  const errors = [];
  const serviceArea = validateServiceArea(settings.serviceArea, errors);
  const schedule = validateSchedule(settings.schedule, errors);
  const capacity = validateCapacity(settings.capacity, errors);

  let autoConfirmEnabled = false;
  if (settings.autoConfirmEnabled !== undefined) {
    if (typeof settings.autoConfirmEnabled !== 'boolean') {
      errors.push({
        field: 'autoConfirmEnabled',
        code: 'AUTO_CONFIRM_NOT_BOOLEAN',
        message: 'Auto-confirm must be on (true) or off (false).',
      });
    } else {
      autoConfirmEnabled = settings.autoConfirmEnabled;
    }
  }

  const valid = errors.length === 0;
  return {
    valid,
    errors,
    value: valid
      ? Object.freeze({ serviceArea, schedule, capacity, autoConfirmEnabled })
      : null,
  };
}

/** Returns normalised settings or throws SettingsValidationError. */
export function assertValidSettings(settings) {
  const { valid, errors, value } = validateSettings(settings);
  if (!valid) {
    throw new SettingsValidationError(errors);
  }
  return value;
}
