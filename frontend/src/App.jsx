import { useCallback, useEffect, useState } from 'react';
import { api, clearStoredToken, getStoredToken } from './api';
import { usePolling } from './hooks/usePolling';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Inventory from './pages/Inventory';
import CRM from './pages/CRM';
import Employees from './pages/Employees';
import FaceAttendance from './pages/FaceAttendance';
import MonthlyReports from './pages/MonthlyReports';
import SupplyChain from './pages/SupplyChain';
import Alerts from './pages/Alerts';
import Settings from './pages/Settings';
import './App.css';

const ALL_NAV_ITEMS = [
  { id: 'dashboard', label: 'Overview', roles: ['admin', 'employee'] },
  { id: 'inventory', label: 'Inventory', roles: ['admin'] },
  { id: 'crm', label: 'Customers', roles: ['admin'] },
  { id: 'employees', label: 'Employees', roles: ['admin'] },
  { id: 'face-attendance', label: 'Face Attendance', roles: ['admin', 'employee'] },
  { id: 'monthly-reports', label: 'Monthly Reports', roles: ['admin', 'employee'] },
  { id: 'supply', label: 'Supply Chain', roles: ['admin'] },
  { id: 'alerts', label: 'Alerts', roles: ['admin'] },
  { id: 'settings', label: 'Settings', roles: ['admin'] },
];

export default function App() {
  const [user, setUser] = useState(null);
  const [authChecking, setAuthChecking] = useState(() => Boolean(getStoredToken()));
  const [page, setPage] = useState('dashboard');
  const [toast, setToast] = useState(null);

  const notify = useCallback((type, message) => {
    setToast({ type, message, id: Date.now() });
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const token = getStoredToken();
    if (!token) return undefined;
    let active = true;
    api
      .get('/auth/me')
      .then((res) => {
        if (active && res.user) {
          setUser(res.user);
        }
      })
      .catch(() => {
        clearStoredToken();
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) setAuthChecking(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    function handleUnauthorized() {
      clearStoredToken();
      setUser(null);
      setPage('login');
    }
    window.addEventListener('industrix:unauthorized', handleUnauthorized);
    return () => window.removeEventListener('industrix:unauthorized', handleUnauthorized);
  }, []);

  const loadActiveAlerts = useCallback(() => {
    if (!user) return Promise.resolve([]);
    return api.get('/alerts?status=ACTIVE');
  }, [user]);

  const {
    data: activeAlerts,
    error: pollError,
    reload: reloadAlerts,
  } = usePolling(loadActiveAlerts, 5000);

  function handleLoginSuccess(loggedInUser) {
    setUser(loggedInUser);
    setPage('dashboard');
    notify('success', `Welcome back, ${loggedInUser.name}`);
  }

  async function handleLogout() {
    try {
      await api.post('/auth/logout', {});
    } catch {
      // ignore if token already expired
    }
    clearStoredToken();
    setUser(null);
    setPage('login');
    notify('success', 'Signed out successfully');
  }

  function navigateTo(targetId) {
    const resolvedId = targetId === 'attendance' ? 'face-attendance' : targetId;
    if (!user) {
      setPage('login');
      return;
    }
    const item = ALL_NAV_ITEMS.find((n) => n.id === resolvedId);
    if (item && !item.roles.includes(user.role)) {
      notify('error', 'You do not have permission to access that section.');
      return;
    }
    setPage(resolvedId);
  }

  if (authChecking) {
    return (
      <div className="vela-shell">
        <div className="main-content">
          <div className="panel state-box">Verifying session...</div>
        </div>
      </div>
    );
  }

  if (!user) {
    return <Login onLoginSuccess={handleLoginSuccess} />;
  }

  const visibleNav = ALL_NAV_ITEMS.filter((item) => item.roles.includes(user.role));
  const activePage = visibleNav.some((n) => n.id === page) ? page : 'dashboard';
  const activeCount = Array.isArray(activeAlerts) ? activeAlerts.length : 0;

  return (
    <div className="vela-shell">
      <header className="vela-nav">
        <div className="vela-brand" onClick={() => navigateTo('dashboard')}>
          <span className="vela-dot" aria-hidden="true" />
          <span className="vela-wordmark">industrix</span>
          <span className="vela-brand-tag">Industry Operations</span>
        </div>

        <nav className="vela-nav-links" aria-label="Main navigation">
          {visibleNav.map((item) => (
            <button
              key={item.id}
              className={`vela-nav-btn ${activePage === item.id ? 'active' : ''}`}
              onClick={() => navigateTo(item.id)}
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
            <span>{pollError ? 'Offline' : 'Live · 5s'}</span>
          </div>

          {user.role === 'admin' && (
            <button
              className={`btn-outline-ink ${activeCount > 0 ? 'filled' : ''}`}
              onClick={() => navigateTo('alerts')}
              title="View Active Alerts"
            >
              <span>Alerts</span>
              <span className="bell-count">{activeCount}</span>
            </button>
          )}

          <div className="user-chip">
            <span className="user-chip-name">{user.name}</span>
            <span className="badge badge-neutral">
              {user.role === 'admin' ? 'Admin' : 'Employee'}
            </span>
          </div>

          <button className="btn-outline-ink" onClick={handleLogout}>
            Logout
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
        {activePage === 'dashboard' && (
          <Dashboard
            onNavigate={navigateTo}
            onNotify={notify}
            onRefreshAlerts={reloadAlerts}
          />
        )}
        {activePage === 'inventory' && user.role === 'admin' && (
          <Inventory onNotify={notify} onRefreshAlerts={reloadAlerts} />
        )}
        {activePage === 'crm' && user.role === 'admin' && (
          <CRM onNotify={notify} />
        )}
        {activePage === 'employees' && user.role === 'admin' && (
          <Employees
            onNotify={notify}
            onOpenFaceAttendance={() => navigateTo('face-attendance')}
          />
        )}
        {activePage === 'face-attendance' && (
          <FaceAttendance user={user} onNotify={notify} />
        )}
        {activePage === 'monthly-reports' && (
          <MonthlyReports user={user} onNotify={notify} />
        )}
        {activePage === 'supply' && user.role === 'admin' && (
          <SupplyChain onNotify={notify} onRefreshAlerts={reloadAlerts} />
        )}
        {activePage === 'alerts' && user.role === 'admin' && (
          <Alerts onNotify={notify} onRefreshAlerts={reloadAlerts} />
        )}
        {activePage === 'settings' && user.role === 'admin' && (
          <Settings onNotify={notify} />
        )}
      </main>
    </div>
  );
}
