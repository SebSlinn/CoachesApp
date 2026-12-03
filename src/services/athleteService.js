// src/services/athleteService.js
// All athlete data operations: parse, build, save, load, export, import.
// Parse/build/export/import are pure — no React, no DOM. loadAthlete/
// saveAthlete are the one exception: they go through IAthleteRepository
// (see repositories/RepositoryFactory.js) instead of pages touching
// localStorage directly, which is what used to happen in AthleteSetup.jsx,
// Classifier.jsx and SetBuilder.jsx.
// Future: swap the repository's implementation for a remote one; these
// function signatures stay the same either way.

import {
  STALE_MONTHS, VALID_DISTS, STROKE_NAMES,
  parseDateToAge, splitTimeToken, parseTimeToSec, deriveAthleteType,
} from '../athlete/parse.js';
import { getAthleteRepository, getAthleteProfileRepository, getResultsRepository } from '../repositories/RepositoryFactory.js';
import { resolveMaxHr, isValidMaxHr } from '../athlete/maxHr.js';

// ─── Load / Save ──────────────────────────────────────────────────────────────

/**
 * Load the currently saved athlete, if any.
 * @returns {Promise<Object|null>}
 */
export async function loadAthlete() {
  return getAthleteRepository().get();
}

/**
 * Persist an athlete object built by buildAthleteObject().
 * @param {Object} pAthlete
 * @returns {Promise<void>}
 */
export async function saveAthlete(pAthlete) {
  return getAthleteRepository().save(pAthlete);
}

// ─── Per-athlete profile (DB) ─────────────────────────────────────────────────
// The coach's judgements about a specific athlete — type and PHV status — plus
// SE number and club, stored per athlete (athlete_profiles) so they survive
// reloads, other athletes being loaded, and other coaches/devices. The local
// slot above stays as the device's "active athlete" for Classifier/Set Builder.

export const ATHLETE_TYPES = ['sprint', 'allround', 'endurance'];
export const PHV_STATUSES  = ['pre', 'developing', 'post'];

/**
 * Load an athlete's saved profile. data is null when none has been saved yet.
 * @param {string} pAthleteId
 * @returns {Promise<{data: Object|null, error: Object|null}>}
 */
export async function loadAthleteProfile(pAthleteId) {
  if (!pAthleteId) return { data: null, error: null };
  return getAthleteProfileRepository().get(pAthleteId);
}

/**
 * Save (insert or update) an athlete's profile.
 * @param {string} pAthleteId
 * @param {{ athleteType, phvStatus, derivedProfile, seNumber, club }} pFields
 * @returns {Promise<{data: Object|null, error: Object|null}>}
 */
export async function saveAthleteProfile(pAthleteId, pFields) {
  if (!pAthleteId) return { data: null, error: { message: 'No athlete loaded — load an athlete to save their profile.' } };
  if (pFields.athleteType != null && !ATHLETE_TYPES.includes(pFields.athleteType))
    return { data: null, error: { message: 'Unknown athlete type: ' + pFields.athleteType } };
  if (pFields.phvStatus != null && !PHV_STATUSES.includes(pFields.phvStatus))
    return { data: null, error: { message: 'Unknown PHV status: ' + pFields.phvStatus } };
  const mProfile = {
    athleteType:    pFields.athleteType ?? null,
    phvStatus:      pFields.phvStatus ?? null,
    derivedProfile: pFields.derivedProfile ?? null,
    seNumber:       pFields.seNumber || null,
    club:           pFields.club || null,
  };
  // Usual pool only when the caller says so: '25SC' | '50LC' | '25Y', or null to clear.
  if ('usualPool' in pFields) {
    if (pFields.usualPool != null && !['25SC', '50LC', '25Y'].includes(pFields.usualPool))
      return { data: null, error: { message: 'Unknown pool: ' + pFields.usualPool } };
    mProfile.usualPool = pFields.usualPool || null;
  }
  // Max HR only when the caller says so ('maxHr' key present): null clears it.
  if ('maxHr' in pFields) {
    if (pFields.maxHr != null && !isValidMaxHr(pFields.maxHr))
      return { data: null, error: { message: 'Max HR must be a number of beats per minute between 120 and 240.' } };
    mProfile.maxHr       = pFields.maxHr == null ? null : Math.round(Number(pFields.maxHr));
    mProfile.maxHrSource = pFields.maxHr == null ? null : (pFields.maxHrSource === 'test' ? 'test' : 'typed');
    mProfile.maxHrOn     = pFields.maxHr == null ? null : (pFields.maxHrOn || new Date().toISOString().slice(0, 10));
  }
  return getAthleteProfileRepository().upsert(pAthleteId, mProfile);
}

