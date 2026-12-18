import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

export default function Activity() {
  const [moduleFilter, setModuleFilter] = useState('ALL');
  const loadActivity = useCallback(() => api.get('/activity'), []);
  const { data, loading } = usePolling(loadActivity, 5000);
  const rows = useMemo(() => data || [], [data]);

  const modules = useMemo(() => {
    const set = new Set(rows.map((r) => r.module).filter(Boolean));
    return ['ALL', ...Array.from(set).sort()];
  }, [rows]);

  const filtered = useMemo(() => {
    if (moduleFilter === 'ALL') return rows;
    return rows.filter((r) => r.module === moduleFilter);
  }, [rows, moduleFilter]);

  return (
    <div className="page-stack">
      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>Activity History</h2>
            <p className="muted">Real-time audit log across all operations modules</p>
          </div>
          <select
            className="input select-auto"
            value={moduleFilter}
            onChange={(e) => setModuleFilter(e.target.value)}
          >
            {modules.map((mod) => (
              <option key={mod} value={mod}>
                {mod === 'ALL' ? 'All Modules' : mod}
              </option>
            ))}
          </select>
        </div>

        {loading && !data ? (
          <div className="state-box">Loading activity history...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Module</th>
                  <th>Action</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((entry) => (
                  <tr key={entry.id}>
                    <td className="mono small-muted">{entry.created_at}</td>
                    <td>
                      <span className="badge badge-neutral">{entry.module}</span>
                    </td>
                    <td className="mono">{entry.action}</td>
                    <td>{entry.details}</td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={4} className="state-box">
                      No activity recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
