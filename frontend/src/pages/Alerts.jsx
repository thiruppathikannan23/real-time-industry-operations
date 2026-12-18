import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

export default function Alerts({ onNotify, onRefreshAlerts }) {
  const [filter, setFilter] = useState('ACTIVE');
  const loadAlerts = useCallback(() => api.get('/alerts'), []);
  const { data, loading, reload } = usePolling(loadAlerts, 5000);
  const alerts = useMemo(() => data || [], [data]);

  const filtered = useMemo(() => {
    if (filter === 'ALL') return alerts;
    return alerts.filter((a) => a.status === filter);
  }, [alerts, filter]);

  async function handleResolve(alert) {
    try {
      await api.patch(`/alerts/${alert.id}/resolve`);
      onNotify('success', `Resolved alert #${alert.id}`);
      await reload();
      if (onRefreshAlerts) onRefreshAlerts();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  return (
    <div className="page-stack">
      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>Low-Stock & Operations Alerts</h2>
            <p className="muted">Automatically created when inventory reaches or drops below threshold</p>
          </div>
          <div className="pill-tabs">
            {[
              { id: 'ACTIVE', label: 'Active' },
              { id: 'RESOLVED', label: 'Resolved' },
              { id: 'ALL', label: 'All' },
            ].map((tab) => (
              <button
                key={tab.id}
                className={`pill-tab ${filter === tab.id ? 'active' : ''}`}
                onClick={() => setFilter(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {loading && !data ? (
          <div className="state-box">Loading alerts...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Severity</th>
                  <th>Status</th>
                  <th>Product</th>
                  <th>Message</th>
                  <th>Created</th>
                  <th>Resolved</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((a) => (
                  <tr key={a.id} className={a.status === 'ACTIVE' ? 'row-low-stock' : ''}>
                    <td>
                      <span
                        className={`badge ${
                          a.severity === 'CRITICAL' ? 'badge-danger' : 'badge-warning'
                        }`}
                      >
                        {a.severity}
                      </span>
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          a.status === 'ACTIVE' ? 'badge-danger' : 'badge-ok'
                        }`}
                      >
                        {a.status}
                      </span>
                    </td>
                    <td>
                      <div className="cell-strong">{a.product_name || '—'}</div>
                      <div className="cell-sub">{a.product_sku || ''}</div>
                    </td>
                    <td>{a.message}</td>
                    <td className="mono small-muted">{a.created_at}</td>
                    <td className="mono small-muted">{a.resolved_at || '—'}</td>
                    <td>
                      {a.status === 'ACTIVE' ? (
                        <button
                          className="btn btn-sm btn-secondary"
                          onClick={() => handleResolve(a)}
                        >
                          Resolve
                        </button>
                      ) : (
                        <span className="muted">Resolved</span>
                      )}
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={7} className="state-box">
                      No {filter === 'ALL' ? '' : filter.toLowerCase()} alerts found.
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
