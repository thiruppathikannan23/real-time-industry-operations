import { useCallback } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

function formatINR(value) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(Number(value || 0));
}

export default function Dashboard({ onNavigate, onNotify, onRefreshAlerts }) {
  const loadDashboard = useCallback(() => api.get('/dashboard'), []);
  const { data, loading, error, reload } = usePolling(loadDashboard, 5000);

  async function handleResolveAlert(id) {
    try {
      await api.patch(`/alerts/${id}/resolve`);
      onNotify('success', `Alert #${id} resolved`);
      await reload();
      if (onRefreshAlerts) onRefreshAlerts();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  if (loading && !data) {
    return <div className="panel state-box">Loading dashboard metrics...</div>;
  }

  if (error && !data) {
    return <div className="panel state-box error-text">Error: {error}</div>;
  }

  const d = data || {};

  return (
    <div className="page-stack">
      <div className="kpi-grid">
        <div className="kpi-card" onClick={() => onNavigate('inventory')}>
          <span className="kpi-label">Total Products</span>
          <strong className="kpi-value">{d.totalProducts ?? 0}</strong>
          <span className="kpi-sub">Active SKUs</span>
        </div>

        <div className="kpi-card" onClick={() => onNavigate('inventory')}>
          <span className="kpi-label">Stock Units</span>
          <strong className="kpi-value">{d.totalStockUnits ?? 0}</strong>
          <span className="kpi-sub">Total warehouse units</span>
        </div>

        <div className="kpi-card" onClick={() => onNavigate('inventory')}>
          <span className="kpi-label">Inventory Value</span>
          <strong className="kpi-value">{formatINR(d.inventoryValue)}</strong>
          <span className="kpi-sub">Current valuation</span>
        </div>

        <div
          className={`kpi-card ${(d.lowStockCount || 0) > 0 ? 'kpi-alert' : ''}`}
          onClick={() => onNavigate('inventory')}
        >
          <span className="kpi-label">Low Stock Items</span>
          <strong className="kpi-value">{d.lowStockCount ?? 0}</strong>
          <span className="kpi-sub">At or below threshold</span>
        </div>

        <div
          className={`kpi-card ${(d.activeAlerts || 0) > 0 ? 'kpi-alert' : ''}`}
          onClick={() => onNavigate('alerts')}
        >
          <span className="kpi-label">Active Alerts</span>
          <strong className="kpi-value">{d.activeAlerts ?? 0}</strong>
          <span className="kpi-sub">Requires attention</span>
        </div>

        <div className="kpi-card" onClick={() => onNavigate('crm')}>
          <span className="kpi-label">Customers</span>
          <strong className="kpi-value">{d.totalCustomers ?? 0}</strong>
          <span className="kpi-sub">CRM directory</span>
        </div>

        <div className="kpi-card" onClick={() => onNavigate('attendance')}>
          <span className="kpi-label">Present Today</span>
          <strong className="kpi-value">
            {d.presentToday ?? 0} / {d.totalEmployees ?? 0}
          </strong>
          <span className="kpi-sub">Present + Late today</span>
        </div>

        <div className="kpi-card" onClick={() => onNavigate('supply')}>
          <span className="kpi-label">Pending Shipments</span>
          <strong className="kpi-value">{d.pendingShipments ?? 0}</strong>
          <span className="kpi-sub">Ordered / In Transit</span>
        </div>
      </div>

      <div className="two-col-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Recent Transactions</h2>
              <p className="muted">Latest 5 stock movements</p>
            </div>
            <button className="btn btn-link" onClick={() => onNavigate('inventory')}>
              View Inventory
            </button>
          </div>
          {d.recentTransactions?.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Product</th>
                    <th>Qty</th>
                    <th>Balance</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {d.recentTransactions.map((tx) => (
                    <tr key={tx.id}>
                      <td>
                        <span className={`badge ${tx.type === 'IN' ? 'badge-ok' : 'badge-danger'}`}>
                          {tx.type}
                        </span>
                      </td>
                      <td>
                        <div className="cell-strong">{tx.product_name}</div>
                        <div className="cell-sub">{tx.product_sku}</div>
                      </td>
                      <td className="mono">{tx.type === 'IN' ? `+${tx.quantity}` : `-${tx.quantity}`}</td>
                      <td className="mono">{tx.balance_after}</td>
                      <td className="muted">{tx.note || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="state-box">No transactions recorded yet.</div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Active Alerts</h2>
              <p className="muted">Latest unresolved low-stock warnings</p>
            </div>
            <button className="btn btn-link" onClick={() => onNavigate('alerts')}>
              View All Alerts
            </button>
          </div>
          {d.recentAlerts?.length ? (
            <div className="list-stack">
              {d.recentAlerts.map((alert) => (
                <div key={alert.id} className="alert-item">
                  <div>
                    <div className="alert-top">
                      <span
                        className={`badge ${
                          alert.severity === 'CRITICAL' ? 'badge-danger' : 'badge-warning'
                        }`}
                      >
                        {alert.severity}
                      </span>
                      <span className="mono small-muted">{alert.product_sku}</span>
                    </div>
                    <p>{alert.message}</p>
                  </div>
                  <button
                    className="btn btn-sm btn-secondary"
                    onClick={() => handleResolveAlert(alert.id)}
                  >
                    Resolve
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="state-box">All stock levels are healthy. No active alerts.</div>
          )}
        </section>
      </div>
    </div>
  );
}
