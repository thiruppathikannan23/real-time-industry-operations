import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const EMPTY_EMP = { name: '', department: '', role: '' };

export default function Attendance({ onNotify }) {
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [empForm, setEmpForm] = useState(EMPTY_EMP);
  const [busy, setBusy] = useState(false);

  const loadEmployees = useCallback(() => api.get('/employees'), []);
  const loadAttendance = useCallback(
    () => api.get(`/attendance?date=${encodeURIComponent(date)}`),
    [date]
  );

  const {
    data: employeesData,
    loading: loadingEmp,
    reload: reloadEmployees,
  } = usePolling(loadEmployees, 5000);
  const { data: attendanceData, reload: reloadAttendance } = usePolling(
    loadAttendance,
    5000
  );

  const employees = useMemo(() => employeesData || [], [employeesData]);
  const attendanceMap = useMemo(() => {
    const map = new Map();
    (attendanceData || []).forEach((rec) => {
      map.set(rec.employee_id, rec);
    });
    return map;
  }, [attendanceData]);

  const counts = useMemo(() => {
    let present = 0;
    let late = 0;
    let absent = 0;
    employees.forEach((emp) => {
      const rec = attendanceMap.get(emp.id);
      if (rec?.status === 'Present') present += 1;
      else if (rec?.status === 'Late') late += 1;
      else if (rec?.status === 'Absent') absent += 1;
    });
    return { present, late, absent };
  }, [employees, attendanceMap]);

  async function refreshAll() {
    await Promise.all([reloadEmployees(), reloadAttendance()]);
  }

  async function handleMark(emp, status) {
    try {
      await api.post('/attendance', {
        employee_id: emp.id,
        date,
        status,
      });
      onNotify('success', `Marked ${emp.name} as ${status} (${date})`);
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  async function handleAddEmployee(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await api.post('/employees', empForm);
      setEmpForm(EMPTY_EMP);
      onNotify('success', `Added employee ${created.name}`);
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteEmployee(emp) {
    if (!window.confirm(`Remove employee ${emp.name}?`)) return;
    try {
      await api.del(`/employees/${emp.id}`);
      onNotify('success', `Removed ${emp.name}`);
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  return (
    <div className="page-stack">
      <div className="kpi-grid">
        <div className="kpi-card">
          <span className="kpi-label">Total Staff</span>
          <strong className="kpi-value">{employees.length}</strong>
          <span className="kpi-sub">Active roster</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Present</span>
          <strong className="kpi-value">{counts.present}</strong>
          <span className="kpi-sub">On {date}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Late</span>
          <strong className="kpi-value">{counts.late}</strong>
          <span className="kpi-sub">On {date}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Absent</span>
          <strong className="kpi-value">{counts.absent}</strong>
          <span className="kpi-sub">On {date}</span>
        </div>
      </div>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Add Employee</h2>
            <p className="muted">Register plant, warehouse, or logistics staff</p>
          </div>
        </div>
        <form className="inline-form-grid" onSubmit={handleAddEmployee}>
          <input
            className="input"
            placeholder="Full Name *"
            required
            value={empForm.name}
            onChange={(e) => setEmpForm({ ...empForm, name: e.target.value })}
          />
          <input
            className="input"
            placeholder="Department"
            value={empForm.department}
            onChange={(e) => setEmpForm({ ...empForm, department: e.target.value })}
          />
          <input
            className="input"
            placeholder="Role"
            value={empForm.role}
            onChange={(e) => setEmpForm({ ...empForm, role: e.target.value })}
          />
          <button className="btn btn-primary" type="submit" disabled={busy}>
            + Add Employee
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>Shift Attendance</h2>
            <p className="muted">Mark Present, Late, or Absent for the selected date</p>
          </div>
          <input
            type="date"
            className="input select-auto"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>

        {loadingEmp && !employeesData ? (
          <div className="state-box">Loading employees...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Employee</th>
                  <th>Department</th>
                  <th>Role</th>
                  <th>Status ({date})</th>
                  <th>Check-In</th>
                  <th>Mark Attendance</th>
                  <th>Remove</th>
                </tr>
              </thead>
              <tbody>
                {employees.map((emp) => {
                  const rec = attendanceMap.get(emp.id);
                  const status = rec?.status || null;
                  return (
                    <tr key={emp.id}>
                      <td className="cell-strong">{emp.name}</td>
                      <td>{emp.department || '—'}</td>
                      <td>{emp.role || '—'}</td>
                      <td>
                        {status ? (
                          <span
                            className={`badge ${
                              status === 'Present'
                                ? 'badge-ok'
                                : status === 'Late'
                                  ? 'badge-warning'
                                  : 'badge-danger'
                            }`}
                          >
                            {status}
                          </span>
                        ) : (
                          <span className="muted">Unmarked</span>
                        )}
                      </td>
                      <td className="mono">{rec?.check_in || '—'}</td>
                      <td>
                        <div className="btn-group">
                          {['Present', 'Late', 'Absent'].map((st) => (
                            <button
                              key={st}
                              className={`btn btn-sm ${
                                status === st ? 'btn-primary' : 'btn-secondary'
                              }`}
                              onClick={() => handleMark(emp, st)}
                            >
                              {st}
                            </button>
                          ))}
                        </div>
                      </td>
                      <td>
                        <button
                          className="btn btn-sm btn-danger"
                          onClick={() => handleDeleteEmployee(emp)}
                        >
                          Delete
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {employees.length === 0 && (
                  <tr>
                    <td colSpan={7} className="state-box">
                      No employees registered yet.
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
