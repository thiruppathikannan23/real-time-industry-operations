import { useCallback, useEffect, useState } from 'react';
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

const PIE_COLORS = ['#3FB874', '#E9C22E', '#C564C4'];

const HERO_MODES = [
  {
    verb: 'Monitor',
    bgClass: 'hero-bg-lemon',
    tint: '#E9C22E',
    caption: 'Live plant inventory, atomic stock ledgers, and threshold alerts in one calm view.',
  },
  {
    verb: 'Track',
    bgClass: 'hero-bg-peach',
    tint: '#F2772F',
    caption: 'Real-time SKU balances, instant low-stock warnings, and audited stock movements.',
  },
  {
    verb: 'Supply',
    bgClass: 'hero-bg-sage',
    tint: '#3FB874',
    caption: 'Inbound supplier shipments that automatically replenish warehouse stock on delivery.',
  },
  {
    verb: 'Manage',
    bgClass: 'hero-bg-rose',
    tint: '#C564C4',
    caption: 'Shift attendance, CRM pipelines, and cross-module activity synced every 5 seconds.',
  },
];

function formatINR(value) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(Number(value || 0));
}

function ModeGlyph({ index, tint }) {
  return (
    <svg
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke={tint}
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {index === 0 && (
        <>
          <rect x="3" y="4" width="18" height="14" rx="3" />
          <path d="M7 13l3-3 3 2 4-4" />
        </>
      )}
      {index === 1 && (
        <>
          <path d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4Z" />
        </>
      )}
      {index === 2 && (
        <>
          <path d="M3 7h13l4 4v6H3Z" />
          <circle cx="7.5" cy="17.5" r="2" />
          <circle cx="16.5" cy="17.5" r="2" />
        </>
      )}
      {index === 3 && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
        </>
      )}
    </svg>
  );
}