// ─── Max heart rate ───────────────────────────────────────────────────────────
// Rules in athlete/maxHr.js: saved on profile → latest Max HR test → 220 − age → none.

/**
 * The athlete's latest Max HR test result (analyser 'maxhr').
 * @returns {Promise<{data: {peakHr:number, swumOn:string, effortId:string}|null, error}>}
 */
export async function loadLatestMaxHrTest(pAthleteId) {
  if (!pAthleteId) return { data: null, error: null };
  const { data, error } = await getResultsRepository().listSetEfforts(pAthleteId, {});
  if (error) return { data: null, error };
  const mRuns = (data || [])
    .filter((e) => e.summary?.analyser === 'maxhr' && Number.isFinite(Number(e.summary?.peakHr)))
    .sort((a, b) => (a.swumOn < b.swumOn ? 1 : a.swumOn > b.swumOn ? -1 : 0));
  const m = mRuns[0];
  return { data: m ? { peakHr: Number(m.summary.peakHr), swumOn: m.swumOn, effortId: m.id } : null, error: null };
}

/**
 * Work out which max HR to use for an athlete. Never fails: anything it can't
 * read is treated as unknown, and with nothing known the result is source 'none'.
 * @param {string|null} pAthleteId
 * @param {Object} [pOpts] { profile } — pass an already-loaded profile to save a round trip
 * @returns {Promise<{ maxHr, source, estimated, age, detail, test }>}  (age only — never a date of birth)
 */
export async function resolveAthleteMaxHr(pAthleteId, pOpts = {}) {
  if (!pAthleteId) return { ...resolveMaxHr({}), test: null };
  const mRepo = getAthleteProfileRepository();
  const [mProf, mTest, mAge] = await Promise.all([
    pOpts.profile !== undefined ? Promise.resolve({ data: pOpts.profile }) : mRepo.get(pAthleteId).catch(() => ({ data: null })),
    loadLatestMaxHrTest(pAthleteId).catch(() => ({ data: null })),
    (mRepo.getAge ? mRepo.getAge(pAthleteId) : Promise.resolve({ data: null })).catch(() => ({ data: null })),
  ]);
  const p = mProf?.data || {};
  const t = mTest?.data || null;
  return {
    ...resolveMaxHr({
      savedMaxHr: p.maxHr, savedSource: p.maxHrSource, savedOn: p.maxHrOn,
      testPeakHr: t?.peakHr, testOn: t?.swumOn,
      age: mAge?.data ?? null,
    }),
    test: t,
  };
}

// ─── Parse ────────────────────────────────────────────────────────────────────

/**
 * Parse raw text pasted from SwimmingResults.org into a times map + log.
 * Returns { times, log, name, seNumber, club }.
 * The caller is responsible for updating state and persisting to localStorage.
 *
 * @param {string} pRawText  Raw paste from SwimmingResults.org
 * @returns {{ times: Object, log: string[], name: string, seNumber: string, club: string }}
 */
