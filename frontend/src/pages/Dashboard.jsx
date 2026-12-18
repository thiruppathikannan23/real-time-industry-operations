import { useCallback } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const PIE_COLORS = ['#16a34a', '#d97706', '#dc2626'];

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
  const stockByCategory = d.stockByCategory || [];
  const transactionsByDay = (d.transactionsByDay || []).map((row) => ({
    ...row,
    shortDate: row.date.slice(5),
  }));
  const att = d.attendanceToday || { present: 0, late: 0, absent: 0 };
  const attendancePieData = [
    { name: 'Present', value: att.present },
    { name: 'Late', value: att.late },
    { name: 'Absent', value: att.absent },
  ].filter((item) => item.value > 0);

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

      <div className="charts-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Stock by Category</h2>
              <p className="muted">Units distributed across categories</p>
            </div>
          </div>
          {stockByCategory.length ? (
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={stockByCategory} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="category" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} />
                <Tooltip />
                <Bar dataKey="quantity" name="Units" fill="#2563eb" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="state-box">No category stock data yet.</div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Stock In vs Out (7 Days)</h2>
              <p className="muted">Daily inbound and outbound unit volume</p>
            </div>
          </div>
          {transactionsByDay.length ? (
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={transactionsByDay} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="shortDate" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} />
                <Tooltip />
                <Legend />
                <Bar dataKey="in" name="Stock In" fill="#16a34a" radius={[4, 4, 0, 0]} />
                <Bar dataKey="out" name="Stock Out" fill="#dc2626" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="state-box">No transaction history in the last 7 days.</div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Attendance Today</h2>
              <p className="muted">Live shift attendance breakdown</p>
            </div>
          </div>
          {attendancePieData.length ? (
            <ResponsiveContainer width="100%" height={260}>
              <PieChart>
                <Pie
                  data={attendancePieData}
                  dataKey="value"
                  nameKey="name"
                  cx="50%"
                  cy="50%"
                  outerRadius={82}
                  label
                >
                  {attendancePieData.map((entry, idx) => (
                    <Cell
                      key={entry.name}
                      fill={PIE_COLORS[idx % PIE_COLORS.length]}
                    />
                  ))}
                </Pie>
                <Tooltip />
                <Legend />
              </PieChart>
            </ResponsiveContainer>
          ) : (
            <div className="state-box">No attendance marked today yet.</div>
          )}
        </section>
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