export default function Dashboard({ onNavigate, onNotify, onRefreshAlerts }) {
  const loadDashboard = useCallback(() => api.get('/dashboard'), []);
  const { data, loading, error, reload } = usePolling(loadDashboard, 5000);
  const [modeIdx, setModeIdx] = useState(0);

  useEffect(() => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return undefined;

    const timer = setInterval(() => {
      if (!document.hidden) {
        setModeIdx((prev) => (prev + 1) % HERO_MODES.length);
      }
    }, 2800);
    return () => clearInterval(timer);
  }, []);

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

  if (d.role === 'employee') {
    const emp = d.employeeProfile;
    const todayAtt = d.myAttendanceToday;
    const monthly = d.myMonthlySummary || {};
    const recent = d.myRecentAttendance || [];

    return (
      <div className="page-stack">
        <section className="hero-frame">
          <div className="hero-bg-layer hero-bg-sage" style={{ opacity: 1 }} />
          <div className="hero-grain" aria-hidden="true" />
          <div className="hero-body">
            <h2 className="hero-headline">
              <span>Welcome, {emp ? emp.name : 'Employee'}</span>
            </h2>
            <div className="hero-sub-row">
              <div className="hero-actions">
                <button
                  className="btn-outline-ink"
                  onClick={() => onNavigate('face-attendance')}
                >
                  Open Face Attendance
                </button>
                <button
                  className="btn-outline-ink"
                  onClick={() => onNavigate('monthly-reports')}
                >
                  View Monthly Report
                </button>
              </div>
              <p className="hero-caption">
                {emp
                  ? `${emp.employee_code} · ${emp.department || 'Operations'} · ${emp.role || 'Staff'}`
                  : 'Employee self-service attendance portal'}
              </p>
            </div>
          </div>
        </section>

        <div className="kpi-grid">
          <div className="kpi-card" onClick={() => onNavigate('face-attendance')}>
            <span className="kpi-label">Today’s Status</span>
            <strong className="kpi-value">{todayAtt?.status || 'Not Checked In'}</strong>
            <span className="kpi-sub">
              {todayAtt?.check_in
                ? `In ${todayAtt.check_in}${todayAtt.check_out ? ` · Out ${todayAtt.check_out}` : ''}`
                : 'Use Face Attendance to check in'}
            </span>
          </div>

          <div className="kpi-card">
            <span className="kpi-label">Face Biometric</span>
            <strong className="kpi-value">
              {emp?.face_registered ? 'Registered' : 'Pending'}
            </strong>
            <span className="kpi-sub">
              {emp?.face_registered
                ? 'Ready for touchless check-in'
                : 'Ask Admin to register your face'}
            </span>
          </div>

          <div className="kpi-card" onClick={() => onNavigate('monthly-reports')}>
            <span className="kpi-label">Month Attendance %</span>
            <strong className="kpi-value">{monthly.attendancePercentage ?? 0}%</strong>
            <span className="kpi-sub">
              {monthly.presentDays ?? 0} Present · {monthly.lateArrivals ?? 0} Late
            </span>
          </div>

          <div className="kpi-card" onClick={() => onNavigate('monthly-reports')}>
            <span className="kpi-label">Working Days</span>
            <strong className="kpi-value">{monthly.totalWorkingDays ?? 0}</strong>
            <span className="kpi-sub">Excludes holidays & weekly off</span>
          </div>
        </div>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>My Recent Attendance</h2>
              <p className="muted">Latest check-in & check-out history</p>
            </div>
            <button
              className="btn btn-link"
              onClick={() => onNavigate('monthly-reports')}
            >
              Full Monthly Report
            </button>
          </div>
          {recent.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Status</th>
                    <th>Check-In</th>
                    <th>Check-Out</th>
                    <th>Duration</th>
                    <th>Method</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.map((rec) => (
                    <tr key={rec.id}>
                      <td className="mono">{rec.date}</td>
                      <td>
                        <span
                          className={`badge ${
                            rec.status === 'Present'
                              ? 'badge-ok'
                              : rec.status === 'Late'
                                ? 'badge-warning'
                                : 'badge-danger'
                          }`}
                        >
                          {rec.status}
                        </span>
                      </td>
                      <td className="mono">{rec.check_in || '—'}</td>
                      <td className="mono">{rec.check_out || '—'}</td>
                      <td className="mono">
                        {rec.working_minutes ? `${rec.working_minutes} min` : '—'}
                      </td>
                      <td>
                        <span className="badge badge-neutral">
                          {rec.verification_method || 'manual'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="state-box">No attendance records found this month yet.</div>
          )}
        </section>
      </div>
    );
  }

  const activeMode = HERO_MODES[modeIdx];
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
      <section className="hero-frame">
        {HERO_MODES.map((m, idx) => (
          <div
            key={m.verb}
            className={`hero-bg-layer ${m.bgClass}`}
            style={{ opacity: idx === modeIdx ? 1 : 0 }}
          />
        ))}
        <div className="hero-grain" aria-hidden="true" />

        <div className="hero-body">
          <h2 className="hero-headline">
            <span className="hero-verb-row">
              <span className="hero-orb">
                <ModeGlyph index={modeIdx} tint={activeMode.tint} />
              </span>
              <span>{activeMode.verb}</span>
            </span>
            <br />
            <span>in real time</span>
          </h2>

          <div className="hero-sub-row">
            <div className="hero-actions">
              <button
                className="btn-outline-ink"
                onClick={() => onNavigate('inventory')}
              >
                Open Inventory
              </button>
              <button
                className="btn-outline-ink"
                onClick={() => onNavigate('supply')}
              >
                Inspect Shipments
              </button>
            </div>
            <p className="hero-caption">{activeMode.caption}</p>
          </div>
        </div>

        <div className="hero-notch-wrap">
          <svg
            className="hero-notch-svg"
            viewBox="0 0 1440 62"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path
              d="M0 62 H1062 C1092 62 1098 54 1116 34 C1138 9 1146 1 1178 1 H1440 V62 Z"
              fill="#FBF6EF"
            />
          </svg>
          <span className="hero-notch-hint">↓ Live operational metrics</span>
        </div>

        <div className="hero-strip">
          <div className="strip-lead">
            Nothing great is
            <br />
            built alone
          </div>

          <div className="strip-stats">
            <div className="strip-stat" onClick={() => onNavigate('inventory')}>
              <strong>{d.totalStockUnits ?? 0}</strong>
              <span>Stock units tracked</span>
            </div>
            <div className="strip-stat" onClick={() => onNavigate('inventory')}>
              <strong>{formatINR(d.inventoryValue)}</strong>
              <span>Warehouse valuation</span>
            </div>
            <div
              className={`strip-stat ${(d.activeAlerts || 0) > 0 ? 'stat-alert' : ''}`}
              onClick={() => onNavigate('alerts')}
            >
              <strong>{d.activeAlerts ?? 0}</strong>
              <span>Active alerts</span>
            </div>
            <div className="strip-stat" onClick={() => onNavigate('attendance')}>
              <strong>
                {d.presentToday ?? 0}/{d.totalEmployees ?? 0}
              </strong>
              <span>Staff on shift today</span>
            </div>
          </div>

          <svg
            width="42"
            height="42"
            viewBox="0 0 40 40"
            fill="none"
            stroke="#0D0D0C"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M10 34h20" />
            <path d="M20 34V16" />
            <path d="M20 22c-6 0-10-4-10-10 6 0 10 4 10 10Z" />
            <path d="M20 18c6 0 10-4 10-10-6 0-10 4-10 10Z" />
          </svg>
        </div>
      </section>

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
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(13,13,12,0.1)" />
                <XAxis dataKey="category" tick={{ fontSize: 12, fill: '#0D0D0C' }} />
                <YAxis tick={{ fontSize: 12, fill: '#0D0D0C' }} />
                <Tooltip />
                <Bar dataKey="quantity" name="Units" fill="#F2772F" radius={[6, 6, 0, 0]} />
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
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(13,13,12,0.1)" />
                <XAxis dataKey="shortDate" tick={{ fontSize: 12, fill: '#0D0D0C' }} />
                <YAxis tick={{ fontSize: 12, fill: '#0D0D0C' }} />
                <Tooltip />
                <Legend />
                <Bar dataKey="in" name="Stock In" fill="#3FB874" radius={[6, 6, 0, 0]} />
                <Bar dataKey="out" name="Stock Out" fill="#0D0D0C" radius={[6, 6, 0, 0]} />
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
