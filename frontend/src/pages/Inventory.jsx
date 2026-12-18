import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const EMPTY_FORM = {
  sku: '',
  name: '',
  category: '',
  unit_price: '',
  quantity: '',
  reorder_threshold: '10',
};

export default function Inventory({ onNotify, onRefreshAlerts }) {
  const loadProducts = useCallback(() => api.get('/products'), []);
  const loadTransactions = useCallback(() => api.get('/transactions'), []);

  const {
    data: productsData,
    loading: loadingProducts,
    reload: reloadProducts,
  } = usePolling(loadProducts, 5000);
  const {
    data: transactionsData,
    loading: loadingTx,
    reload: reloadTransactions,
  } = usePolling(loadTransactions, 5000);

  const products = useMemo(() => productsData || [], [productsData]);
  const transactions = useMemo(() => transactionsData || [], [transactionsData]);

  const [form, setForm] = useState(EMPTY_FORM);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [stockModal, setStockModal] = useState(null); // { type: 'IN' | 'OUT', product }
  const [stockQty, setStockQty] = useState('');
  const [stockNote, setStockNote] = useState('');
  const [thresholdModal, setThresholdModal] = useState(null); // product
  const [newThreshold, setNewThreshold] = useState('');
  const [busy, setBusy] = useState(false);

  const categories = useMemo(() => {
    const set = new Set(products.map((p) => p.category).filter(Boolean));
    return ['ALL', ...Array.from(set).sort()];
  }, [products]);

  const filteredProducts = useMemo(() => {
    return products.filter((p) => {
      if (categoryFilter !== 'ALL' && p.category !== categoryFilter) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          p.name.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [products, search, categoryFilter]);

  async function refreshAll() {
    await Promise.all([reloadProducts(), reloadTransactions()]);
    if (onRefreshAlerts) onRefreshAlerts();
  }

  async function handleAddProduct(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await api.post('/products', {
        sku: form.sku,
        name: form.name,
        category: form.category || 'General',
        unit_price: Number(form.unit_price || 0),
        quantity: Number(form.quantity || 0),
        reorder_threshold: Number(form.reorder_threshold || 10),
      });
      setForm(EMPTY_FORM);
      onNotify('success', `Added product ${created.name} (${created.sku})`);
      if (created.low_stock) {
        onNotify('error', `Low-stock alert generated for ${created.name}`);
      }
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleStockSubmit(e) {
    e.preventDefault();
    if (!stockModal) return;
    setBusy(true);
    try {
      const endpoint =
        stockModal.type === 'IN'
          ? `/products/${stockModal.product.id}/stock-in`
          : `/products/${stockModal.product.id}/stock-out`;
      const result = await api.post(endpoint, {
        quantity: Number(stockQty),
        note: stockNote || undefined,
      });

      if (stockModal.type === 'OUT' && result.alerts && result.alerts.length > 0) {
        onNotify('error', `Low-stock alert generated for ${result.product.name}`);
      } else {
        onNotify(
          'success',
          `${stockModal.type === 'IN' ? 'Stocked in' : 'Stocked out'} ${stockQty} units of ${result.product.name}`
        );
      }
      setStockModal(null);
      setStockQty('');
      setStockNote('');
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleThresholdSubmit(e) {
    e.preventDefault();
    if (!thresholdModal) return;
    setBusy(true);
    try {
      const updated = await api.put(`/products/${thresholdModal.id}`, {
        reorder_threshold: Number(newThreshold),
      });
      onNotify(
        'success',
        `Updated threshold for ${updated.name} to ${updated.reorder_threshold}`
      );
      setThresholdModal(null);
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(product) {
    if (!window.confirm(`Delete product ${product.name} (${product.sku})?`)) return;
    try {
      await api.del(`/products/${product.id}`);
      onNotify('success', `Deleted ${product.name}`);
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  return (
    <div className="page-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Add Product</h2>
            <p className="muted">Register a new industrial SKU into inventory</p>
          </div>
        </div>
        <form className="inline-form-grid" onSubmit={handleAddProduct}>
          <input
            className="input"
            placeholder="SKU *"
            required
            value={form.sku}
            onChange={(e) => setForm({ ...form, sku: e.target.value })}
          />
          <input
            className="input"
            placeholder="Product Name *"
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <input
            className="input"
            placeholder="Category (e.g. Parts)"
            value={form.category}
            onChange={(e) => setForm({ ...form, category: e.target.value })}
          />
          <input
            className="input"
            type="number"
            min="0"
            step="0.01"
            placeholder="Price ₹"
            value={form.unit_price}
            onChange={(e) => setForm({ ...form, unit_price: e.target.value })}
          />
          <input
            className="input"
            type="number"
            min="0"
            placeholder="Initial Qty"
            value={form.quantity}
            onChange={(e) => setForm({ ...form, quantity: e.target.value })}
          />
          <input
            className="input"
            type="number"
            min="0"
            placeholder="Threshold"
            value={form.reorder_threshold}
            onChange={(e) => setForm({ ...form, reorder_threshold: e.target.value })}
          />
          <button className="btn btn-primary" type="submit" disabled={busy}>
            + Add Product
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-header wrap">
          <div>
            <h2>Inventory Stock</h2>
            <p className="muted">Manage quantities, thresholds, and low-stock triggers</p>
          </div>
          <div className="toolbar">
            <input
              type="search"
              className="input"
              placeholder="Search by name or SKU..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              className="input select-auto"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
            >
              {categories.map((cat) => (
                <option key={cat} value={cat}>
                  {cat === 'ALL' ? 'All Categories' : cat}
                </option>
              ))}
            </select>
          </div>
        </div>

        {loadingProducts && !productsData ? (
          <div className="state-box">Loading products...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Name</th>
                  <th>Category</th>
                  <th>Qty</th>
                  <th>Threshold</th>
                  <th>Price</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredProducts.map((p) => (
                  <tr key={p.id} className={p.low_stock ? 'row-low-stock' : ''}>
                    <td className="mono">{p.sku}</td>
                    <td className="cell-strong">{p.name}</td>
                    <td>{p.category || 'General'}</td>
                    <td className="mono cell-strong">{p.quantity}</td>
                    <td className="mono">{p.reorder_threshold}</td>
                    <td className="mono">₹{Number(p.unit_price).toFixed(2)}</td>
                    <td>
                      <span className={`badge ${p.low_stock ? 'badge-danger' : 'badge-ok'}`}>
                        {p.low_stock ? 'LOW STOCK' : 'OK'}
                      </span>
                    </td>
                    <td>
                      <div className="btn-group">
                        <button
                          className="btn btn-sm btn-in"
                          onClick={() => {
                            setStockQty('');
                            setStockNote('');
                            setStockModal({ type: 'IN', product: p });
                          }}
                        >
                          Stock In
                        </button>
                        <button
                          className="btn btn-sm btn-out"
                          onClick={() => {
                            setStockQty('');
                            setStockNote('');
                            setStockModal({ type: 'OUT', product: p });
                          }}
                        >
                          Stock Out
                        </button>
                        <button
                          className="btn btn-sm btn-secondary"
                          onClick={() => {
                            setNewThreshold(String(p.reorder_threshold));
                            setThresholdModal(p);
                          }}
                        >
                          Edit Threshold
                        </button>
                        <button
                          className="btn btn-sm btn-danger"
                          onClick={() => handleDelete(p)}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {filteredProducts.length === 0 && (
                  <tr>
                    <td colSpan={8} className="state-box">
                      No products match the current filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Transaction History</h2>
            <p className="muted">All inventory IN and OUT movements</p>
          </div>
        </div>
        {loadingTx && !transactionsData ? (
          <div className="state-box">Loading transactions...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Type</th>
                  <th>Product</th>
                  <th>Qty</th>
                  <th>Balance After</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                {transactions.map((tx) => (
                  <tr key={tx.id}>
                    <td className="mono small-muted">{tx.created_at}</td>
                    <td>
                      <span className={`badge ${tx.type === 'IN' ? 'badge-ok' : 'badge-danger'}`}>
                        {tx.type}
                      </span>
                    </td>
                    <td>
                      <div className="cell-strong">{tx.product_name}</div>
                      <div className="cell-sub">{tx.product_sku}</div>
                    </td>
                    <td className="mono">
                      {tx.type === 'IN' ? `+${tx.quantity}` : `-${tx.quantity}`}
                    </td>
                    <td className="mono">{tx.balance_after}</td>
                    <td className="muted">{tx.note || '—'}</td>
                  </tr>
                ))}
                {transactions.length === 0 && (
                  <tr>
                    <td colSpan={6} className="state-box">
                      No stock transactions recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {stockModal && (
        <div className="modal-backdrop" onClick={() => setStockModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>
                {stockModal.type === 'IN' ? 'Stock In' : 'Stock Out'} —{' '}
                {stockModal.product.name}
              </h3>
              <button className="btn-close" onClick={() => setStockModal(null)}>
                ×
              </button>
            </div>
            <p className="muted" style={{ marginBottom: 12 }}>
              Current qty: <strong>{stockModal.product.quantity}</strong> (threshold{' '}
              {stockModal.product.reorder_threshold})
            </p>
            <form onSubmit={handleStockSubmit} className="form-stack">
              <label>
                Quantity *
                <input
                  className="input"
                  type="number"
                  min="1"
                  required
                  autoFocus
                  value={stockQty}
                  onChange={(e) => setStockQty(e.target.value)}
                  placeholder="Enter positive integer"
                />
              </label>
              <label>
                Note
                <input
                  className="input"
                  value={stockNote}
                  onChange={(e) => setStockNote(e.target.value)}
                  placeholder={
                    stockModal.type === 'IN' ? 'e.g. Restock' : 'e.g. Order dispatch'
                  }
                />
              </label>
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setStockModal(null)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className={`btn ${stockModal.type === 'IN' ? 'btn-in' : 'btn-out'}`}
                  disabled={busy}
                >
                  {busy
                    ? 'Saving...'
                    : stockModal.type === 'IN'
                      ? 'Confirm Stock In'
                      : 'Confirm Stock Out'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {thresholdModal && (
        <div className="modal-backdrop" onClick={() => setThresholdModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Edit Threshold — {thresholdModal.name}</h3>
              <button className="btn-close" onClick={() => setThresholdModal(null)}>
                ×
              </button>
            </div>
            <form onSubmit={handleThresholdSubmit} className="form-stack">
              <label>
                Reorder Threshold *
                <input
                  className="input"
                  type="number"
                  min="0"
                  required
                  autoFocus
                  value={newThreshold}
                  onChange={(e) => setNewThreshold(e.target.value)}
                />
              </label>
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setThresholdModal(null)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  {busy ? 'Saving...' : 'Save Threshold'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
