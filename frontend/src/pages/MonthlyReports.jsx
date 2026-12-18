import { useCallback, useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatDuration(mins) {
  if (!mins) return '—';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export default function MonthlyReports({ user, onNotify }) {
  const isAdmin = user?.role === 'admin';
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [selectedEmpId, setSelectedEmpId] = useState('');

  // Admin management filters
  const [adminSearch, setAdminSearch] = useState('');
  const [adminDept, setAdminDept] = useState('ALL');
  const [correctModal, setCorrectModal] = useState(null); // { employee_id, employee_name, date, status, check_in, check_out }
  const [correctReason, setCorrectReason] = useState('');
  const [busy, setBusy] = useState(false);

  const loadMonthly = useCallback(() => {
    const qs = new URLSearchParams({ month });
    if (isAdmin && selectedEmpId) qs.set('employee_id', selectedEmpId);
    return api.get(`/attendance/monthly?${qs.toString()}`);
  }, [month, isAdmin, selectedEmpId]);

  const loadEmployees = useCallback(() => api.get('/employees'), []);

  const loadAdminOverview = useCallback(() => {
    if (!isAdmin) return Promise.resolve(null);
    const qs = new URLSearchParams({ month });
    if (adminDept !== 'ALL') qs.set('department', adminDept);
    if (adminSearch.trim()) qs.set('search', adminSearch.trim());
    return api.get(`/attendance/admin?${qs.toString()}`);
  }, [isAdmin, month, adminDept, adminSearch]);

  const {
    data: monthlyData,
    loading: loadingMonthly,
    reload: reloadMonthly,
  } = usePolling(loadMonthly, 5000);
  const { data: employeesData } = usePolling(loadEmployees, 5000);
  const { data: adminData, reload: reloadAdmin } = usePolling(
    loadAdminOverview,
    5000
  );

  const employees = useMemo(() => employeesData || [], [employeesData]);
  const departments = useMemo(() => {
    const set = new Set(employees.map((e) => e.department).filter(Boolean));
    return ['ALL', ...Array.from(set).sort()];
  }, [employees]);

  const summary = monthlyData?.summary || {
    totalWorkingDays: 0,
    elapsedWorkingDays: 0,
    presentDays: 0,
    absentDays: 0,
    lateArrivals: 0,
    attendancePercentage: 0,
  };
  const calendar = monthlyData?.calendar || [];
  const weeklyChart = monthlyData?.weeklyChart || [];
  const employeeReport = monthlyData?.employeeReport || [];
  const history = monthlyData?.history || [];

  const firstWeekdayOffset = calendar.length > 0 ? calendar[0].weekday : 0;

  function exportCSV() {
    if (!employeeReport.length) {
      onNotify('error', 'No report rows to export.');
      return;
    }
    const headers = [
      'Employee ID',
      'Name',
      'Department',
      'Role',
      'Working Days',
      'Present Days',
      'Late Arrivals',
      'Absent Days',
      'Attendance %',
      'Total Working Minutes',
    ];
    const lines = [
      headers.join(','),
      ...employeeReport.map((row) =>
        [
          row.employee_code || '',
          `"${String(row.name || '').replaceAll('"', '""')}"`,
          `"${String(row.department || '').replaceAll('"', '""')}"`,
          `"${String(row.role || '').replaceAll('"', '""')}"`,
          row.workingDays,
          row.presentDays,
          row.lateDays,
          row.absentDays,
          row.attendancePercentage,
          row.totalWorkingMinutes,
        ].join(',')
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `attendance-report-${month}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    onNotify('success', `Exported attendance-report-${month}.csv`);
  }

  function openCorrectModal(rec) {
    setCorrectReason('');
    setCorrectModal({
      employee_id: rec.employee_id || rec.id,
      employee_name: rec.employee_name || rec.name,
      date: rec.date || new Date().toISOString().slice(0, 10),
      status: rec.status || 'Present',
      check_in: rec.check_in || '09:00',
      check_out: rec.check_out || '',
    });
  }

  async function handleCorrectionSubmit(e) {
    e.preventDefault();
    if (!correctModal) return;
    setBusy(true);
    try {
      await api.post('/attendance/correct', {
        employee_id: correctModal.employee_id,
        date: correctModal.date,
        status: correctModal.status,
        check_in: correctModal.check_in || null,
        check_out: correctModal.check_out || null,
        reason: correctReason,
      });
      onNotify(
        'success',
        `Corrected attendance for ${correctModal.employee_name} (${correctModal.date})`
      );
      setCorrectModal(null);
      await Promise.all([reloadMonthly(), reloadAdmin()]);
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page-stack">
      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>Monthly Attendance Analytics</h2>
            <p className="muted">
              Calculated from configured working days, excluding weekly offs and company holidays
            </p>
          </div>
          <div className="toolbar">
            <input
              type="month"
              className="input select-auto"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
            />
            {isAdmin && (
              <select
                className="input select-auto"
                value={selectedEmpId}
                onChange={(e) => setSelectedEmpId(e.target.value)}
              >
                <option value="">All Employees</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.employee_code} — {e.name}
                  </option>
                ))}
              </select>
            )}
            <button className="btn btn-primary" onClick={exportCSV}>
              Export CSV
            </button>
          </div>
        </div>

        <div className="kpi-grid">
          <div className="kpi-card">
            <span className="kpi-label">Total Working Days</span>
            <strong className="kpi-value">{summary.totalWorkingDays}</strong>
            <span className="kpi-sub">
              {summary.elapsedWorkingDays} elapsed so far
            </span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">Present Days</span>
            <strong className="kpi-value">{summary.presentDays}</strong>
            <span className="kpi-sub">On-time check-ins</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">Late Arrivals</span>
            <strong className="kpi-value">{summary.lateArrivals}</strong>
            <span className="kpi-sub">After allowed check-in time</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">Absent Days</span>
            <strong className="kpi-value">{summary.absentDays}</strong>
            <span className="kpi-sub">Elapsed working days missed</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">Attendance %</span>
            <strong className="kpi-value">{summary.attendancePercentage}%</strong>
            <span className="kpi-sub">Present + Late / Elapsed Days</span>
          </div>
        </div>
      </section>

      <div className="two-col-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Monthly Calendar ({month})</h2>
              <p className="muted">Holidays, weekly offs, and daily attendance counts</p>
            </div>
          </div>
          {loadingMonthly && !monthlyData ? (
            <div className="state-box">Loading calendar...</div>
          ) : (
            <div className="calendar-grid">
              {WEEKDAY_LABELS.map((w) => (
                <div key={w} className="calendar-head">
                  {w}
                </div>
              ))}
              {Array.from({ length: firstWeekdayOffset }).map((_, idx) => (
                <div key={`empty-${idx}`} className="calendar-cell empty" />
              ))}
              {calendar.map((day) => (
                <div
                  key={day.date}
                  className={`calendar-cell ${
                    day.isHoliday
                      ? 'cal-holiday'
                      : day.isWeeklyOff
                        ? 'cal-off'
                        : 'cal-work'
                  }`}
                  title={day.holidayName || (day.isWeeklyOff ? 'Weekly Off' : 'Working Day')}
                >
                  <div className="cal-day-num">{day.day}</div>
                  {day.isHoliday ? (
                    <span className="cal-tag tag-holiday">{day.holidayName}</span>
                  ) : day.isWeeklyOff ? (
                    <span className="cal-tag tag-off">Off</span>
                  ) : (
                    <div className="cal-counts">
                      {day.present > 0 && <span className="dot-p">P:{day.present}</span>}
                      {day.late > 0 && <span className="dot-l">L:{day.late}</span>}
                      {day.absent > 0 && <span className="dot-a">A:{day.absent}</span>}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Weekly Attendance Chart</h2>
              <p className="muted">Present, Late, and Absent breakdown by week</p>
            </div>
          </div>
          {weeklyChart.length ? (
            <ResponsiveContainer width="100%" height={280}>
              <BarChart data={weeklyChart} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(13,13,12,0.1)" />
                <XAxis dataKey="week" tick={{ fontSize: 12, fill: '#0D0D0C' }} />
                <YAxis tick={{ fontSize: 12, fill: '#0D0D0C' }} />
                <Tooltip />
                <Legend />
                <Bar dataKey="present" name="Present" fill="#3FB874" radius={[5, 5, 0, 0]} />
                <Bar dataKey="late" name="Late" fill="#E9C22E" radius={[5, 5, 0, 0]} />
                <Bar dataKey="absent" name="Absent" fill="#C564C4" radius={[5, 5, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="state-box">No weekly chart data available.</div>
          )}
        </section>
      </div>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Employee-Wise Attendance Report ({month})</h2>
            <p className="muted">Attendance rate and total logged work duration</p>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Employee ID</th>
                <th>Name</th>
                <th>Department</th>
                <th>Working Days</th>
                <th>Present</th>
                <th>Late</th>
                <th>Absent</th>
                <th>Attendance %</th>
                <th>Total Hours</th>
              </tr>
            </thead>
            <tbody>
              {employeeReport.map((row) => (
                <tr key={row.employee_id}>
                  <td className="mono">{row.employee_code}</td>
                  <td className="cell-strong">{row.name}</td>
                  <td>{row.department || '—'}</td>
                  <td className="mono">{row.workingDays}</td>
                  <td className="mono">{row.presentDays}</td>
                  <td className="mono">{row.lateDays}</td>
                  <td className="mono">{row.absentDays}</td>
                  <td className="mono cell-strong">{row.attendancePercentage}%</td>
                  <td className="mono">{formatDuration(row.totalWorkingMinutes)}</td>
                </tr>
              ))}
              {employeeReport.length === 0 && (
                <tr>
                  <td colSpan={9} className="state-box">
                    No employee report rows for {month}.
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
            <h2>Check-In & Check-Out History ({month})</h2>
            <p className="muted">Daily timestamps, verification methods, and work durations</p>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Employee</th>
                <th>Status</th>
                <th>Check-In</th>
                <th>Check-Out</th>
                <th>Duration</th>
                <th>Method</th>
              </tr>
            </thead>
            <tbody>
              {history.map((rec) => (
                <tr key={rec.id}>
                  <td className="mono">{rec.date}</td>
                  <td>
                    <div className="cell-strong">{rec.employee_name}</div>
                    <div className="cell-sub">{rec.employee_code}</div>
                  </td>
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
                  <td className="mono">{formatDuration(rec.working_minutes)}</td>
                  <td>
                    <span className="badge badge-neutral">
                      {rec.verification_method || 'manual'}
                    </span>
                  </td>
                </tr>
              ))}
              {history.length === 0 && (
                <tr>
                  <td colSpan={7} className="state-box">
                    No attendance records for {month}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {isAdmin && (
        <>
          <section className="panel">
            <div className="panel-header wrap">
              <div>
                <h2>Admin Attendance Management</h2>
                <p className="muted">
                  Search, filter, view missing check-ins, and issue audited attendance corrections
                </p>
              </div>
              <div className="toolbar">
                <input
                  type="search"
                  className="input"
                  placeholder="Search name or ID..."
                  value={adminSearch}
                  onChange={(e) => setAdminSearch(e.target.value)}
                />
                <select
                  className="input select-auto"
                  value={adminDept}
                  onChange={(e) => setAdminDept(e.target.value)}
                >
                  {departments.map((d) => (
                    <option key={d} value={d}>
                      {d === 'ALL' ? 'All Departments' : d}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {adminData?.notCheckedIn?.length > 0 && (
              <div className="not-checked-box">
                <strong>
                  Not Checked In Today ({adminData.date}):{' '}
                </strong>
                <div className="btn-group" style={{ marginTop: 8 }}>
                  {adminData.notCheckedIn.map((emp) => (
                    <button
                      key={emp.id}
                      className="btn btn-sm btn-secondary"
                      onClick={() =>
                        openCorrectModal({
                          employee_id: emp.id,
                          employee_name: emp.name,
                          date: adminData.date,
                          status: 'Present',
                          check_in: '09:00',
                          check_out: '',
                        })
                      }
                    >
                      {emp.employee_code} · {emp.name} (Mark/Correct)
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>ID</th>
                    <th>Employee</th>
                    <th>Department</th>
                    <th>Status</th>
                    <th>In / Out</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {(adminData?.records || []).map((rec) => (
                    <tr key={rec.id}>
                      <td className="mono">{rec.date}</td>
                      <td className="mono">{rec.employee_code}</td>
                      <td className="cell-strong">{rec.employee_name}</td>
                      <td>{rec.department || '—'}</td>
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
                      <td className="mono">
                        {rec.check_in || '—'} / {rec.check_out || '—'}
                      </td>
                      <td>
                        <button
                          className="btn btn-sm btn-secondary"
                          onClick={() => openCorrectModal(rec)}
                        >
                          Correct
                        </button>
                      </td>
                    </tr>
                  ))}
                  {(adminData?.records || []).length === 0 && (
                    <tr>
                      <td colSpan={7} className="state-box">
                        No matching attendance records found.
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
                <h2>Attendance Correction Audit Log</h2>
                <p className="muted">Immutable trail of administrator corrections and reasons</p>
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Timestamp</th>
                    <th>Employee</th>
                    <th>Date</th>
                    <th>Change</th>
                    <th>Reason</th>
                    <th>Corrected By</th>
                  </tr>
                </thead>
                <tbody>
                  {(adminData?.corrections || []).map((c) => (
                    <tr key={c.id}>
                      <td className="mono small-muted">{c.created_at}</td>
                      <td>
                        <div className="cell-strong">{c.employee_name}</div>
                        <div className="cell-sub">{c.employee_code}</div>
                      </td>
                      <td className="mono">{c.date}</td>
                      <td>
                        <span className="badge badge-neutral">
                          {c.previous_status || 'None'} → {c.new_status}
                        </span>
                      </td>
                      <td>{c.reason}</td>
                      <td>{c.corrected_by}</td>
                    </tr>
                  ))}
                  {(adminData?.corrections || []).length === 0 && (
                    <tr>
                      <td colSpan={6} className="state-box">
                        No attendance corrections recorded yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {correctModal && (
        <div className="modal-backdrop" onClick={() => setCorrectModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Correct Attendance — {correctModal.employee_name}</h3>
              <button className="btn-close" onClick={() => setCorrectModal(null)}>
                ×
              </button>
            </div>
            <form onSubmit={handleCorrectionSubmit} className="form-stack">
              <label>
                Date
                <input
                  type="date"
                  className="input"
                  required
                  value={correctModal.date}
                  onChange={(e) =>
                    setCorrectModal({ ...correctModal, date: e.target.value })
                  }
                />
              </label>
              <label>
                Status
                <select
                  className="input"
                  value={correctModal.status}
                  onChange={(e) =>
                    setCorrectModal({ ...correctModal, status: e.target.value })
                  }
                >
                  <option value="Present">Present</option>
                  <option value="Late">Late</option>
                  <option value="Absent">Absent</option>
                </select>
              </label>
              {correctModal.status !== 'Absent' && (
                <div className="inline-form-grid">
                  <label>
                    Check-In
                    <input
                      type="time"
                      className="input"
                      value={correctModal.check_in}
                      onChange={(e) =>
                        setCorrectModal({ ...correctModal, check_in: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    Check-Out
                    <input
                      type="time"
                      className="input"
                      value={correctModal.check_out}
                      onChange={(e) =>
                        setCorrectModal({ ...correctModal, check_out: e.target.value })
                      }
                    />
                  </label>
                </div>
              )}
              <label>
                Reason for Correction *
                <input
                  className="input"
                  required
                  placeholder="e.g. Shift swap approved / biometric retry"
                  value={correctReason}
                  onChange={(e) => setCorrectReason(e.target.value)}
                />
              </label>
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setCorrectModal(null)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  {busy ? 'Saving...' : 'Save Correction'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
