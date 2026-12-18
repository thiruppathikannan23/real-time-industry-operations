import { useCallback, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const DAYS = [
  { id: 0, label: 'Sun' },
  { id: 1, label: 'Mon' },
  { id: 2, label: 'Tue' },
  { id: 3, label: 'Wed' },
  { id: 4, label: 'Thu' },
  { id: 5, label: 'Fri' },
  { id: 6, label: 'Sat' },
];

export default function Settings({ onNotify }) {
  const loadSettings = useCallback(() => api.get('/settings'), []);
  const { data, loading, reload } = usePolling(loadSettings, 15000);

  const [draftTime, setDraftTime] = useState(null);
  const [draftDeadDays, setDraftDeadDays] = useState(null);
  const [draftMult, setDraftMult] = useState(null);
  const [draftLead, setDraftLead] = useState(null);
  const [draftWeekly, setDraftWeekly] = useState(null);
  const [holidayDate, setHolidayDate] = useState('');
  const [holidayName, setHolidayName] = useState('');
  const [busy, setBusy] = useState(false);

  const allowedTime =
    draftTime !== null ? draftTime : data?.allowed_check_in_time || '09:15';
  const deadStockDays =
    draftDeadDays !== null ? draftDeadDays : String(data?.dead_stock_days ?? 30);
  const abnormalMultiplier =
    draftMult !== null ? draftMult : String(data?.abnormal_usage_multiplier ?? 2.0);
  const defaultLeadDays =
    draftLead !== null ? draftLead : String(data?.default_lead_time_days ?? 5);
  const weeklyHolidays =
    draftWeekly !== null ? draftWeekly : data?.weekly_holidays || [0];

  function toggleWeekday(dayId) {
    const next = weeklyHolidays.includes(dayId)
      ? weeklyHolidays.filter((d) => d !== dayId)
      : [...weeklyHolidays, dayId];
    setDraftWeekly(next);
  }

  async function handleSaveSettings(e) {
    e.preventDefault();
    setBusy(true);
    try {
      await api.put('/settings', {
        allowed_check_in_time: allowedTime,
        dead_stock_days: Number(deadStockDays),
        abnormal_usage_multiplier: Number(abnormalMultiplier),
        default_lead_time_days: Number(defaultLeadDays),
        weekly_holidays: weeklyHolidays,
      });
      setDraftTime(null);
      setDraftDeadDays(null);
      setDraftMult(null);
      setDraftLead(null);
      setDraftWeekly(null);
      onNotify('success', 'Attendance & inventory intelligence settings updated');
      await reload();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleAddHoliday(e) {
    e.preventDefault();
    setBusy(true);
    try {
      await api.post('/holidays', { date: holidayDate, name: holidayName });
      setHolidayDate('');
      setHolidayName('');
      onNotify('success', 'Company holiday added');
      await reload();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteHoliday(h) {
    try {
      await api.del(`/holidays/${h.id}`);
      onNotify('success', `Removed holiday ${h.name}`);
      await reload();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  const holidays = data?.holidays || [];

  return (
    <div className="page-stack">
      <div className="two-col-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Operations Policy & Smart Stock Guardian</h2>
              <p className="muted">
                Configure attendance cutoffs, weekly holidays, and predictive inventory thresholds
              </p>
            </div>
          </div>
          {loading && !data ? (
            <div className="state-box">Loading settings...</div>
          ) : (
            <form className="form-stack" onSubmit={handleSaveSettings}>
              <label>
                Allowed Check-In Cutoff Time (after this = Late)
                <input
                  type="time"
                  className="input"
                  required
                  value={allowedTime}
                  onChange={(e) => setDraftTime(e.target.value)}
                />
              </label>

              <div className="inline-form-grid">
                <label>
                  Dead Stock Window (days)
                  <input
                    type="number"
                    min="1"
                    max="365"
                    className="input"
                    required
                    value={deadStockDays}
                    onChange={(e) => setDraftDeadDays(e.target.value)}
                  />
                </label>

                <label>
                  Abnormal Usage Multiplier (×)
                  <input
                    type="number"
                    step="0.1"
                    min="1.2"
                    max="10"
                    className="input"
                    required
                    value={abnormalMultiplier}
                    onChange={(e) => setDraftMult(e.target.value)}
                  />
                </label>

                <label>
                  Default Supplier Lead (days)
                  <input
                    type="number"
                    min="1"
                    max="90"
                    className="input"
                    required
                    value={defaultLeadDays}
                    onChange={(e) => setDraftLead(e.target.value)}
                  />
                </label>
              </div>

              <div>
                <div className="muted" style={{ marginBottom: 8 }}>
                  Weekly Holidays (excluded from monthly working days)
                </div>
                <div className="btn-group">
                  {DAYS.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      className={`pill-tab ${
                        weeklyHolidays.includes(d.id) ? 'active' : ''
                      }`}
                      onClick={() => toggleWeekday(d.id)}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <button className="btn btn-primary" type="submit" disabled={busy}>
                  {busy ? 'Saving...' : 'Save Settings'}
                </button>
              </div>
            </form>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Configured Holidays</h2>
              <p className="muted">
                Excluded automatically from monthly working days & attendance %
              </p>
            </div>
          </div>

          <form className="inline-form-grid" onSubmit={handleAddHoliday}>
            <input
              type="date"
              className="input"
              required
              value={holidayDate}
              onChange={(e) => setHolidayDate(e.target.value)}
            />
            <input
              type="text"
              className="input"
              placeholder="Holiday Name *"
              required
              value={holidayName}
              onChange={(e) => setHolidayName(e.target.value)}
            />
            <button className="btn btn-primary" type="submit" disabled={busy}>
              + Add Holiday
            </button>
          </form>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Holiday Name</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {holidays.map((h) => (
                  <tr key={h.id}>
                    <td className="mono">{h.date}</td>
                    <td className="cell-strong">{h.name}</td>
                    <td>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={() => handleDeleteHoliday(h)}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
                {holidays.length === 0 && (
                  <tr>
                    <td colSpan={3} className="state-box">
                      No custom holidays configured.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
