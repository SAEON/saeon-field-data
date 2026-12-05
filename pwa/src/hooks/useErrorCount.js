// Number of items in the Errors tab for the chosen stream: files that failed to read, plus stations whose rainfall calculation failed.
// Re-checked whenever `refreshKey` changes (e.g. on switching tabs, after a file is fixed or deleted) and on reconnect.
import { useState, useEffect, useCallback } from 'react';
import { getFilesWithErrors } from '../services/api.js';
import { groupErrors } from '../utils/errorItems.js';
import { useStream } from '../stream/StreamContext.jsx';
import { useOnReconnect } from './useOnReconnect.js';

export function useErrorCount(refreshKey) {
  const { family } = useStream();
  const [count, setCount] = useState(0);
  const load = useCallback(() => {
    getFilesWithErrors()
      .then(all => setCount(groupErrors((all || []).filter(f => !family || !f.data_family || f.data_family === family)).length))
      .catch(() => {});
  }, [family]);
  useEffect(() => { load(); }, [load, refreshKey]);
  useOnReconnect(load);
  return count;
}