export function parseSwimmingResultsText(pRawText) {
  const mLog   = [];
  const mTimes = {};
  let mName = '', mSeNumber = '', mClub = '';

  // Normalise non-breaking spaces and other Unicode whitespace
  let mText = '';
  for (let ci = 0; ci < pRawText.length; ci++) {
    const code = pRawText.charCodeAt(ci);
    mText += (code === 160 || (code >= 8192 && code <= 8203)) ? ' ' : pRawText[ci];
  }

  // Extract athlete header: "Name - (SENumber) - Club"
  const mDashParen = mText.indexOf(' - (');
  if (mDashParen > -1) {
    const mLineStart = mText.lastIndexOf('\n', mDashParen) + 1;
    const mLineEnd   = mText.indexOf('\n', mDashParen);
    const mHeader    = mText.slice(mLineStart, mLineEnd > -1 ? mLineEnd : mText.length).trim();
    const mP1 = mHeader.indexOf(' - (');
    const mP2 = mHeader.indexOf(') - ', mP1);
    if (mP1 > -1 && mP2 > -1) {
      mName     = mHeader.slice(0, mP1).trim();
      mSeNumber = mHeader.slice(mP1 + 4, mP2).trim();
      mClub     = mHeader.slice(mP2 + 4).trim();
      mLog.push('Athlete: ' + mName + ' (' + mSeNumber + ')');
    }
  }

  // Find Long Course / Short Course sections
  const mSections = [];
  const mLcIdx = mText.indexOf('Long Course');
  const mScIdx = mText.indexOf('Short Course');
  if (mLcIdx > -1) mSections.push({ label: 'LC', pos: mLcIdx });
  if (mScIdx > -1) mSections.push({ label: 'SC', pos: mScIdx });
  mSections.sort((a, b) => a.pos - b.pos);

  if (mSections.length === 0) {
    return {
      times: mTimes,
      log: ["No 'Long Course' or 'Short Course' section found."],
      name: mName, seNumber: mSeNumber, club: mClub,
    };
  }

  mSections.forEach((mSec, mSi) => {
    const mSecEnd  = mSi + 1 < mSections.length ? mSections[mSi + 1].pos : mText.length;
    const mSecText = mText.slice(mSec.pos, mSecEnd);
    const mPool    = mSec.label;
    mLog.push('Parsing ' + mPool + ' section (' + mSecText.length + ' chars)');

    VALID_DISTS.forEach(mDist => {
      STROKE_NAMES.forEach(mSn => {
        const mMarker = mDist + ' ' + mSn.name;
        const mMi = mSecText.indexOf(mMarker);
        if (mMi < 0) return;

        const mAfter = mSecText.slice(mMi + mMarker.length);
        const mT1    = splitTimeToken(mAfter, 0);
        if (!mT1) return;
        const mT2 = splitTimeToken(mAfter, mT1.end);

        const mActualSec = parseTimeToSec(mT1.token);
        if (!mActualSec || mActualSec < 10) return;

        const mLcEqSec = mPool === 'LC'
          ? mActualSec
          : (mT2 ? parseTimeToSec(mT2.token) : mActualSec);
        if (!mLcEqSec || mLcEqSec < 10) return;

        const mDisplay = mT1.token.indexOf(':') > -1
          ? mT1.token
          : Math.floor(mActualSec / 60) + ':' + (mActualSec % 60).toFixed(2).padStart(5, '0');

        // Scan ahead for a date in dd/mm/yy format
        let mDateStr = '';
        let k = mT2 ? mT2.end : mT1.end;
        let mScanned = 0;
        while (k < mAfter.length && mScanned < 200) {
          if (mAfter[k] >= '0' && mAfter[k] <= '9') {
            const mCand = mAfter.slice(k, k + 8);
            let d2 = 0, m2 = 0, y2 = 0, ci = 0;
            while (ci < mCand.length && mCand[ci] >= '0' && mCand[ci] <= '9') { d2 = d2 * 10 + parseInt(mCand[ci]); ci++; }
            if (mCand[ci] === '/') {
              ci++;
              while (ci < mCand.length && mCand[ci] >= '0' && mCand[ci] <= '9') { m2 = m2 * 10 + parseInt(mCand[ci]); ci++; }
              if (mCand[ci] === '/') {
                ci++;
                while (ci < mCand.length && mCand[ci] >= '0' && mCand[ci] <= '9') { y2 = y2 * 10 + parseInt(mCand[ci]); ci++; }
                if (d2 > 0 && d2 <= 31 && m2 > 0 && m2 <= 12 && y2 > 0) {
                  mDateStr = (d2 < 10 ? '0' : '') + d2 + '/' + (m2 < 10 ? '0' : '') + m2 + '/' + y2;
                  break;
                }
              }
            }
          }
          k++; mScanned++;
        }

        const mMonthsOld = parseDateToAge(mDateStr);
        const mStale     = mMonthsOld !== null && mMonthsOld > STALE_MONTHS;
        const mKey       = mDist + '_' + mSn.code;

        if (!mTimes[mKey] || mLcEqSec < mTimes[mKey].lcEq) {
          mTimes[mKey] = {
            sec: mActualSec, lcEq: mLcEqSec, display: mDisplay,
            pool: mPool, dist: mDist, code: mSn.code, stroke: mSn.name,
            date: mDateStr, monthsOld: mMonthsOld, stale: mStale,
          };
          mLog.push('  ' + mPool + ' ' + mDist + 'm ' + mSn.name + ': ' + mDisplay + (mStale ? ' [STALE]' : ''));
        }
      });
    });
  });

  mLog.push('Parsed ' + Object.keys(mTimes).length + ' times.');
  return { times: mTimes, log: mLog, name: mName, seNumber: mSeNumber, club: mClub };
}

