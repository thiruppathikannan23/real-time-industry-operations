import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const STATUSES = ['Lead', 'Active', 'Inactive'];
const EMPTY_CUSTOMER = {
  name: '',
  company: '',
  email: '',
  phone: '',
  status: 'Lead',
};

export default function CRM({ onNotify }) {
  const loadCustomers = useCallback(() => api.get('/customers'), []);
  const { data, loading, reload } = usePolling(loadCustomers, 5000);
  const customers = useMemo(() => data || [], [data]);

  const [form, setForm] = useState(EMPTY_CUSTOMER);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);

  const filtered = useMemo(() => {
    if (!search.trim()) return customers;
    const q = search.toLowerCase();
    return customers.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        (c.company || '').toLowerCase().includes(q) ||
        (c.email || '').toLowerCase().includes(q)
    );
  }, [customers, search]);

  async function handleAdd(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await api.post('/customers', form);
      setForm(EMPTY_CUSTOMER);
      onNotify('success', `Added customer ${created.name}`);
      await reload();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleStatusChange(customer, status) {
    try {
      await api.put(`/customers/${customer.id}`, { status });
      onNotify('success', `Updated ${customer.name} status to ${status}`);
      await reload();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  async function handleDelete(customer) {
    if (!window.confirm(`Delete customer ${customer.name}?`)) return;
    try {
      await api.del(`/customers/${customer.id}`);
      onNotify('success', `Deleted customer ${customer.name}`);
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
            <h2>Add Customer</h2>
            <p className="muted">Track B2B industrial leads and active accounts</p>
          </div>
        </div>
        <form className="inline-form-grid" onSubmit={handleAdd}>
          <input
            className="input"
            placeholder="Contact Name *"
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <input
            className="input"
            placeholder="Company"
            value={form.company}
            onChange={(e) => setForm({ ...form, company: e.target.value })}
          />
          <input
            className="input"
            type="email"
            placeholder="Email"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
          <input
            className="input"
            placeholder="Phone"
            value={form.phone}
            onChange={(e) => setForm({ ...form, phone: e.target.value })}
          />
          <select
            className="input"
            value={form.status}
            onChange={(e) => setForm({ ...form, status: e.target.value })}
          >
            {STATUSES.map((st) => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
          </select>
          <button className="btn btn-primary" type="submit" disabled={busy}>
            + Add Customer
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>Customer Directory</h2>
            <p className="muted">{customers.length} total accounts</p>
          </div>
          <div className="toolbar">
            <input
              type="search"
              className="input"
              placeholder="Search customers..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        {loading && !data ? (
          <div className="state-box">Loading customers...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Company</th>
                  <th>Email</th>
                  <th>Phone</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((c) => (
                  <tr key={c.id}>
                    <td className="cell-strong">{c.name}</td>
                    <td>{c.company || '—'}</td>
                    <td className="muted">{c.email || '—'}</td>
                    <td className="mono">{c.phone || '—'}</td>
                    <td>
                      <select
                        className="inline-select"
                        value={c.status}
                        onChange={(e) => handleStatusChange(c, e.target.value)}
                      >
                        {STATUSES.map((st) => (
                          <option key={st} value={st}>
                            {st}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={() => handleDelete(c)}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={6} className="state-box">
                      No customers found.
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
