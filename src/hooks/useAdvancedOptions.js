// src/hooks/useAdvancedOptions.js
// "Advanced options" (My account): shows the coach tools — Training Classifier, Set Builder and the
// Groups card — on the Desktop. Off by default so new people see a simple start screen.
// Saved on this device (like light/dark screens); every open page updates when it changes.
//
//   const [advanced, setAdvanced] = useAdvancedOptions();
import { useCallback, useEffect, useState } from 'react';
import { storage, KEYS } from '../lib/storage.js';

const CHANGED = 'swimzone-advanced-changed';

export function loadAdvanced() {
  return storage.get(KEYS.ADVANCED) === true;
}

export function saveAdvanced(pOn) {
  storage.set(KEYS.ADVANCED, !!pOn);
  try { window.dispatchEvent(new Event(CHANGED)); } catch { /* ignore */ }
}

export function useAdvancedOptions() {
  const [on, setOn] = useState(loadAdvanced);
  useEffect(() => {
    const mSync = () => setOn(loadAdvanced());
    window.addEventListener(CHANGED, mSync);
    window.addEventListener('storage', mSync);   // another tab changed it
    return () => { window.removeEventListener(CHANGED, mSync); window.removeEventListener('storage', mSync); };
  }, []);
  const set = useCallback((pOn) => { saveAdvanced(pOn); setOn(!!pOn); }, []);
  return [on, set];
}
