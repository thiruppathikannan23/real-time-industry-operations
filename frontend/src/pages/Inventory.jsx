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

const EMPTY_FORM = {
  sku: '',
  name: '',
  category: '',
  unit_price: '',
  quantity: '',
  reorder_threshold: '10',
};

function addDaysLabel(days) {
  const dt = new Date();
  dt.setDate(dt.getDate() + days);
  return dt.toISOString().slice(0, 10);
}

export default function Inventory({ onNotify, onRefreshAlerts }) {
  const [activeTab, setActiveTab] = useState('stock'); // 'stock' | 'guardian'
  const [deadDays, setDeadDays] = useState('30');

  const loadProducts = useCallback(() => api.get('/products'), []);
  const loadTransactions = useCallback(() => api.get('/transactions'), []);
  const loadIntelligence = useCallback(
    () => api.get(`/inventory/intelligence?dead_days=${encodeURIComponent(deadDays)}`),
    [deadDays]
  );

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
  const {
    data: intelData,
    loading: loadingIntel,
    reload: reloadIntel,
  } = usePolling(loadIntelligence, 5000);

  const products = useMemo(() => productsData || [], [productsData]);
  const transactions = useMemo(() => transactionsData || [], [transactionsData]);
  const intelProducts = useMemo(() => intelData?.products || [], [intelData]);

  const [form, setForm] = useState(EMPTY_FORM);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [stockModal, setStockModal] = useState(null); // { type: 'IN' | 'OUT', product }
  const [stockQty, setStockQty] = useState('');
  const [stockNote, setStockNote] = useState('');
  const [thresholdModal, setThresholdModal] = useState(null); // product
  const [newThreshold, setNewThreshold] = useState('');
  const [newLeadTime, setNewLeadTime] = useState('5');
  const [newSafetyStock, setNewSafetyStock] = useState('');
  const [newEstUsage, setNewEstUsage] = useState('');
  const [busy, setBusy] = useState(false);

  // What-If Simulator state
  const [simProductId, setSimProductId] = useState('');
  const [simDailyOverride, setSimDailyOverride] = useState(null);
  const [simLeadOverride, setSimLeadOverride] = useState(null);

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

  const activeSimItem = useMemo(() => {
    if (!intelProducts.length) return null;
    return (
      intelProducts.find((i) => String(i.product_id) === String(simProductId)) ||
      intelProducts[0]
    );
  }, [intelProducts, simProductId]);

  const simDailyUsage =
    simDailyOverride !== null
      ? simDailyOverride
      : activeSimItem
        ? Math.max(1, activeSimItem.avgDailyUsage || 5)
        : 5;
  const simLeadDays =
    simLeadOverride !== null
      ? simLeadOverride
      : activeSimItem
        ? activeSimItem.leadTimeDays
        : 5;

  const simProjection = useMemo(() => {
    if (!activeSimItem) return null;
    const stock = activeSimItem.currentStock;
    const daily = Number(simDailyUsage);
    const lead = Number(simLeadDays);
    const safety = Math.max(Math.ceil(daily * 2), Math.ceil(activeSimItem.reorderThreshold * 0.5));
    const daysLeft = daily > 0 ? Number((stock / daily).toFixed(1)) : null;
    const stockOutDate = daysLeft !== null ? addDaysLabel(Math.floor(stock / daily)) : 'N/A';
    const reorderPoint = Math.max(activeSimItem.reorderThreshold, Math.ceil(daily * lead + safety));
    const recOrderQty =
      daily > 0
        ? Math.max(0, Math.ceil(daily * (lead + 14) + safety - stock))
        : Math.max(0, activeSimItem.reorderThreshold * 2 - stock);

    let risk = 'SAFE';
    if (stock === 0 || (daysLeft !== null && daysLeft <= lead)) risk = 'CRITICAL';
    else if (stock <= activeSimItem.reorderThreshold || (daysLeft !== null && daysLeft <= lead * 2)) {
      risk = 'HIGH';
    } else if (stock <= reorderPoint) {
      risk = 'MEDIUM';
    }

    return {
      daily,
      lead,
      safety,
      daysLeft,
      stockOutDate,
      reorderPoint,
      recOrderQty,
      risk,
    };
  }, [activeSimItem, simDailyUsage, simLeadDays]);

  async function refreshAll() {
    await Promise.all([reloadProducts(), reloadTransactions(), reloadIntel()]);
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

  function openEditModal(p) {
    setNewThreshold(String(p.reorder_threshold));
    setNewLeadTime(String(p.lead_time_days || 5));
    setNewSafetyStock(
      p.safety_stock !== null && p.safety_stock !== undefined ? String(p.safety_stock) : ''
    );
    setNewEstUsage(
      p.estimated_daily_usage !== null && p.estimated_daily_usage !== undefined
        ? String(p.estimated_daily_usage)
        : ''
    );
    setThresholdModal(p);
  }

  async function handleThresholdSubmit(e) {
    e.preventDefault();
    if (!thresholdModal) return;
    setBusy(true);
    try {
      const updated = await api.put(`/products/${thresholdModal.id}`, {
        reorder_threshold: Number(newThreshold),
        lead_time_days: Number(newLeadTime || 5),
        safety_stock: newSafetyStock === '' ? null : Number(newSafetyStock),
        estimated_daily_usage: newEstUsage === '' ? null : Number(newEstUsage),
      });
      onNotify(
        'success',
        `Updated threshold & forecast parameters for ${updated.name}`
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

  const summary = intelData?.summary || {
    atRiskCount: 0,
    predictedStockOutsSoon: 0,
    reorderCount: 0,
    deadStockCount: 0,
    abnormalUsageCount: 0,
  };
  const actionList = intelData?.actionList || [];
  const deadStockItems = intelProducts.filter((i) => i.isDeadStock);
  const abnormalItems = intelProducts.filter((i) => i.isAbnormalUsage);

  const daysOutChartData = intelProducts
    .filter((i) => i.daysUntilStockOut !== null)
    .map((i) => ({
      name: i.sku,
      daysLeft: i.daysUntilStockOut,
      leadTime: i.leadTimeDays,
    }));

  const reorderChartData = intelProducts.map((i) => ({
    name: i.sku,
    current: i.currentStock,
    reorderPoint: i.reorderPoint,
    suggestedOrder: i.suggestedReorderQty,
  }));

  return (
    <div className="page-stack">
      <div className="panel-header wrap">
        <div>
          <h2>Inventory & Smart Stock Guardian</h2>
          <p className="muted">
            Live warehouse ledger paired with predictive stock-out & reorder intelligence
          </p>
        </div>
        <div className="pill-tabs">
          <button
            className={`pill-tab ${activeTab === 'stock' ? 'active' : ''}`}
            onClick={() => setActiveTab('stock')}
          >
            Stock & Ledger
          </button>
          <button
            className={`pill-tab ${activeTab === 'guardian' ? 'active' : ''}`}
            onClick={() => setActiveTab('guardian')}
          >
            Smart Stock Guardian ({summary.atRiskCount} at risk)
          </button>
        </div>
      </div>

      {activeTab === 'stock' ? (
        <>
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
                              onClick={() => openEditModal(p)}
                            >
                              Edit Params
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
        </>
      ) : (
        <>
          {/* Smart Stock Guardian Dashboard */}
          <div className="kpi-grid">
            <div className={`kpi-card ${summary.atRiskCount > 0 ? 'kpi-alert' : ''}`}>
              <span className="kpi-label">Products at Risk</span>
              <strong className="kpi-value">{summary.atRiskCount}</strong>
              <span className="kpi-sub">CRITICAL or HIGH urgency</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">Predicted Stock-Outs (≤14d)</span>
              <strong className="kpi-value">{summary.predictedStockOutsSoon}</strong>
              <span className="kpi-sub">Based on daily OUT velocity</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">Reorder Recommendations</span>
              <strong className="kpi-value">{summary.reorderCount}</strong>
              <span className="kpi-sub">Advisory only (manual approval)</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">Slow-Moving / Dead Stock</span>
              <strong className="kpi-value">{summary.deadStockCount}</strong>
              <span className="kpi-sub">No OUT movement in {deadDays}d</span>
            </div>
            <div className={`kpi-card ${summary.abnormalUsageCount > 0 ? 'kpi-alert' : ''}`}>
              <span className="kpi-label">Unusual Consumption</span>
              <strong className="kpi-value">{summary.abnormalUsageCount}</strong>
              <span className="kpi-sub">Spike above baseline rate</span>
            </div>
          </div>

          <section className="panel">
            <div className="panel-header wrap">
              <div>
                <h2>What-If Inventory Demand Simulator</h2>
                <p className="muted">
                  Adjust expected daily usage & supplier lead time to stress-test stock-out dates and reorder sizes
                </p>
              </div>
              {intelProducts.length > 0 && (
                <select
                  className="input select-auto"
                  value={activeSimItem?.product_id || ''}
                  onChange={(e) => {
                    setSimProductId(e.target.value);
                    setSimDailyOverride(null);
                    setSimLeadOverride(null);
                  }}
                >
                  {intelProducts.map((item) => (
                    <option key={item.product_id} value={item.product_id}>
                      {item.sku} — {item.name} (Stock: {item.currentStock})
                    </option>
                  ))}
                </select>
              )}
            </div>

            {activeSimItem && simProjection ? (
              <div className="two-col-grid">
                <div className="form-stack">
                  <label>
                    Simulated Daily Consumption: <strong>{simDailyUsage} units/day</strong>{' '}
                    <span className="small-muted">
                      (Actual baseline: {activeSimItem.avgDailyUsage}/day ·{' '}
                      {activeSimItem.usageSource})
                    </span>
                    <input
                      type="range"
                      min="0"
                      max={Math.max(40, Math.ceil((activeSimItem.avgDailyUsage || 10) * 4))}
                      step="0.5"
                      value={simDailyUsage}
                      onChange={(e) => setSimDailyOverride(Number(e.target.value))}
                    />
                  </label>

                  <label>
                    Simulated Supplier Lead Time: <strong>{simLeadDays} days</strong>
                    <input
                      type="range"
                      min="1"
                      max="30"
                      step="1"
                      value={simLeadDays}
                      onChange={(e) => setSimLeadOverride(Number(e.target.value))}
                    />
                  </label>

                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    style={{ alignSelf: 'flex-start' }}
                    onClick={() => {
                      setSimDailyOverride(null);
                      setSimLeadOverride(null);
                    }}
                  >
                    Reset to Actual Baseline
                  </button>
                </div>

                <div className="sim-results-grid">
                  <div className="sim-box">
                    <span className="kpi-label">Simulated Days Left</span>
                    <strong>
                      {simProjection.daysLeft !== null
                        ? `${simProjection.daysLeft} days`
                        : '∞ (0 usage)'}
                    </strong>
                    <span className="small-muted">
                      Stock-out date: {simProjection.stockOutDate}
                    </span>
                  </div>
                  <div className="sim-box">
                    <span className="kpi-label">Shortage Risk</span>
                    <span
                      className={`badge ${
                        simProjection.risk === 'CRITICAL'
                          ? 'badge-danger'
                          : simProjection.risk === 'HIGH'
                            ? 'badge-warning'
                            : simProjection.risk === 'MEDIUM'
                              ? 'badge-neutral'
                              : 'badge-ok'
                      }`}
                    >
                      {simProjection.risk}
                    </span>
                    <span className="small-muted">
                      Reorder point: {simProjection.reorderPoint} units
                    </span>
                  </div>
                  <div className="sim-box">
                    <span className="kpi-label">Recommended Reorder Qty</span>
                    <strong>{simProjection.recOrderQty} units</strong>
                    <span className="small-muted">
                      Covers {simProjection.lead}d lead + 14d buffer + {simProjection.safety} safety
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="state-box">No products available for simulation.</div>
            )}
          </section>

          <div className="charts-grid">
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Days Until Stock-Out vs Lead Time</h2>
                  <p className="muted">Products with active usage or configured estimates</p>
                </div>
              </div>
              {daysOutChartData.length ? (
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={daysOutChartData} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(13,13,12,0.1)" />
                    <XAxis dataKey="name" tick={{ fontSize: 12 }} />
                    <YAxis tick={{ fontSize: 12 }} />
                    <Tooltip />
                    <Legend />
                    <Bar dataKey="daysLeft" name="Est. Days Left" fill="#F2772F" radius={[5, 5, 0, 0]} />
                    <Bar dataKey="leadTime" name="Supplier Lead (d)" fill="#0D0D0C" radius={[5, 5, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <div className="state-box">
                  Insufficient OUT transaction history to project stock-out timelines. Dispatch stock or configure an estimated daily usage in Edit Params.
                </div>
              )}
            </section>

            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Stock vs Reorder Point & Suggested Order</h2>
                  <p className="muted">Advisory quantities (never auto-ordered)</p>
                </div>
              </div>
              {reorderChartData.length ? (
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={reorderChartData} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(13,13,12,0.1)" />
                    <XAxis dataKey="name" tick={{ fontSize: 12 }} />
                    <YAxis tick={{ fontSize: 12 }} />
                    <Tooltip />
                    <Legend />
                    <Bar dataKey="current" name="Current Stock" fill="#3FB874" radius={[5, 5, 0, 0]} />
                    <Bar dataKey="reorderPoint" name="Reorder Point" fill="#E9C22E" radius={[5, 5, 0, 0]} />
                    <Bar dataKey="suggestedOrder" name="Suggested Reorder" fill="#C564C4" radius={[5, 5, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <div className="state-box">No inventory data available.</div>
              )}
            </section>
          </div>

          <section className="panel">
            <div className="panel-header wrap">
              <div>
                <h2>Priority Action List & Transparent Forecast Table</h2>
                <p className="muted">
                  Actual transaction data is strictly distinguished from configured estimates and insufficient data
                </p>
              </div>
              <div className="toolbar">
                <label className="muted">Dead stock window:</label>
                <select
                  className="input select-auto"
                  value={deadDays}
                  onChange={(e) => setDeadDays(e.target.value)}
                >
                  <option value="7">7 days</option>
                  <option value="14">14 days</option>
                  <option value="30">30 days (default)</option>
                  <option value="60">60 days</option>
                  <option value="90">90 days</option>
                </select>
              </div>
            </div>

            {loadingIntel && !intelData ? (
              <div className="state-box">Computing predictive inventory intelligence...</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Urgency</th>
                      <th>Daily Usage & Source</th>
                      <th>Days Left / Date</th>
                      <th>Reorder Advisory</th>
                      <th>Flags & Explanation</th>
                      <th>Config</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(actionList.length ? intelProducts : intelProducts).map((item) => {
                      const prodObj = products.find((p) => p.id === item.product_id);
                      return (
                        <tr key={item.product_id} className={item.atRisk ? 'row-low-stock' : ''}>
                          <td>
                            <div className="cell-strong">{item.name}</div>
                            <div className="cell-sub">
                              {item.sku} · Stock: {item.currentStock} (Threshold {item.reorderThreshold})
                            </div>
                          </td>
                          <td>
                            <span
                              className={`badge ${
                                item.urgency === 'CRITICAL'
                                  ? 'badge-danger'
                                  : item.urgency === 'HIGH'
                                    ? 'badge-warning'
                                    : item.urgency === 'MEDIUM'
                                      ? 'badge-neutral'
                                      : 'badge-ok'
                              }`}
                            >
                              {item.urgency}
                            </span>
                          </td>
                          <td>
                            <div className="mono">{item.avgDailyUsage} / day</div>
                            <span
                              className={`badge ${
                                item.usageSource === 'ACTUAL_TRANSACTIONS'
                                  ? 'badge-ok'
                                  : item.usageSource === 'CONFIGURED_ESTIMATE'
                                    ? 'badge-warning'
                                    : 'badge-neutral'
                              }`}
                            >
                              {item.usageSource === 'ACTUAL_TRANSACTIONS'
                                ? item.lowSampleConfidence
                                  ? 'Actual (1 tx sample)'
                                  : 'Actual History'
                                : item.usageSource === 'CONFIGURED_ESTIMATE'
                                  ? 'Configured Estimate'
                                  : 'Insufficient Data'}
                            </span>
                          </td>
                          <td>
                            <div className="mono cell-strong">
                              {item.daysUntilStockOut !== null
                                ? `${item.daysUntilStockOut} days`
                                : 'Insufficient Data'}
                            </div>
                            <div className="small-muted">
                              {item.estimatedStockOutDate || '—'}
                            </div>
                          </td>
                          <td>
                            <div className="cell-strong">
                              Order {item.suggestedReorderQty} units
                            </div>
                            <div className="small-muted">{item.whenToReorder}</div>
                          </td>
                          <td style={{ maxWidth: 300 }}>
                            <div className="small-muted">{item.calculationNote}</div>
                            {item.isAbnormalUsage && (
                              <div className="badge badge-danger" style={{ marginTop: 4, whiteSpace: 'normal' }}>
                                Abnormal Usage: {item.abnormalReason}
                              </div>
                            )}
                            {item.isDeadStock && (
                              <div className="badge badge-warning" style={{ marginTop: 4 }}>
                                {item.neverMoved
                                  ? 'Slow/Unused: 0 OUT dispatches'
                                  : `Dead Stock: ${item.daysSinceLastOut}d since last OUT`}
                              </div>
                            )}
                          </td>
                          <td>
                            {prodObj && (
                              <button
                                className="btn btn-sm btn-secondary"
                                onClick={() => openEditModal(prodObj)}
                              >
                                Tune
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="two-col-grid">
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Slow-Moving & Dead Stock ({deadStockItems.length})</h2>
                  <p className="muted">No OUT transactions in ≥ {deadDays} days (or never moved)</p>
                </div>
              </div>
              {deadStockItems.length ? (
                <div className="list-stack">
                  {deadStockItems.map((d) => (
                    <div key={d.product_id} className="alert-item" style={{ background: 'var(--lemon-bg)', borderColor: 'rgba(125,91,8,0.2)' }}>
                      <div>
                        <strong>
                          {d.name} ({d.sku})
                        </strong>
                        <p className="small-muted">
                          {d.currentStock} units on hand ·{' '}
                          {d.neverMoved
                            ? 'No outbound transactions recorded yet'
                            : `Last OUT ${d.daysSinceLastOut} days ago (${d.lastOutAt})`}
                        </p>
                      </div>
                      <span className="badge badge-warning">SLOW MOVING</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="state-box">No dead stock detected for {deadDays}-day window.</div>
              )}
            </section>

            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Abnormal Consumption Alerts ({abnormalItems.length})</h2>
                  <p className="muted">Spikes exceeding historical baseline</p>
                </div>
              </div>
              {abnormalItems.length ? (
                <div className="list-stack">
                  {abnormalItems.map((a) => (
                    <div key={a.product_id} className="alert-item">
                      <div>
                        <strong>
                          {a.name} ({a.sku})
                        </strong>
                        <p className="small-muted">{a.abnormalReason}</p>
                      </div>
                      <span className="badge badge-danger">SPIKE</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="state-box">No abnormal consumption spikes detected.</div>
              )}
            </section>
          </div>
        </>
      )}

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
              <h3>Forecast & Threshold Params — {thresholdModal.name}</h3>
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
                  value={newThreshold}
                  onChange={(e) => setNewThreshold(e.target.value)}
                />
              </label>
              <label>
                Supplier Lead Time (days)
                <input
                  className="input"
                  type="number"
                  min="1"
                  required
                  value={newLeadTime}
                  onChange={(e) => setNewLeadTime(e.target.value)}
                />
              </label>
              <label>
                Safety Stock (leave blank for automatic)
                <input
                  className="input"
                  type="number"
                  min="0"
                  placeholder="Auto from usage"
                  value={newSafetyStock}
                  onChange={(e) => setNewSafetyStock(e.target.value)}
                />
              </label>
              <label>
                Configured Daily Usage Estimate (only used if 0 OUT tx)
                <input
                  className="input"
                  type="number"
                  min="0"
                  step="0.1"
                  placeholder="Optional fallback units/day"
                  value={newEstUsage}
                  onChange={(e) => setNewEstUsage(e.target.value)}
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
                  {busy ? 'Saving...' : 'Save Parameters'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