// ─── Build ────────────────────────────────────────────────────────────────────

/**
 * Build a complete athlete object ready for persistence.
 * Derives profile if not already provided.
 *
 * @param {{ athleteId, name, seNumber, club, times, athleteType, phvStatus, derivedProfile }} pFields
 * @returns {Object} athlete object
 */
export function buildAthleteObject(pFields) {
  const mProfile = pFields.derivedProfile || deriveAthleteType(pFields.times) || null;
  return {
    athleteId:      pFields.athleteId || null,
    name:           pFields.name,
    seNumber:       pFields.seNumber,
    club:           pFields.club,
    times:          pFields.times,
    derivedProfile: mProfile,
    athleteType:    pFields.athleteType,
    phvStatus:      pFields.phvStatus,
    pace200:        pFields.times?.['200_FS']?.display || '',
    // The max HR in use (resolveAthleteMaxHr), cached on the active athlete so the
    // Classifier / Set Builder / Poolside can show HR targets without a round trip.
    maxHr:          pFields.maxHr ?? null,
    maxHrSource:    pFields.maxHrSource || 'none',
    maxHrEstimated: !!pFields.maxHrEstimated,
    usualPool:      pFields.usualPool || null,   // '25SC' | '50LC' | '25Y' — Poolside opens with it
  };
}

// ─── Export / Import ──────────────────────────────────────────────────────────

/**
 * Serialise an athlete to a portable JSON string (SwimZone-Athlete-v1 format).
 *
 * @param {{ name, seNumber, club, times, derivedProfile, athleteType, phvStatus }} pAthlete
 * @returns {string} JSON string
 */
export function exportAthleteJson(pAthlete) {
  return JSON.stringify({
    _format:        'SwimZone-Athlete-v1',
    name:           pAthlete.name,
    seNumber:       pAthlete.seNumber,
    club:           pAthlete.club,
    times:          pAthlete.times,
    derivedProfile: pAthlete.derivedProfile,
    athleteType:    pAthlete.athleteType,
    phvStatus:      pAthlete.phvStatus,
  }, null, 2);
}

/**
 * Parse an athlete JSON string back into an athlete object.
 * Returns the parsed object on success, or throws an Error with a readable message.
 *
 * @param {string} pJsonText
 * @returns {Object} athlete fields
 * @throws {Error}
 */
export function importAthleteJson(pJsonText) {
  let mObj;
  try {
    mObj = JSON.parse(pJsonText);
  } catch (e) {
    throw new Error('Invalid JSON: ' + e.message);
  }
  if (!mObj._format || !mObj._format.startsWith('SwimZone-Athlete')) {
    throw new Error('Not a SwimZone athlete file (missing _format field)');
  }
  return {
    name:           mObj.name           || '',
    seNumber:       mObj.seNumber       || '',
    club:           mObj.club           || '',
    times:          mObj.times          || {},
    derivedProfile: mObj.derivedProfile || null,
    athleteType:    mObj.athleteType    || 'allround',
    phvStatus:      mObj.phvStatus      || 'post',
  };
}
