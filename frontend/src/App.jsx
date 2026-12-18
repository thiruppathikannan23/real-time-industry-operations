import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { usePolling } from './hooks/usePolling';
import Dashboard from './pages/Dashboard';
import Inventory from './pages/Inventory';
import CRM from './pages/CRM';
import Attendance from './pages/Attendance';
import SupplyChain from './pages/SupplyChain';
import Alerts from './pages/Alerts';
import Activity from './pages/Activity';
import './App.css';

const NAV_ITEMS = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'inventory', label: 'Inventory' },
  { id: 'crm', label: 'CRM' },
  { id: 'attendance', label: 'Attendance' },
  { id: 'supply', label: 'Supply Chain' },
  { id: 'alerts', label: 'Alerts' },
  { id: 'activity', label: 'Activity History' },
];

export default function App() {
  const [page, setPage] = useState('dashboard');
  const [toast, setToast] = useState(null);

  const loadActiveAlerts = useCallback(() => api.get('/alerts?status=ACTIVE'), []);
  const {
    data: activeAlerts,
    error: pollError,
    reload: reloadAlerts,
  } = usePolling(loadActiveAlerts, 5000);

  const notify = useCallback((type, message) => {
    setToast({ type, message, id: Date.now() });
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const activeCount = Array.isArray(activeAlerts) ? activeAlerts.length : 0;

  return (
    <div className="vela-shell">
      <header className="vela-nav">
        <div className="vela-brand" onClick={() => setPage('dashboard')}>
          <span className="vela-dot" aria-hidden="true" />
          <span className="vela-wordmark">opscore</span>
          <span className="vela-brand-tag">Industry Operations</span>
        </div>

        <nav className="vela-nav-links" aria-label="Main navigation">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              className={`vela-nav-btn ${page === item.id ? 'active' : ''}`}
              onClick={() => setPage(item.id)}
            >
              <span>{item.label}</span>
              {item.id === 'alerts' && activeCount > 0 && (
                <span className="nav-count">{activeCount}</span>
              )}
            </button>
          ))}
        </nav>

        <div className="vela-nav-right">
          <div className="live-pill">
            <span className={`live-dot ${pollError ? 'offline' : ''}`} />
            <span>{pollError ? 'Offline' : 'Live · Auto-refresh 5s'}</span>
          </div>
          <button
            className={`btn-outline-ink ${activeCount > 0 ? 'filled' : ''}`}
            onClick={() => setPage('alerts')}
            title="View Active Alerts"
          >
            <span>Alerts</span>
            <span className="bell-count">{activeCount}</span>
          </button>
        </div>
      </header>

      {toast && (
        <div className={`toast toast-${toast.type}`}>
          <span>{toast.message}</span>
          <button className="btn-close" onClick={() => setToast(null)}>
            ×
          </button>
        </div>
      )}

      <main className="main-content">
        {page === 'dashboard' && (
          <Dashboard
            onNavigate={setPage}
            onNotify={notify}
            onRefreshAlerts={reloadAlerts}
          />
        )}
        {page === 'inventory' && (
          <Inventory onNotify={notify} onRefreshAlerts={reloadAlerts} />
        )}
        {page === 'crm' && <CRM onNotify={notify} />}
        {page === 'attendance' && <Attendance onNotify={notify} />}
        {page === 'supply' && (
          <SupplyChain onNotify={notify} onRefreshAlerts={reloadAlerts} />
        )}
        {page === 'alerts' && (
          <Alerts onNotify={notify} onRefreshAlerts={reloadAlerts} />
        )}
        {page === 'activity' && <Activity />}
      </main>
    </div>
  );
}
