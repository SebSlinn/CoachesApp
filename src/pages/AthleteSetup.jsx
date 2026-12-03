// src/pages/AthleteSetup.jsx
// Athlete setup page — UI and local state only.
// All parse / build / export / import logic lives in services/athleteService.js.

import { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { secToDisplay } from '../zones/helpers.js';
import { ATHLETE_TYPE_OPTS } from '../zones/constants.js';
import { deriveAthleteType, parseTimeToSec } from '../athlete/parse.js';
import { isValidMaxHr } from '../athlete/maxHr.js';
import {
  parseSwimmingResultsText,
  buildAthleteObject,
  exportAthleteJson,
  importAthleteJson,
  loadAthlete,
  saveAthlete,
  loadAthleteProfile,
  saveAthleteProfile,
  resolveAthleteMaxHr,
} from '../services/athleteService.js';
import MaxHrCard, { effectiveMaxHr } from '../components/MaxHrCard.jsx';
import { useZoneScheme } from '../context/ZoneSchemeContext.jsx';
import { getAthleteBests, ingestPoolsideExport, ingestPoolsideSetResult, persistAthleteTimes, importOfficialRecords } from '../services/results.js';
import { parsePaste } from '../athlete/swimmingResults.js';
import { useAdvancedOptions } from '../hooks/useAdvancedOptions.js';
import { storage, KEYS } from '../lib/storage.js';

// Records store the stroke as a code (FS/BK/BR/Fly/IM); the setup grid keys
// times as `${dist}_${code}` with a full stroke name — same codes, so mapping
// is just the display name. Kick has no PB row here and is skipped.
const STROKE_NAME = { FS: 'Freestyle', BK: 'Backstroke', BR: 'Breaststroke', Fly: 'Butterfly', IM: 'Individual Medley' };

// Turn getAthleteBests().bests into the setup page's `times` shape. lcEq is a
// long-course equivalent so profile derivation compares like with like (factors
// from storage.js: 25SC→50LC ×1.014, 25Y→25SC ×1.10). Loaded times are a
// starting point for the coach to review, not a locked profile.
function bestsToTimes(pBests) {
  const mTimes = {};
  (pBests || []).forEach((b) => {
    const mName = STROKE_NAME[b.stroke];
    const mSec = Number(b.timeSec);
    if (!mName || !(mSec > 0)) return;
    const mLcEq = b.poolType === '50LC' ? mSec : b.poolType === '25Y' ? mSec * 1.10 * 1.014 : mSec * 1.014;
    mTimes[`${b.distM}_${b.stroke}`] = {
      sec: mSec, lcEq: Math.round(mLcEq * 100) / 100, display: secToDisplay(mSec),
      pool: b.poolType === '50LC' ? 'LC' : 'SC', dist: b.distM, code: b.stroke, stroke: mName,
      date: b.swumOn || '', monthsOld: 0, stale: false,
    };
  });
  return mTimes;
}

const PHV_OPTS = [
  { v: 'pre',        l: 'Pre-PHV',        sub: 'Lactate system undeveloped' },
  { v: 'developing', l: 'Early Post-PHV', sub: 'Lactate system maturing'    },
  { v: 'post',       l: 'Post-PHV',       sub: 'Full glycolytic capacity'   },
];

// The page: a summary card on top (read-only), then three tabs.
const TABS = [
  { id: 'info',    l: 'Athlete info'     },   // name, SE number, club, type, maturation, max HR
  { id: 'results', l: 'Swimming Results' },   // SwimmingResults.org import + typed times → the log
  { id: 'tests',   l: 'Test sets'        },   // Test Sets + Poolside timing and import
];

export default function AthleteSetup() {
  const navigate = useNavigate();
  const location = useLocation();

  const [rawPaste,       setRawPaste]       = useState('');
  const [athleteName,    setAthleteName]    = useState('');
  const [seNumber,       setSeNumber]       = useState('');
  const [clubName,       setClubName]       = useState('');
  const [athleteType,    setAthleteType]    = useState('allround');
  const [phvStatus,      setPhvStatus]      = useState('post');
  const [athleteTimes,   setAthleteTimes]   = useState({});
  const [parseLog,       setParseLog]       = useState([]);
  const [derivedProfile, setDerivedProfile] = useState(null);
  const [loadedNote,     setLoadedNote]     = useState('');
  const [athleteId,      setAthleteId]      = useState(null);   // SwimZone athlete_user_id, when loaded from a member/child
  const [poolsideMsg,    setPoolsideMsg]    = useState('');
  const [dbMsg,          setDbMsg]          = useState('');
  const [officialRecords, setOfficialRecords] = useState([]);   // parsed SwimmingResults rows w/ provenance (date/meet/venue/licence)
  const [profileMsg,     setProfileMsg]     = useState('');      // result of Save Athlete
  const [profileSavedAt, setProfileSavedAt] = useState(null);    // when this athlete's profile was last saved to their record
  // Max HR: the value saved on the profile ('' = none) + what it falls back to (latest test, age)
  const [maxHrInput,     setMaxHrInput]     = useState('');
  const [maxHrSrc,       setMaxHrSrc]       = useState(null);    // 'typed' | 'test'
  const [maxHrOn,        setMaxHrOn]        = useState(null);
  const [hrBasis,        setHrBasis]        = useState({ test: null, age: null });
  const [usualPool,      setUsualPool]      = useState('');      // '25SC' | '50LC' | '' — Poolside opens with it
  const { scheme: zoneScheme } = useZoneScheme();   // sent to Poolside for HR zone colours
  const [advanced] = useAdvancedOptions();          // coach tools (Classifier link, JSON profile)
  const [tab,            setTab]            = useState('info');
  const [timesUnsaved,   setTimesUnsaved]   = useState(false);   // times imported/typed but not saved yet
  const [summaryMsg,     setSummaryMsg]     = useState('');      // result of Save Changes on the summary card
  const [saving,         setSaving]         = useState(false);
  // Unsaved athlete info: compare against a snapshot taken when the athlete is loaded or saved.
  const infoSnap = JSON.stringify([athleteName, seNumber, clubName, athleteType, phvStatus, maxHrInput, usualPool]);
  const [savedSnap,      setSavedSnap]      = useState(null);
  const [cleanTick,      setCleanTick]      = useState(0);
  const markClean = () => setCleanTick(t => t + 1);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setSavedSnap(infoSnap); }, [cleanTick]);
  const infoDirty = savedSnap !== null && savedSnap !== infoSnap;
  function applySavedMaxHr(pProf) {
    setMaxHrInput(pProf?.maxHr ? String(pProf.maxHr) : '');
    setMaxHrSrc(pProf?.maxHr ? (pProf.maxHrSource || 'typed') : null);
    setMaxHrOn(pProf?.maxHr ? (pProf.maxHrOn || null) : null);
  }

  // ── On mount: if we arrived via "load this athlete" (a member/child clicked
  //    on the Dashboard or Organisations), pre-fill from THEIR records — a shell
  //    (just the name) when they have none yet, so nothing blocks. Otherwise
  //    load the saved active athlete as before. ─────────────────────────────
  useEffect(() => {
    let mCancelled = false;
    const mHandoff = location.state?.loadAthlete;

    if (mHandoff) {
      setAthleteId(mHandoff.athleteId || null);
      setAthleteName(mHandoff.name || '');
      setSeNumber(''); setClubName('');
      setAthleteType('allround'); setPhvStatus('post');
      setAthleteTimes({}); setDerivedProfile(null);
      setProfileMsg(''); setProfileSavedAt(null);
      setOfficialRecords([]); setParseLog([]); setDbMsg(''); setPoolsideMsg(''); setSummaryMsg('');
      setTimesUnsaved(false); setTab('info'); setUsualPool('');
      applySavedMaxHr(null); setHrBasis({ test: null, age: null });
      setLoadedNote('Loading ' + (mHandoff.name || 'athlete') + '…');
      if (mHandoff.athleteId) {
        // Their record: best times, plus the coach's saved judgements (type, PHV)
        // and SE number / club. If no profile is in the DB yet but this device's
        // active slot holds this same athlete, use those.
        Promise.all([getAthleteBests(mHandoff.athleteId), loadAthleteProfile(mHandoff.athleteId), loadAthlete()])
          .then(async ([mBests, mRes, mLocal]) => {
            if (mCancelled) return;
            const mTimes = bestsToTimes(mBests?.data?.bests || []);
            const mLocalSame = mLocal && mLocal.athleteId === mHandoff.athleteId ? mLocal : null;
            const mProf = mRes?.data || mLocalSame || {};
            // Max HR: saved on their profile → latest Max HR test → 220 − age → none.
            const mHr = await resolveAthleteMaxHr(mHandoff.athleteId, { profile: mRes?.data || null });
            if (mCancelled) return;
            applySavedMaxHr(mRes?.data || null);
            setHrBasis({ test: mHr.test, age: mHr.age });
            const mFields = {
              athleteId: mHandoff.athleteId, name: mHandoff.name || '',
              seNumber: mProf.seNumber || '', club: mProf.club || '', times: mTimes,
              athleteType: mProf.athleteType || 'allround', phvStatus: mProf.phvStatus || 'post',
              derivedProfile: deriveAthleteType(mTimes) || null,
              maxHr: mHr.maxHr, maxHrSource: mHr.source, maxHrEstimated: mHr.estimated,
              usualPool: mProf.usualPool || null,
            };
            setAthleteTimes(mTimes);
            setDerivedProfile(mFields.derivedProfile);
            setAthleteType(mFields.athleteType);
            setPhvStatus(mFields.phvStatus);
            setSeNumber(mFields.seNumber);
            setClubName(mFields.club);
            setUsualPool(mProf.usualPool || '');
            if (mRes?.data) setProfileSavedAt(mRes.data.updatedAt || null);
            else if (mLocalSame) setProfileMsg('Details found on this device only — Save athlete info to store them on ' + (mHandoff.name || 'the athlete') + '’s record.');
            markClean();
            // Nothing on record yet → start them on importing their results.
            if (!Object.keys(mTimes).length) setTab('results');
            // Loading an athlete SWITCHES to them: the Classifier and Set Builder read
            // this device's active athlete, so update it now — not only on Save.
            await saveAthlete(buildAthleteObject(mFields));
            if (mCancelled) return;
            setLoadedNote(Object.keys(mTimes).length
              ? (mHandoff.name || 'Athlete') + ' is loaded.'
              : (mHandoff.name || 'Athlete') + ' is loaded, but has no race times on record yet — import them from SwimmingResults.org below.');
          });
      }
      return () => { mCancelled = true; };
    }

    loadAthlete().then(mData => {
      if (mCancelled || !mData) return;
      const mTimes = mData.times || {};
      setAthleteName(mData.name        || '');
      setSeNumber(mData.seNumber       || '');
      setClubName(mData.club           || '');
      setAthleteType(mData.athleteType || 'allround');
      setPhvStatus(mData.phvStatus     || 'post');
      setUsualPool(mData.usualPool     || '');
      setAthleteTimes(mTimes);
      setDerivedProfile(mData.derivedProfile || deriveAthleteType(mTimes) || null);
      // A device-only athlete keeps a typed max HR on the active slot.
      if (!mData.athleteId && mData.maxHrSource === 'profile' && mData.maxHr) {
        setMaxHrInput(String(mData.maxHr)); setMaxHrSrc('typed');
      }
      markClean();
      // The active athlete is a real member → their record is the source of truth.
      if (mData.athleteId) {
        setAthleteId(mData.athleteId);
        loadAthleteProfile(mData.athleteId).then(async ({ data: mProf }) => {
          if (mCancelled) return;
          const mHr = await resolveAthleteMaxHr(mData.athleteId, { profile: mProf || null });
          if (mCancelled) return;
          applySavedMaxHr(mProf || null);
          setHrBasis({ test: mHr.test, age: mHr.age });
          markClean();   // same render as the sets below (batched)
          if (!mProf) return;
          if (mProf.athleteType) setAthleteType(mProf.athleteType);
          if (mProf.phvStatus)   setPhvStatus(mProf.phvStatus);
          if (mProf.seNumber)    setSeNumber(mProf.seNumber);
          if (mProf.club)        setClubName(mProf.club);
          if (mProf.usualPool)   setUsualPool(mProf.usualPool);
          setProfileSavedAt(mProf.updatedAt || null);
        });
      }
    });
    return () => { mCancelled = true; };
  }, [location.state]);

  // ── Handlers ─────────────────────────────────────────────────────────────

  function handleParse() {
    // Your existing best-times parser fills the grid. It only understands the
    // Individual Best Times page, so guard it and fall back to the auto-detecting
    // parser for a single-event All-Times page.
    let mResult = { times: {}, log: [], name: '', seNumber: '', club: '' };
    try { mResult = parseSwimmingResultsText(rawPaste) || mResult; } catch { /* not a best-times page */ }

    // Auto-detect + capture official records (date/meet/venue/licence) for saving.
    let mParsed = { records: [], times: {}, name: '', seNumber: '', club: '', pageType: 'unknown' };
    try { mParsed = parsePaste(rawPaste) || mParsed; } catch { /* leave empty */ }

    // Grid: prefer your best-times parse; if it found nothing (a single-event
    // page), show what the detector derived for that event instead.
    const mTimes = Object.keys(mResult.times || {}).length ? mResult.times : mParsed.times;
    setAthleteTimes(mTimes);
    setParseLog(mResult.log || []);
    setDerivedProfile(deriveAthleteType(mTimes));

    const mName = mResult.name || mParsed.name;
    const mSe = mResult.seNumber || mParsed.seNumber;
    const mClub = mResult.club || mParsed.club;
    if (mName) setAthleteName(mName);
    if (mSe) setSeNumber(mSe);
    if (mClub) setClubName(mClub);

    setOfficialRecords(mParsed.records || []);
    const mCount = (mParsed.records || []).length || Object.keys(mTimes).length;
    let mMsg = mCount
      ? 'Found ' + mCount + ' swim' + (mCount === 1 ? '' : 's') +
        (mParsed.pageType === 'event-history' ? ' (one event)' : mParsed.pageType === 'unknown' ? '' : ' (best times, all strokes)') +
        '. Check them below, then Save times.'
      : 'No times found in that text. Copy the whole page (Ctrl+A, Ctrl+C) from SwimmingResults.org and paste it again.';
    if (mCount && (mName || mSe || mClub)) mMsg += ' Name, SE number and club were filled in from the page — check them on Athlete info.';
    setDbMsg(mMsg);
    if (mCount) { setTimesUnsaved(true); setRawPaste(''); }
  }

  // The athlete as it stands on screen, in the device's active-athlete shape.
  function currentAthlete() {
    const mHr = effectiveMaxHr({ value: maxHrInput, source: maxHrSrc, on: maxHrOn, basis: hrBasis });
    return buildAthleteObject({
      athleteId, name: athleteName, seNumber, club: clubName,
      times: athleteTimes, athleteType, phvStatus, derivedProfile,
      maxHr: mHr.maxHr, maxHrSource: mHr.source, maxHrEstimated: mHr.estimated,
      usualPool: usualPool || null,
    });
  }

  // Save athlete info (Athlete info tab): (1) make them this device's active athlete
  // (Classifier / Set Builder read that slot), and (2) when they're a real member, store
  // name-side details and the coach's judgements — SE number, club, type, maturation,
  // max HR — on THEIR record. Times are saved separately (Swimming Results tab).
  // Returns the message shown, so Save Changes on the summary can report it too.
  async function handleSave() {
    const say = (m) => { setProfileMsg(m); return m; };
    setProfileMsg('');
    const mAthlete = currentAthlete();
    setDerivedProfile(mAthlete.derivedProfile);
    await saveAthlete(mAthlete);
    if (!athleteId) {
      markClean();
      return say('Saved on this device. Load the athlete from the Desktop to store their details on their record.');
    }
    // Max HR: '' clears the saved value; a valid number saves it; anything else is left as it was.
    const mHrFields = maxHrInput === '' ? { maxHr: null }
      : isValidMaxHr(maxHrInput) ? { maxHr: Number(maxHrInput), maxHrSource: maxHrSrc || 'typed', maxHrOn }
      : {};
    const { data, error, warning } = await saveAthleteProfile(athleteId, {
      athleteType, phvStatus, derivedProfile: mAthlete.derivedProfile, seNumber, club: clubName, usualPool: usualPool || null, ...mHrFields,
    });
    if (error) return say('Not saved to their record: ' + (error.message || 'save failed') + ' (you may need edit rights to this athlete’s log).');
    setProfileSavedAt(data?.updatedAt || new Date().toISOString());
    markClean();
    return say('Saved ' + (athleteName || 'the athlete') + '’s details to their record.' + (warning ? ' ' + warning : ''));
  }

  function handleExportJson() {
    const mJson = exportAthleteJson({
      name: athleteName, seNumber, club: clubName,
      times: athleteTimes, derivedProfile, athleteType, phvStatus,
    });
    const mEl = document.getElementById('athlete-json-area');
    if (mEl) { mEl.value = mJson; mEl.select(); }
  }

  function handleImportJson() {
    const mEl = document.getElementById('athlete-json-area');
    if (!mEl?.value?.trim()) return;
    try {
      const mFields = importAthleteJson(mEl.value);
      setAthleteName(mFields.name);
      setSeNumber(mFields.seNumber);
      setClubName(mFields.club);
      setAthleteTimes(mFields.times);
      setDerivedProfile(mFields.derivedProfile);
      setAthleteType(mFields.athleteType);
      setPhvStatus(mFields.phvStatus);
      if (Object.keys(mFields.times || {}).length) setTimesUnsaved(true);
      mEl.value = '';
    } catch (e) {
      alert(e.message);
    }
  }

  // Save times (Swimming Results tab): keep the device's active athlete in step (the
  // Classifier and Set Builder read its times), then write the times to the athlete's
  // log. Dated (SwimmingResults-parsed) times save as official meets and dedupe on
  // re-import; undated (typed) times as time trials. The DB enforces write rights.
  // Returns the message shown, so Save Changes on the summary can report it too.
  async function handleSaveTimes() {
    const say = (m, pOk) => { setDbMsg(m); if (pOk) setTimesUnsaved(false); return m; };
    setDbMsg('');
    if (Object.keys(athleteTimes).length === 0 && officialRecords.length === 0) return say('No times to save yet.', false);

    const mAthlete = currentAthlete();
    setDerivedProfile(mAthlete.derivedProfile);
    await saveAthlete(mAthlete);
    if (!athleteId) return say('Times kept on this device. Load the athlete from the Desktop to save them to their log.', true);

    let mAdded = 0, mSkipped = 0, mOfficial = 0, mTrials = 0;

    // Official path: the parsed records carry date + licence (unique meet ref),
    // so they save as real meets and DEDUPE cleanly on re-import.
    if (officialRecords.length) {
      const { data, error } = await importOfficialRecords(athleteId, officialRecords);
      if (error) return say(error.message || 'Save failed — you may not have rights to this athlete’s log.', false);
      mAdded += data.added; mSkipped += data.skipped; mOfficial = officialRecords.length;
    }

    // Trials: only the manually-typed grid cells (no date). The grid's dated
    // cells are just the on-screen echo of the parsed records above, so they're
    // not re-saved here (that would duplicate without the licence to dedupe on).
    const mManual = {};
    for (const [k, v] of Object.entries(athleteTimes)) if (!v.date) mManual[k] = v;
    if (Object.keys(mManual).length) {
      const { data, error } = await persistAthleteTimes(athleteId, mManual);
      if (error) return say(error.message || 'Saved official times, but typed times failed to save.', false);
      mAdded += data.added; mSkipped += data.skipped; mTrials = data.trials;
    }

    return say('Saved to ' + (athleteName || 'the athlete') + '’s log: ' + mOfficial + ' official + ' + mTrials + ' typed — ' +
      mAdded + ' new, ' + mSkipped + ' already on record.', true);
  }

  // Save Changes on the summary card: whatever is unsaved, on any tab.
  async function handleSaveAll() {
    setSaving(true); setSummaryMsg('');
    const mMsgs = [];
    if (infoDirty) mMsgs.push(await handleSave());
    if (timesUnsaved) mMsgs.push(await handleSaveTimes());
    setSaving(false);
    setSummaryMsg(mMsgs.filter(Boolean).join(' '));
  }

  function viewRecords() {
    navigate('/athlete-records', { state: { athleteId, name: athleteName } });
  }

  // ── Poolside timing: hand this athlete off, and take results back ──────────
  // Open the Poolside app carrying the athlete's identity (id is the key
  // Poolside stamps every export with; name + SE number are the human check).
  function openPoolside() {
    const mParams = new URLSearchParams();
    if (athleteId)   mParams.set('aid', athleteId);
    if (athleteName) mParams.set('name', athleteName);
    if (seNumber)    mParams.set('se', seNumber);
    // Max HR in use + the coach's zone scheme → Poolside colours heart rate by zone.
    const mHr = effectiveMaxHr({ value: maxHrInput, source: maxHrSrc, on: maxHrOn, basis: hrBasis });
    if (mHr.maxHr) { mParams.set('mhr', String(mHr.maxHr)); if (mHr.estimated) mParams.set('mhre', '1'); }
    if (zoneScheme?.builtIn) mParams.set('zs', zoneScheme.id);   // always: Poolside's default may differ
    // The athlete's usual pool → Poolside starts with the right length (25 / 50).
    if (usualPool) mParams.set('pool', usualPool === '50LC' ? '50' : '25');
    const mUrl = '/poolside/?' + mParams.toString();
    // Also left on the device for the installed Poolside app, which may never see this link.
    storage.setRaw(KEYS.POOLSIDE_INCOMING, JSON.stringify({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), url: mUrl, at: Date.now() }));
    window.open(mUrl, '_blank');
  }

  // Import a Poolside export (paste its JSON) and save the swims to the athlete.
  // Recognises the athlete by the id stamped in the file; only saves when it
  // matches the loaded athlete (or when nothing is loaded and the file names one).
  // The database enforces write rights — a save you're not permitted to make
  // returns an error, surfaced below.
  async function handlePoolsideImport() {
    setPoolsideMsg('');
    const mEl = document.getElementById('poolside-json-area');
    const mRaw = mEl?.value?.trim();
    if (!mRaw) { setPoolsideMsg('Paste a Poolside export first.'); return; }
    let mEnv;
    try { mEnv = JSON.parse(mRaw); } catch { setPoolsideMsg('That isn\'t valid JSON.'); return; }
    // A test timed in Poolside set mode (from Test Sets) — saved as a test run.
    if (mEnv.fmt === 'swimzone.setresult/1') {
      const { data, error } = await ingestPoolsideSetResult(mEnv, { expectAthleteId: athleteId, fallbackAthleteId: athleteId });
      if (error) { setPoolsideMsg(error.message || 'Save failed.'); return; }
      setPoolsideMsg(data.alreadyPresent
        ? 'That test is already saved.'
        : 'Saved ' + (mEnv.protocolName || 'the test') + ' — ' + data.reps + ' rep' + (data.reps === 1 ? '' : 's') + ' for ' + (data.athleteName || athleteName || 'the athlete') + '.');
      mEl.value = '';
      return;
    }
    if (mEnv.fmt !== 'swimzone.import/1') { setPoolsideMsg('That isn\'t a Poolside SwimZone export.'); return; }

    const mFileId = mEnv.athlete?.id || null;
    const mFileName = mEnv.athlete?.name || 'the file\'s athlete';
    if (athleteId && mFileId && mFileId !== athleteId) {
      setPoolsideMsg('This file is for ' + mFileName + ', not the loaded athlete. Load ' + mFileName + ' first, then import.');
      return;
    }
    const mTarget = athleteId || mFileId;
    if (!mTarget) { setPoolsideMsg('No athlete to save to — load an athlete first, or open Poolside from an athlete so the file carries their id.'); return; }

    const { data, error } = await ingestPoolsideExport(mTarget, mEnv);
    if (error) { setPoolsideMsg(error.message || 'Save failed — you may not have rights to add to this athlete\'s log.'); return; }
    setPoolsideMsg('Saved ' + data.added + ' swim' + (data.added === 1 ? '' : 's') +
      (data.skipped ? ' (' + data.skipped + ' already on record)' : '') + ' to ' + (athleteName || 'the athlete') + '.');
    mEl.value = '';
  }

  // ── Manual time-grid cell ────────────────────────────────────────────────
  function makeTimeCell(pKey, pDist, pCode, pStrokeName) {
    return (
      <input
        key={pKey}
        placeholder="—"
        value={athleteTimes[pKey] ? athleteTimes[pKey].display : ''}
        onChange={e => {
          setTimesUnsaved(true);
          const mVal = e.target.value.trim();
          if (!mVal) {
            setAthleteTimes(p => { const n = { ...p }; delete n[pKey]; return n; });
          } else {
            const mSec = parseTimeToSec(mVal);
            if (mSec) {
              setAthleteTimes(p => ({
                ...p,
                [pKey]: {
                  sec: mSec, lcEq: mSec, display: mVal, pool: 'LC',
                  dist: pDist, code: pCode, stroke: pStrokeName,
                  date: '', monthsOld: 0, stale: false,
                },
              }));
            }
          }
        }}
        style={{
          background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.07)',
          borderRadius: 4, color: '#fff', padding: '3px 4px', fontFamily: 'monospace',
          fontSize: 11, outline: 'none', textAlign: 'center', width: '100%', boxSizing: 'border-box',
        }}
      />
    );
  }

  const mStrokeDefs = [
    { code: 'FS',  name: 'Freestyle'         },
    { code: 'BK',  name: 'Backstroke'        },
    { code: 'BR',  name: 'Breaststroke'      },
    { code: 'Fly', name: 'Butterfly'         },
    { code: 'IM',  name: 'Individual Medley' },
  ];
  const mDistDefs = [50, 100, 200, 400, 800, 1500];

  // ── Render ───────────────────────────────────────────────────────────────
  const card  = { background: 'rgba(255,255,255,0.025)', border: '1px solid rgba(255,255,255,0.07)', borderRadius: 10, padding: 14, marginBottom: 12 };
  const lbl   = { fontSize: 10, color: 'rgba(255,255,255,0.4)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8, display: 'block' };
  const note  = { fontSize: 9, color: 'rgba(255,255,255,0.35)', lineHeight: 1.5 };
  const btn   = (pRgb) => ({ padding: '6px 16px', background: 'rgba(' + pRgb + ',0.12)', border: '1px solid rgba(' + pRgb + ',0.4)', borderRadius: 5, color: 'rgb(' + pRgb + ')', cursor: 'pointer', fontFamily: 'monospace', fontSize: 9, fontWeight: 700 });
  const GREEN = '52,199,89', TEAL = '48,176,199';
  const ghost = { padding: '6px 16px', background: 'transparent', border: '1px solid rgba(255,255,255,0.2)', borderRadius: 5, color: 'rgba(255,255,255,0.7)', cursor: 'pointer', fontFamily: 'monospace', fontSize: 9, fontWeight: 700 };
  const chip  = { fontSize: 10, padding: '3px 8px', borderRadius: 5, border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.04)', color: 'rgba(255,255,255,0.75)' };
  const chipK = { color: 'rgba(255,255,255,0.4)', marginRight: 4 };

  const mTimesCount = Object.keys(athleteTimes).length;
  const mHrNow      = effectiveMaxHr({ value: maxHrInput, source: maxHrSrc, on: maxHrOn, basis: hrBasis });
  const mTypeLabel  = ATHLETE_TYPE_OPTS.find(o => o.v === athleteType)?.l || athleteType;
  const mPhvLabel   = PHV_OPTS.find(o => o.v === phvStatus)?.l || phvStatus;
  const mUnsaved    = (infoDirty || timesUnsaved) && !!(athleteName || mTimesCount);
  const mSe         = String(seNumber || '').trim();
  const mSrUrl      = /^\d{4,}$/.test(mSe)
    ? 'https://www.swimmingresults.org/individualbest/personal_best.php?mode=A&tiref=' + mSe
    : 'https://www.swimmingresults.org/individualbest/';

  return (
    <div style={{ minHeight: '100vh', background: '#1a1a2e', color: '#fff', fontFamily: 'monospace', padding: '16px 12px' }}>
      <div style={{ maxWidth: 620, margin: '0 auto' }}>

        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
          <div style={{ fontSize: 18, fontWeight: 900, letterSpacing: '0.04em', flex: 1 }}>ATHLETE SETUP</div>
          {advanced && <button onClick={() => navigate('/classifier')} style={{ padding: '6px 10px', fontSize: 11, borderRadius: 5, border: '1px solid rgba(255,255,255,0.2)', background: 'transparent', color: 'rgba(255,255,255,0.7)', cursor: 'pointer' }}>Classifier</button>}
          <button onClick={() => navigate('/dashboard')} style={{ padding: '6px 10px', fontSize: 11, borderRadius: 5, border: '1px solid rgba(255,255,255,0.2)', background: 'rgba(48,176,199,0.12)', color: '#fff', cursor: 'pointer' }}>
            ← Desktop
          </button>
        </div>

        {/* Summary — read-only; edit on the tabs below */}
        <div style={{ ...card, padding: 16 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 18, fontWeight: 900 }}>{athleteName || 'No athlete loaded'}</span>
            {seNumber && <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.45)' }}>SE {seNumber}</span>}
            {clubName && <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.45)' }}>{clubName}</span>}
          </div>
          {loadedNote && <div style={{ fontSize: 10, color: '#8fd6e4', marginTop: 4 }}>{loadedNote}</div>}
          {!athleteName && !loadedNote && (
            <div style={{ ...note, marginTop: 4 }}>Load a swimmer from the Desktop, or import one from SwimmingResults.org on the Swimming Results tab.</div>
          )}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
            <span style={chip}><span style={chipK}>Type</span>{mTypeLabel}</span>
            <span style={chip}><span style={chipK}>Maturation</span>{mPhvLabel}</span>
            <span style={chip}><span style={chipK}>Max HR</span>{mHrNow.maxHr ? mHrNow.maxHr + ' bpm' + (mHrNow.estimated ? ' (estimate)' : '') : 'not set'}</span>
            <span style={chip}><span style={chipK}>Pool</span>{usualPool === '50LC' ? '50m' : usualPool === '25SC' ? '25m' : usualPool === '25Y' ? '25y' : 'not set'}</span>
            <span style={chip}><span style={chipK}>Times</span>{mTimesCount ? mTimesCount + ' event' + (mTimesCount === 1 ? '' : 's') : 'none yet'}</span>
            {derivedProfile?.css && <span style={chip}><span style={chipK}>CSS</span>{secToDisplay(derivedProfile.css)}/100m</span>}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 12 }}>
            {mUnsaved ? (
              <>
                <span style={{ fontSize: 10, color: '#FFCC00' }}>● Unsaved changes{infoDirty && timesUnsaved ? ' — details and times' : infoDirty ? ' — details' : ' — times'}</span>
                <button onClick={handleSaveAll} disabled={saving} style={{ ...btn(GREEN), opacity: saving ? 0.6 : 1 }}>{saving ? 'SAVING…' : 'SAVE CHANGES'}</button>
              </>
            ) : (
              <span style={note}>{summaryMsg || (profileSavedAt ? 'On record · last saved ' + new Date(profileSavedAt).toLocaleString() : athleteId ? 'Not saved to their record yet' : '')}</span>
            )}
            <span style={{ flex: 1 }} />
            {athleteId && <button onClick={viewRecords} style={ghost}>VIEW RECORDS / LOG</button>}
          </div>
        </div>

        {/* Tabs */}
        <div style={{ display: 'flex', marginBottom: 12, borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
          {TABS.map(t => {
            const mDot = (t.id === 'info' && infoDirty) || (t.id === 'results' && timesUnsaved);
            return (
              <button key={t.id} onClick={() => setTab(t.id)}
                style={{ flex: 1, padding: '10px 6px', background: 'transparent', border: 'none', marginBottom: -1,
                  borderBottom: '2px solid ' + (tab === t.id ? '#30B0C7' : 'transparent'),
                  color: tab === t.id ? '#fff' : 'rgba(255,255,255,0.4)', cursor: 'pointer',
                  fontFamily: 'monospace', fontSize: 11, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase' }}>
                {t.l}{mDot && <span style={{ color: '#FFCC00' }}> ●</span>}
              </button>
            );
          })}
        </div>

        {/* ── Tab: Athlete info ─────────────────────────────────────────── */}
        {tab === 'info' && (<>
          <div style={card}>
            <label style={lbl}>Athlete details</label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {[
                { label: 'Name',      value: athleteName, setter: setAthleteName, placeholder: 'Athlete name', flex: 2 },
                { label: 'SE Number', value: seNumber,    setter: setSeNumber,    placeholder: '1234567',      flex: 1 },
                { label: 'Club',      value: clubName,    setter: setClubName,    placeholder: 'Club name',    flex: 2 },
              ].map(f => (
                <div key={f.label} style={{ flex: f.flex, minWidth: 90 }}>
                  <label style={{ ...lbl, marginBottom: 2 }}>{f.label}</label>
                  <input value={f.value} onChange={e => f.setter(e.target.value)} placeholder={f.placeholder}
                    style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 6, color: '#fff', padding: '8px 11px', width: '100%', fontFamily: 'monospace', fontSize: 14, outline: 'none', boxSizing: 'border-box' }} />
                </div>
              ))}
            </div>
            <div style={{ ...note, marginTop: 6 }}>Filled in for you when you import from SwimmingResults.org. Change them here if they're wrong.</div>
            <label style={{ ...lbl, marginTop: 12, marginBottom: 4 }}>Usual pool</label>
            <div style={{ display: 'flex', gap: 6 }}>
              {[{ v: '25SC', l: '25m' }, { v: '50LC', l: '50m' }].map(opt => (
                <button key={opt.v} onClick={() => setUsualPool(usualPool === opt.v ? '' : opt.v)}
                  style={{ flex: 1, maxWidth: 110, padding: '7px 10px', borderRadius: 7, cursor: 'pointer', fontFamily: 'monospace', fontSize: 11, fontWeight: 700,
                    border: '1px solid ' + (usualPool === opt.v ? 'rgba(255,255,255,0.5)' : 'rgba(255,255,255,0.08)'),
                    background: usualPool === opt.v ? 'rgba(255,255,255,0.12)' : 'transparent',
                    color: usualPool === opt.v ? '#fff' : 'rgba(255,255,255,0.35)' }}>
                  {opt.l}
                </button>
              ))}
            </div>
            <div style={{ ...note, marginTop: 6 }}>Where they normally train. Poolside opens with this pool length — change it there for a one-off.</div>
          </div>

          {/* Athlete type */}
          <div style={{ ...card, padding: 16 }}>
            <label style={lbl}>
              Athlete type <span style={{ opacity: 0.4, fontWeight: 400 }}>— affects lactate clearance rate</span>
            </label>
            <div style={{ display: 'flex', gap: 6 }}>
              {ATHLETE_TYPE_OPTS.map(opt => (
                <button key={opt.v} onClick={() => setAthleteType(opt.v)}
                  style={{ flex: 1, padding: '8px 10px', borderRadius: 7, cursor: 'pointer', textAlign: 'left', fontFamily: 'monospace',
                    border: '1px solid ' + (athleteType === opt.v ? 'rgba(255,255,255,0.4)' : 'rgba(255,255,255,0.08)'),
                    background: athleteType === opt.v ? 'rgba(255,255,255,0.10)' : 'transparent',
                    color: athleteType === opt.v ? '#fff' : 'rgba(255,255,255,0.3)' }}>
                  <div style={{ fontSize: 11, fontWeight: 700 }}>{opt.l}</div>
                  <div style={{ fontSize: 9, marginTop: 2, opacity: 0.6 }}>{opt.sub}</div>
                </button>
              ))}
            </div>
            {derivedProfile?.type && (
              <div style={{ marginTop: 8, fontSize: 10, color: derivedProfile.type === athleteType ? 'rgba(52,199,89,0.7)' : 'rgba(255,204,0,0.8)' }}>
                Auto-detected: {derivedProfile.label} ({derivedProfile.aiPct}% drop/doubling) — {derivedProfile.type === athleteType ? 'coach agrees' : 'coach override'}
              </div>
            )}
            {mTimesCount > 0 && !derivedProfile && (
              <div style={{ marginTop: 8, fontSize: 10, color: 'rgba(255,204,0,0.8)' }}>No 200m + 400m freestyle times yet, so the type can't be auto-detected — pick one.</div>
            )}
          </div>

          {/* PHV status */}
          <div style={{ ...card, padding: 16 }}>
            <label style={lbl}>Athlete maturation (PHV status)</label>
            <div style={{ display: 'flex', gap: 6 }}>
              {PHV_OPTS.map(opt => (
                <button key={opt.v} onClick={() => setPhvStatus(opt.v)}
                  style={{ flex: 1, padding: '8px 10px', borderRadius: 7, cursor: 'pointer', textAlign: 'left', fontFamily: 'monospace',
                    border: '1px solid ' + (phvStatus === opt.v ? 'rgba(255,255,255,0.5)' : 'rgba(255,255,255,0.08)'),
                    background: phvStatus === opt.v ? 'rgba(255,255,255,0.12)' : 'transparent',
                    color: phvStatus === opt.v ? '#fff' : 'rgba(255,255,255,0.3)' }}>
                  <div style={{ fontSize: 11, fontWeight: 700 }}>{opt.l}</div>
                  <div style={{ fontSize: 9, marginTop: 2, opacity: 0.6 }}>{opt.sub}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Max heart rate */}
          <MaxHrCard value={maxHrInput} source={maxHrSrc} on={maxHrOn} basis={hrBasis} athleteKnown={!!athleteId}
            onChange={(v, src, on) => { setMaxHrInput(v); setMaxHrSrc(src); setMaxHrOn(on); }} />

          {/* Derived profile card */}
          {derivedProfile && (
            <div style={card}>
              <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.4)', letterSpacing: '0.08em', marginBottom: 8 }}>AUTO-DETECTED ATHLETE PROFILE</div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 6 }}>
                <span style={{ fontSize: 16, fontWeight: 700 }}>{derivedProfile.label}</span>
                {derivedProfile.mult && <span style={{ fontSize: 10, color: 'rgba(255,255,255,0.4)' }}>clearance x{derivedProfile.mult.toFixed(2)}</span>}
                {derivedProfile.confidence && derivedProfile.confidence !== 'none' && (
                  <span style={{ fontSize: 9, padding: '2px 6px', borderRadius: 4,
                    background: derivedProfile.confidence === 'high' ? 'rgba(52,199,89,0.15)' : 'rgba(255,204,0,0.15)',
                    border: '1px solid ' + (derivedProfile.confidence === 'high' ? 'rgba(52,199,89,0.4)' : 'rgba(255,204,0,0.4)'),
                    color: derivedProfile.confidence === 'high' ? '#34C759' : '#FFCC00' }}>
                    {derivedProfile.confidence} confidence
                  </span>
                )}
              </div>
              <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.35)', marginBottom: 2 }}>{derivedProfile.reasoning}</div>
              {derivedProfile.aiPct && <div style={{ marginTop: 6, fontSize: 10, color: 'rgba(255,255,255,0.35)' }}>Drop-off: {derivedProfile.aiPct}% per doubling · &lt;3% Endurance · 3–6% All-Round · &gt;6% Sprint</div>}
              {derivedProfile.staleUsed && <div style={{ marginTop: 4, fontSize: 10, color: 'rgba(255,149,0,0.7)', background: 'rgba(255,149,0,0.06)', borderRadius: 4, padding: '4px 8px' }}>⚠ Some times used in this profile are over 13 months old. Profile may not reflect current fitness.</div>}
              {derivedProfile.css && <div style={{ marginTop: 4, fontSize: 10, color: 'rgba(255,255,255,0.35)' }}>CSS: {secToDisplay(derivedProfile.css)}/100m (from {derivedProfile.cssMethod})</div>}
            </div>
          )}

          <div style={card}>
            <button onClick={handleSave} disabled={!athleteName && !mTimesCount} style={{ ...btn(GREEN), opacity: athleteName || mTimesCount ? 1 : 0.4 }}>SAVE ATHLETE INFO</button>
            {profileMsg && <div style={{ fontSize: 10, color: 'rgba(52,199,89,0.85)', marginTop: 6 }}>{profileMsg}</div>}
            <div style={{ ...note, marginTop: 6 }}>
              Saves SE number, club, usual pool, type, maturation and max HR{athleteId ? ' to ' + (athleteName || 'the athlete') + '’s record' : ' on this device'}, and makes {athleteName || 'them'} the athlete the coaching tools use. Times are saved on the Swimming Results tab.
            </div>
          </div>

          {/* Athlete JSON export / import — advanced only */}
          {advanced && (
            <div style={card}>
              <label style={lbl}>Athlete profile file (advanced)</label>
              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                <button onClick={handleExportJson} style={{ padding: '5px 14px', background: 'rgba(52,199,89,0.08)', border: '1px solid rgba(52,199,89,0.25)', borderRadius: 5, color: 'rgba(52,199,89,0.7)', cursor: 'pointer', fontFamily: 'monospace', fontSize: 9, fontWeight: 700 }}>EXPORT JSON</button>
                <button onClick={handleImportJson} style={{ padding: '5px 14px', background: 'rgba(48,176,199,0.08)', border: '1px solid rgba(48,176,199,0.25)', borderRadius: 5, color: 'rgba(48,176,199,0.6)', cursor: 'pointer', fontFamily: 'monospace', fontSize: 9, fontWeight: 700 }}>IMPORT JSON</button>
              </div>
              <textarea id="athlete-json-area" rows={4}
                placeholder="JSON appears here after export · paste here to import"
                onClick={e => e.target.select()}
                style={{ width: '100%', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)', borderRadius: 6, color: 'rgba(255,255,255,0.5)', fontFamily: 'monospace', fontSize: 9, padding: 8, resize: 'vertical', boxSizing: 'border-box', outline: 'none' }} />
            </div>
          )}
        </>)}

        {/* ── Tab: Swimming Results ─────────────────────────────────────── */}
        {tab === 'results' && (<>
          <div style={{ ...card, padding: 16 }}>
            <label style={lbl}>Import from SwimmingResults.org</label>
            <div style={{ ...note, fontSize: 10, color: 'rgba(255,255,255,0.55)', marginBottom: 8 }}>
              1. Open the swimmer's <a href={mSrUrl} target="_blank" rel="noreferrer" style={{ color: '#7fd8e8' }}>Individual Best Times page</a>{seNumber ? '' : ' (search by name or SE number)'} — or one event's page for every swim in that event.<br />
              2. Select the whole page (Ctrl+A), copy it (Ctrl+C) and paste it below.<br />
              3. Press Import, check the times, then Save times.
            </div>
            <textarea value={rawPaste} onChange={e => setRawPaste(e.target.value)}
              placeholder="Paste the SwimmingResults.org page here…"
              rows={5} style={{ width: '100%', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 6, color: 'rgba(255,255,255,0.7)', padding: '10px', fontFamily: 'monospace', fontSize: 11, outline: 'none', resize: 'vertical', boxSizing: 'border-box' }} />
            <button onClick={handleParse} disabled={!rawPaste.trim()} style={{ ...btn(TEAL), marginTop: 8, padding: '8px 18px', fontSize: 10, letterSpacing: '0.06em', opacity: rawPaste.trim() ? 1 : 0.4 }}>
              IMPORT
            </button>
          </div>

          {/* Times table */}
          {mTimesCount > 0 && (
            <div style={card}>
              <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.4)', letterSpacing: '0.08em', marginBottom: 8 }}>BEST TIMES — {mTimesCount} event{mTimesCount === 1 ? '' : 's'}</div>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                <thead>
                  <tr style={{ color: 'rgba(255,255,255,0.3)' }}>
                    {['Event','Time','Pool','LC equiv'].map(h => (
                      <th key={h} style={{ textAlign: h === 'Event' ? 'left' : 'right', padding: '4px 0', fontWeight: 400 }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {Object.values(athleteTimes)
                    .sort((a, b) => a.code.localeCompare(b.code) || a.dist - b.dist)
                    .map(t => (
                      <tr key={t.dist + '_' + t.code} style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                        <td style={{ padding: '5px 0', color: '#fff' }}>{t.dist}m {t.stroke}</td>
                        <td style={{ padding: '5px 0', textAlign: 'right', color: t.stale ? 'rgba(255,255,255,0.35)' : '#fff', fontWeight: 700 }}>
                          {t.display}{t.stale && <span style={{ marginLeft: 5, fontSize: 9, color: '#FF9500' }}>stale</span>}
                        </td>
                        <td style={{ padding: '5px 0', textAlign: 'right', color: t.pool === 'LC' ? 'rgba(48,176,199,0.8)' : 'rgba(255,204,0,0.8)' }}>{t.pool}</td>
                        <td style={{ padding: '5px 0', textAlign: 'right', color: 'rgba(255,255,255,0.3)', fontSize: 10 }}>{t.pool === 'SC' ? secToDisplay(t.lcEq) : '—'}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Manual time grid — tucked away; most people import */}
          <details style={card}>
            <summary style={{ ...lbl, marginBottom: 0, cursor: 'pointer' }}>Add or correct times by hand</summary>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6,1fr)', gap: 4, margin: '10px 0 8px' }}>
              <div />
              {mStrokeDefs.map(s => (
                <div key={s.code} style={{ fontSize: 9, color: 'rgba(255,255,255,0.35)', textAlign: 'center', fontFamily: 'monospace', letterSpacing: '0.06em', paddingBottom: 3, borderBottom: '1px solid rgba(255,255,255,0.06)' }}>{s.code}</div>
              ))}
              {mDistDefs.map(mDist => [
                <div key={'lbl-' + mDist} style={{ fontSize: 10, color: 'rgba(255,255,255,0.5)', fontFamily: 'monospace', textAlign: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700 }}>{mDist}m</div>,
                ...mStrokeDefs.map(mS => makeTimeCell(mDist + '_' + mS.code, mDist, mS.code, mS.name)),
              ])}
            </div>
            <div style={note}>Enter times as m:ss or ss.cc (long course). Typed times are saved as time trials.</div>
          </details>

          <div style={card}>
            <button onClick={handleSaveTimes} disabled={!mTimesCount && !officialRecords.length}
              style={{ ...btn(GREEN), opacity: mTimesCount || officialRecords.length ? 1 : 0.4 }}>
              SAVE TIMES{officialRecords.length ? ' (' + officialRecords.length + ' official)' : ''}
            </button>
            {dbMsg && <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.65)', marginTop: 6 }}>{dbMsg}</div>}
            <div style={{ ...note, marginTop: 6 }}>
              {athleteId
                ? 'Saves the times to ' + (athleteName || 'the athlete') + '’s log — imported times as official meets, typed times as time trials. Saving twice won’t duplicate them.'
                : 'Keeps the times on this device. Load the athlete from the Desktop to save them to their log.'}
            </div>
          </div>

          {/* Parse log */}
          {parseLog.length > 0 && (
            <details style={{ background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.06)', borderRadius: 8, padding: 12, marginBottom: 12 }}>
              <summary style={{ fontSize: 9, color: 'rgba(255,255,255,0.3)', letterSpacing: '0.08em', cursor: 'pointer' }}>IMPORT DETAILS</summary>
              {parseLog.map((l, i) => <div key={i} style={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', lineHeight: 1.6 }}>{l}</div>)}
            </details>
          )}
        </>)}

        {/* ── Tab: Test sets ────────────────────────────────────────────── */}
        {tab === 'tests' && (<>
          <div style={{ ...card, padding: 16 }}>
            <label style={lbl}>Test sets</label>
            <div style={{ ...note, fontSize: 10, marginBottom: 10 }}>
              Pick a standard test set, time it in Poolside, and see {athleteName || 'the swimmer'}’s results over time.
            </div>
            {athleteId
              ? <button onClick={() => navigate('/test-sets', { state: { athleteId, name: athleteName } })} style={btn(TEAL)}>OPEN TEST SETS FOR {(athleteName || 'ATHLETE').toUpperCase()}</button>
              : <div style={{ fontSize: 10, color: 'rgba(255,204,0,0.7)' }}>Load a swimmer from the Desktop to run test sets for them.</div>}
          </div>

          {/* Poolside timing */}
          <div style={card}>
            <label style={lbl}>Poolside timing</label>
            <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
              <button onClick={openPoolside} disabled={!athleteName}
                style={{ ...btn(TEAL), padding: '6px 14px', fontSize: 10, letterSpacing: '0.04em', color: athleteName ? '#30B0C7' : 'rgba(255,255,255,0.25)', cursor: athleteName ? 'pointer' : 'default' }}>
                OPEN POOLSIDE{athleteName ? ' FOR ' + athleteName.toUpperCase() : ''}
              </button>
              {!athleteId && athleteName && <span style={{ fontSize: 9, color: 'rgba(255,204,0,0.7)', alignSelf: 'center' }}>not a loaded athlete — results can't be saved to a log</span>}
            </div>
            <div style={{ ...note, marginBottom: 8 }}>
              Time the swim in Poolside, then paste its SwimZone export below to save the swims (or a test) to {athleteName || 'this athlete'}’s records.
            </div>
            <textarea id="poolside-json-area" rows={3}
              placeholder="Paste a Poolside SwimZone export here"
              style={{ width: '100%', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)', borderRadius: 6, color: 'rgba(255,255,255,0.5)', fontFamily: 'monospace', fontSize: 9, padding: 8, resize: 'vertical', boxSizing: 'border-box', outline: 'none' }} />
            <button onClick={handlePoolsideImport} style={{ ...btn(GREEN), marginTop: 8 }}>
              SAVE POOLSIDE RESULTS
            </button>
            {poolsideMsg && <div style={{ marginTop: 8, fontSize: 10, color: 'rgba(255,255,255,0.6)' }}>{poolsideMsg}</div>}
          </div>
        </>)}

      </div>
    </div>
  );
}
