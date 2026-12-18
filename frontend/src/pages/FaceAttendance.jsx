import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const EMPTY_DEVICE = {
  device_id: '',
  device_name: '',
  location: '',
  connection_mode: 'Webhook',
  api_endpoint: '',
  pairing_rule: 'first_in_last_out',
};

function nowLocalInput() {
  const d = new Date();
  const date = d.toISOString().slice(0, 10);
  const time = d.toTimeString().slice(0, 5);
  return `${date} ${time}`;
}

export default function FaceAttendance({ user, onNotify }) {
  const isAdmin = user?.role === 'admin';

  const loadDevices = useCallback(() => api.get('/biometric/devices'), []);
  const loadEvents = useCallback(() => api.get('/biometric/events?limit=50'), []);
  const loadEmployees = useCallback(() => api.get('/employees'), []);

  const { data: devicesData, reload: reloadDevices } = usePolling(loadDevices, 5000);
  const { data: eventsData, reload: reloadEvents } = usePolling(loadEvents, 5000);
  const { data: employeesData, reload: reloadEmployees } = usePolling(loadEmployees, 5000);

  const devices = useMemo(() => devicesData || [], [devicesData]);
  const events = useMemo(() => eventsData || [], [eventsData]);
  const employees = useMemo(() => employeesData || [], [employeesData]);

  // Device creation
  const [deviceForm, setDeviceForm] = useState(EMPTY_DEVICE);

  // Demo simulation state
  const [demoEmpId, setDemoEmpId] = useState('');
  const [demoDeviceId, setDemoDeviceId] = useState('');
  const [demoType, setDemoType] = useState('SCAN');
  const [demoTimestamp, setDemoTimestamp] = useState(() => nowLocalInput());

  // CSV fallback state
  const [csvText, setCsvText] = useState(
    () =>
      `employee_code,device_id,event_timestamp,event_type,event_id\nEMP-004,TERM-GATE-01,${new Date().toISOString().slice(0, 10)} 08:50,CHECK_IN,CSV-${Date.now()}`
  );

  // Event filter
  const [eventStatusFilter, setEventStatusFilter] = useState('ALL');
  const [busy, setBusy] = useState(false);

  const activeDemoEmpId =
    demoEmpId || (employees[0]?.id ? String(employees[0].id) : '');
  const activeDemoDeviceId =
    demoDeviceId || (devices[0]?.device_id ? devices[0].device_id : 'TERM-GATE-01');

  const filteredEvents = useMemo(() => {
    if (eventStatusFilter === 'ALL') return events;
    return events.filter((e) => e.status === eventStatusFilter);
  }, [events, eventStatusFilter]);

  const notCheckedIn = useMemo(
    () => employees.filter((e) => !e.today_check_in),
    [employees]
  );

  const failedEventsCount = useMemo(
    () => events.filter((e) => e.status === 'FAILED').length,
    [events]
  );

  async function refreshAll() {
    await Promise.all([reloadDevices(), reloadEvents(), reloadEmployees()]);
  }

  async function handleAddDevice(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await api.post('/biometric/devices', deviceForm);
      setDeviceForm(EMPTY_DEVICE);
      onNotify('success', `Added terminal ${created.device_name} (${created.device_id})`);
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncDevice(device) {
    setBusy(true);
    try {
      const res = await api.post(`/biometric/devices/${device.id}/sync`, {});
      onNotify(
        'success',
        `Synced ${device.device_id}: ${res.processed} processed, ${res.duplicates} duplicates`
      );
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
      await reloadDevices();
    } finally {
      setBusy(false);
    }
  }

  async function handleSimulateEvent(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.post('/biometric/demo/simulate', {
        employee_id: Number(activeDemoEmpId),
        device_id: activeDemoDeviceId,
        event_type: demoType,
        event_timestamp: demoTimestamp,
      });
      onNotify(
        'success',
        `[DEMO] ${res.employee.name} → ${res.resolvedAction} (${res.attendance.status})`
      );
      setDemoTimestamp(nowLocalInput());
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function handleImportCSV(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.post('/biometric/import-csv', { csv: csvText });
      onNotify(
        'success',
        `CSV import: ${res.processed} processed, ${res.duplicates} duplicates, ${res.failed} failed`
      );
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  function handleCsvFileUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setCsvText(reader.result);
    };
    reader.readAsText(file);
  }

  return (
    <div className="page-stack">
      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>External Face Biometric Machine Integration</h2>
            <p className="muted">
              Physical Face Biometric Terminal → Integration API / Webhook / Sync Service → Express Backend → SQLite → React Dashboard (No browser webcam)
            </p>
          </div>
          <span className="badge badge-neutral">
            Hardware-Ready Ingestion · No Webcam Used
          </span>
        </div>

        <div className="kpi-grid">
          <div className="kpi-card">
            <span className="kpi-label">Configured Terminals</span>
            <strong className="kpi-value">{devices.length}</strong>
            <span className="kpi-sub">Physical gate devices</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">Checked In Today</span>
            <strong className="kpi-value">
              {employees.length - notCheckedIn.length} / {employees.length}
            </strong>
            <span className="kpi-sub">Synced from terminal events</span>
          </div>
          <div className={`kpi-card ${notCheckedIn.length > 0 ? 'kpi-alert' : ''}`}>
            <span className="kpi-label">Not Checked In</span>
            <strong className="kpi-value">{notCheckedIn.length}</strong>
            <span className="kpi-sub">Pending arrival today</span>
          </div>
          <div className={`kpi-card ${failedEventsCount > 0 ? 'kpi-alert' : ''}`}>
            <span className="kpi-label">Sync Failures</span>
            <strong className="kpi-value">{failedEventsCount}</strong>
            <span className="kpi-sub">Rejected / unmapped events</span>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Device Configuration & Connection Status</h2>
            <p className="muted">
              Registered physical face recognition terminals, polling endpoints, and timestamp pairing rules
            </p>
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Device ID</th>
                <th>Device Name</th>
                <th>Location</th>
                <th>Mode / Pairing Rule</th>
                <th>Status</th>
                <th>Last Sync / Last Event</th>
                {isAdmin && <th>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {devices.map((dev) => (
                <tr key={dev.id}>
                  <td className="mono">{dev.device_id}</td>
                  <td>
                    <div className="cell-strong">{dev.device_name}</div>
                    {dev.api_endpoint && (
                      <div className="cell-sub">{dev.api_endpoint}</div>
                    )}
                  </td>
                  <td>{dev.location || '—'}</td>
                  <td>
                    <div className="badge badge-neutral">{dev.connection_mode}</div>
                    <div className="small-muted" style={{ marginTop: 4 }}>
                      Rule: {dev.pairing_rule}
                    </div>
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        dev.connection_status === 'Connected'
                          ? 'badge-ok'
                          : dev.connection_status === 'Sync Error'
                            ? 'badge-danger'
                            : 'badge-warning'
                      }`}
                    >
                      {dev.connection_status}
                    </span>
                    {dev.last_error && (
                      <div className="small-muted" style={{ color: 'var(--rose-ink)', maxWidth: 220 }}>
                        {dev.last_error}
                      </div>
                    )}
                  </td>
                  <td className="mono small-muted">
                    <div>Sync: {dev.last_sync_at || 'Never'}</div>
                    <div>Event: {dev.last_event_at || 'None'}</div>
                  </td>
                  {isAdmin && (
                    <td>
                      <button
                        className="btn btn-sm btn-secondary"
                        disabled={busy}
                        onClick={() => handleSyncDevice(dev)}
                      >
                        Sync Now
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {isAdmin && (
          <form className="inline-form-grid" onSubmit={handleAddDevice}>
            <input
              className="input"
              placeholder="Device ID * (e.g. TERM-GATE-02)"
              required
              value={deviceForm.device_id}
              onChange={(e) => setDeviceForm({ ...deviceForm, device_id: e.target.value })}
            />
            <input
              className="input"
              placeholder="Device Name *"
              required
              value={deviceForm.device_name}
              onChange={(e) => setDeviceForm({ ...deviceForm, device_name: e.target.value })}
            />
            <input
              className="input"
              placeholder="Location (e.g. Warehouse Dock)"
              value={deviceForm.location}
              onChange={(e) => setDeviceForm({ ...deviceForm, location: e.target.value })}
            />
            <select
              className="input"
              value={deviceForm.connection_mode}
              onChange={(e) => setDeviceForm({ ...deviceForm, connection_mode: e.target.value })}
            >
              <option value="Webhook">Webhook Push</option>
              <option value="API Polling">API Polling</option>
              <option value="CSV Fallback">CSV Fallback</option>
            </select>
            <input
              className="input"
              placeholder="Vendor API URL (optional)"
              value={deviceForm.api_endpoint}
              onChange={(e) => setDeviceForm({ ...deviceForm, api_endpoint: e.target.value })}
            />
            <select
              className="input"
              value={deviceForm.pairing_rule}
              onChange={(e) => setDeviceForm({ ...deviceForm, pairing_rule: e.target.value })}
            >
              <option value="first_in_last_out">Pairing: First-In / Last-Out</option>
              <option value="explicit_only">Explicit IN/OUT Only</option>
            </select>
            <button className="btn btn-primary" type="submit" disabled={busy}>
              + Register Device
            </button>
          </form>
        )}
      </section>

      {isAdmin && (
        <div className="two-col-grid">
          <section className="panel">
            <div className="demo-banner">
              <strong>DEMO MODE — Hardware Simulator</strong>
              <span>
                Physical biometric terminal not connected. Events below use the exact same ingestion service (`ingestBiometricEvent`) as live webhook/machine APIs and are permanently tagged <code>DEMO</code>.
              </span>
            </div>

            <form className="form-stack" onSubmit={handleSimulateEvent}>
              <div className="inline-form-grid">
                <label>
                  Employee
                  <select
                    className="input"
                    value={activeDemoEmpId}
                    onChange={(e) => setDemoEmpId(e.target.value)}
                  >
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.employee_code} — {emp.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Terminal Device
                  <select
                    className="input"
                    value={activeDemoDeviceId}
                    onChange={(e) => setDemoDeviceId(e.target.value)}
                  >
                    {devices.map((d) => (
                      <option key={d.device_id} value={d.device_id}>
                        {d.device_id} ({d.device_name})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="inline-form-grid">
                <label>
                  Event Type
                  <select
                    className="input"
                    value={demoType}
                    onChange={(e) => setDemoType(e.target.value)}
                  >
                    <option value="SCAN">SCAN (Auto-pair In/Out)</option>
                    <option value="CHECK_IN">CHECK_IN</option>
                    <option value="CHECK_OUT">CHECK_OUT</option>
                  </select>
                </label>
                <label>
                  Event Timestamp (YYYY-MM-DD HH:MM)
                  <input
                    className="input"
                    required
                    value={demoTimestamp}
                    onChange={(e) => setDemoTimestamp(e.target.value)}
                  />
                </label>
              </div>

              <div className="btn-group">
                <button className="btn btn-primary" type="submit" disabled={busy}>
                  {busy ? 'Simulating...' : 'Simulate Terminal Face Scan'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setDemoTimestamp(nowLocalInput())}
                >
                  Set Current Time
                </button>
              </div>
            </form>
          </section>

          <section className="panel">
            <div className="panel-header wrap">
              <div>
                <h2>CSV Import Fallback</h2>
                <p className="muted">
                  Format: <code>employee_code,device_id,event_timestamp,event_type,event_id</code>
                </p>
              </div>
              <input type="file" accept=".csv,text/csv" onChange={handleCsvFileUpload} />
            </div>
            <form className="form-stack" onSubmit={handleImportCSV}>
              <textarea
                className="input mono"
                rows={4}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
              />
              <div className="btn-group">
                <button className="btn btn-primary" type="submit" disabled={busy}>
                  Import Biometric CSV
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>Live Incoming Attendance Events & Sync Log</h2>
            <p className="muted">
              Real hardware webhook/API events are strictly separated from <code>DEMO</code> simulated events
            </p>
          </div>
          <div className="pill-tabs">
            {['ALL', 'PROCESSED', 'FAILED'].map((st) => (
              <button
                key={st}
                className={`pill-tab ${eventStatusFilter === st ? 'active' : ''}`}
                onClick={() => setEventStatusFilter(st)}
              >
                {st}
              </button>
            ))}
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Origin</th>
                <th>Device</th>
                <th>Employee</th>
                <th>Timestamp</th>
                <th>Event → Action</th>
                <th>Status</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {filteredEvents.map((ev) => (
                <tr key={ev.id} className={ev.status === 'FAILED' ? 'row-low-stock' : ''}>
                  <td>
                    <span className={`badge ${ev.is_demo ? 'badge-warning' : 'badge-ok'}`}>
                      {ev.is_demo ? 'DEMO' : 'HARDWARE'}
                    </span>
                    <div className="small-muted">{ev.source}</div>
                  </td>
                  <td className="mono">{ev.device_id}</td>
                  <td>
                    <div className="cell-strong">{ev.employee_name || ev.employee_code}</div>
                    <div className="cell-sub">{ev.employee_code}</div>
                  </td>
                  <td className="mono">{ev.event_timestamp}</td>
                  <td>
                    <span className="badge badge-neutral">
                      {ev.event_type} → {ev.resolved_action}
                    </span>
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        ev.status === 'PROCESSED' ? 'badge-ok' : 'badge-danger'
                      }`}
                    >
                      {ev.status}
                    </span>
                  </td>
                  <td className="small-muted">
                    {ev.error_message || ev.external_event_id || '—'}
                  </td>
                </tr>
              ))}
              {filteredEvents.length === 0 && (
                <tr>
                  <td colSpan={7} className="state-box">
                    No biometric events ingested yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Integration Notes & Event-Pairing Limitations</h2>
            <p className="muted">
              Machine Webhook: <code>POST /api/biometric/webhook</code> · Machine API: <code>POST /api/biometric/events</code>
            </p>
          </div>
        </div>
        <p className="muted">
          When an external terminal sends timestamps without an explicit <code>event_type</code> (<code>SCAN</code>), the backend applies <strong>First-In / Last-Out</strong> pairing with a 2-minute duplicate scan debounce. Rapid double-scans within 2 minutes of check-in are ignored; overnight shifts spanning midnight require explicit <code>CHECK_IN</code> / <code>CHECK_OUT</code> flags from vendor firmware.
        </p>
      </section>
    </div>
  );
}
