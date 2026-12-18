import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const EMPTY_EMP = { employee_code: '', name: '', department: '', role: '' };

export default function Employees({ onNotify, onOpenFaceAttendance }) {
  const loadEmployees = useCallback(() => api.get('/employees'), []);
  const { data, loading, reload } = usePolling(loadEmployees, 5000);
  const employees = useMemo(() => data || [], [data]);

  const [form, setForm] = useState(EMPTY_EMP);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);

  const filtered = useMemo(() => {
    if (!search.trim()) return employees;
    const q = search.toLowerCase();
    return employees.filter(
      (e) =>
        e.name.toLowerCase().includes(q) ||
        (e.employee_code || '').toLowerCase().includes(q) ||
        (e.department || '').toLowerCase().includes(q)
    );
  }, [employees, search]);

  async function handleAdd(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await api.post('/employees', form);
      setForm(EMPTY_EMP);
      onNotify('success', `Added ${created.name} (${created.employee_code})`);
      await reload();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(emp) {
    if (!window.confirm(`Delete employee ${emp.name} (${emp.employee_code})?`)) return;
    try {
      await api.del(`/employees/${emp.id}`);
      onNotify('success', `Deleted ${emp.name}`);
      await reload();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  return (
    <div className="page-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Register New Employee</h2>
            <p className="muted">Add staff to the directory, then enroll their face biometric</p>
          </div>
        </div>
        <form className="inline-form-grid" onSubmit={handleAdd}>
          <input
            className="input"
            placeholder="Employee ID (auto if blank)"
            value={form.employee_code}
            onChange={(e) => setForm({ ...form, employee_code: e.target.value })}
          />
          <input
            className="input"
            placeholder="Full Name *"
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <input
            className="input"
            placeholder="Department"
            value={form.department}
            onChange={(e) => setForm({ ...form, department: e.target.value })}
          />
          <input
            className="input"
            placeholder="Role"
            value={form.role}
            onChange={(e) => setForm({ ...form, role: e.target.value })}
          />
          <button className="btn btn-primary" type="submit" disabled={busy}>
            + Add Employee
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>Employee Directory & Face Biometric Status</h2>
            <p className="muted">{employees.length} employees in plant roster</p>
          </div>
          <div className="toolbar">
            <input
              type="search"
              className="input"
              placeholder="Search name, ID, or department..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button
              className="btn btn-secondary"
              onClick={onOpenFaceAttendance}
            >
              Open Face Registration
            </button>
          </div>
        </div>

        {loading && !data ? (
          <div className="state-box">Loading employees...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Employee ID</th>
                  <th>Name</th>
                  <th>Department</th>
                  <th>Role</th>
                  <th>Face Status</th>
                  <th>Today</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((emp) => (
                  <tr key={emp.id}>
                    <td className="mono">{emp.employee_code}</td>
                    <td className="cell-strong">{emp.name}</td>
                    <td>{emp.department || '—'}</td>
                    <td>{emp.role || '—'}</td>
                    <td>
                      <span
                        className={`badge ${
                          emp.face_registered ? 'badge-ok' : 'badge-warning'
                        }`}
                      >
                        {emp.face_registered ? 'Registered' : 'Not Registered'}
                      </span>
                    </td>
                    <td>
                      {emp.today_status ? (
                        <span
                          className={`badge ${
                            emp.today_status === 'Present'
                              ? 'badge-ok'
                              : emp.today_status === 'Late'
                                ? 'badge-warning'
                                : 'badge-danger'
                          }`}
                        >
                          {emp.today_status}
                        </span>
                      ) : (
                        <span className="muted">Not Checked In</span>
                      )}
                    </td>
                    <td>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={() => handleDelete(emp)}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={7} className="state-box">
                      No matching employees found.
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
