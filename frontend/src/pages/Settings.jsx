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
  const [draftThreshold, setDraftThreshold] = useState(null);
  const [draftWeekly, setDraftWeekly] = useState(null);
  const [holidayDate, setHolidayDate] = useState('');
  const [holidayName, setHolidayName] = useState('');
  const [busy, setBusy] = useState(false);

  const allowedTime =
    draftTime !== null ? draftTime : data?.allowed_check_in_time || '09:15';
  const faceThreshold =
    draftThreshold !== null
      ? draftThreshold
      : String(data?.face_match_threshold ?? 0.52);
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
        face_match_threshold: Number(faceThreshold),
        weekly_holidays: weeklyHolidays,
      });
      setDraftTime(null);
      setDraftThreshold(null);
      setDraftWeekly(null);
      onNotify('success', 'Attendance & biometric settings updated');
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
              <h2>Attendance & Recognition Policy</h2>
              <p className="muted">
                Configure check-in cutoff time, biometric distance threshold, and weekly offs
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

              <label>
                Face Match Distance Threshold (0.25 strict – 0.65 lenient, default 0.52)
                <input
                  type="number"
                  step="0.01"
                  min="0.25"
                  max="0.85"
                  className="input"
                  required
                  value={faceThreshold}
                  onChange={(e) => setDraftThreshold(e.target.value)}
                />
              </label>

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
