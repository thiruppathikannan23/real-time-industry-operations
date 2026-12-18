import { useCallback, useEffect, useRef, useState } from 'react';

export function usePolling(loadFn, intervalMs = 5000) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const loadRef = useRef(loadFn);

  useEffect(() => {
    loadRef.current = loadFn;
  }, [loadFn]);

  const reload = useCallback(async () => {
    try {
      const result = await loadRef.current();
      setData(result);
      setError(null);
    } catch (err) {
      setError(err.message || 'Failed to load data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;

    async function run() {
      try {
        const result = await loadRef.current();
        if (!active) return;
        setData(result);
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(err.message || 'Failed to load data');
      } finally {
        if (active) setLoading(false);
      }
    }

    run();
    const timer = setInterval(run, intervalMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [intervalMs]);

  return { data, loading, error, reload };
}
