import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';

const SHIPMENT_STATUSES = ['Ordered', 'In Transit', 'Delivered'];
const EMPTY_SUPPLIER = { name: '', contact: '', phone: '' };

export default function SupplyChain({ onNotify, onRefreshAlerts }) {
  const loadSuppliers = useCallback(() => api.get('/suppliers'), []);
  const loadShipments = useCallback(() => api.get('/shipments'), []);
  const loadProducts = useCallback(() => api.get('/products'), []);

  const {
    data: suppliersData,
    loading: loadingSuppliers,
    reload: reloadSuppliers,
  } = usePolling(loadSuppliers, 5000);
  const {
    data: shipmentsData,
    loading: loadingShipments,
    reload: reloadShipments,
  } = usePolling(loadShipments, 5000);
  const { data: productsData, reload: reloadProducts } = usePolling(
    loadProducts,
    5000
  );

  const suppliers = useMemo(() => suppliersData || [], [suppliersData]);
  const shipments = useMemo(() => shipmentsData || [], [shipmentsData]);
  const products = useMemo(() => productsData || [], [productsData]);

  const [supForm, setSupForm] = useState(EMPTY_SUPPLIER);
  const [shipForm, setShipForm] = useState(() => ({
    supplier_id: '',
    product_id: '',
    quantity: '50',
    expected_date: new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10),
  }));
  const [busy, setBusy] = useState(false);

  const effectiveSupplierId =
    shipForm.supplier_id || (suppliers[0]?.id ? String(suppliers[0].id) : '');
  const effectiveProductId =
    shipForm.product_id || (products[0]?.id ? String(products[0].id) : '');

  async function refreshAll() {
    await Promise.all([reloadSuppliers(), reloadShipments(), reloadProducts()]);
    if (onRefreshAlerts) onRefreshAlerts();
  }

  async function handleAddSupplier(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await api.post('/suppliers', supForm);
      setSupForm(EMPTY_SUPPLIER);
      onNotify('success', `Added supplier ${created.name}`);
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleAddShipment(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await api.post('/shipments', {
        supplier_id: Number(effectiveSupplierId),
        product_id: Number(effectiveProductId),
        quantity: Number(shipForm.quantity),
        expected_date: shipForm.expected_date || undefined,
      });
      setShipForm((prev) => ({ ...prev, quantity: '50' }));
      onNotify(
        'success',
        `Shipment #${created.id} created (${created.quantity}x ${created.product_name})`
      );
      await refreshAll();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleStatusChange(shipment, nextStatus) {
    try {
      const updated = await api.patch(`/shipments/${shipment.id}/status`, {
        status: nextStatus,
      });
      if (nextStatus === 'Delivered') {
        onNotify(
          'success',
          `Inventory updated: +${updated.quantity} ${updated.product_name}`
        );
      } else {
        onNotify('success', `Shipment #${shipment.id} marked ${nextStatus}`);
      }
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
            <h2>New Shipment Order</h2>
            <p className="muted">
              Marking a shipment <strong>Delivered</strong> automatically increases inventory and resolves alerts
            </p>
          </div>
        </div>
        <form className="inline-form-grid" onSubmit={handleAddShipment}>
          <select
            className="input"
            value={effectiveSupplierId}
            onChange={(e) =>
              setShipForm({ ...shipForm, supplier_id: e.target.value })
            }
            disabled={!suppliers.length}
          >
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <select
            className="input"
            value={effectiveProductId}
            onChange={(e) =>
              setShipForm({ ...shipForm, product_id: e.target.value })
            }
            disabled={!products.length}
          >
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.sku} — {p.name}
              </option>
            ))}
          </select>
          <input
            className="input"
            type="number"
            min="1"
            required
            placeholder="Qty *"
            value={shipForm.quantity}
            onChange={(e) => setShipForm({ ...shipForm, quantity: e.target.value })}
          />
          <input
            className="input"
            type="date"
            value={shipForm.expected_date}
            onChange={(e) =>
              setShipForm({ ...shipForm, expected_date: e.target.value })
            }
          />
          <button
            className="btn btn-primary"
            type="submit"
            disabled={busy || !suppliers.length || !products.length}
          >
            + Create Shipment
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Inbound Shipments</h2>
            <p className="muted">Track supplier deliveries into warehouse stock</p>
          </div>
        </div>
        {loadingShipments && !shipmentsData ? (
          <div className="state-box">Loading shipments...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Supplier</th>
                  <th>Product</th>
                  <th>Qty</th>
                  <th>Expected Date</th>
                  <th>Status</th>
                  <th>Update Status</th>
                </tr>
              </thead>
              <tbody>
                {shipments.map((sh) => (
                  <tr key={sh.id}>
                    <td className="mono">#{sh.id}</td>
                    <td className="cell-strong">{sh.supplier_name || '—'}</td>
                    <td>
                      <div className="cell-strong">{sh.product_name || '—'}</div>
                      <div className="cell-sub">{sh.product_sku || ''}</div>
                    </td>
                    <td className="mono">{sh.quantity}</td>
                    <td className="mono">{sh.expected_date || '—'}</td>
                    <td>
                      <span
                        className={`badge ${
                          sh.status === 'Delivered'
                            ? 'badge-ok'
                            : sh.status === 'In Transit'
                              ? 'badge-neutral'
                              : 'badge-warning'
                        }`}
                      >
                        {sh.status}
                      </span>
                    </td>
                    <td>
                      <select
                        className="inline-select"
                        value={sh.status}
                        disabled={sh.status === 'Delivered'}
                        onChange={(e) => handleStatusChange(sh, e.target.value)}
                      >
                        {SHIPMENT_STATUSES.map((st) => (
                          <option key={st} value={st}>
                            {st}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
                {shipments.length === 0 && (
                  <tr>
                    <td colSpan={7} className="state-box">
                      No shipments ordered yet.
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
            <h2>Suppliers</h2>
            <p className="muted">Add and view approved industrial suppliers</p>
          </div>
        </div>
        <form className="inline-form-grid" onSubmit={handleAddSupplier}>
          <input
            className="input"
            placeholder="Supplier Name *"
            required
            value={supForm.name}
            onChange={(e) => setSupForm({ ...supForm, name: e.target.value })}
          />
          <input
            className="input"
            placeholder="Contact Person"
            value={supForm.contact}
            onChange={(e) => setSupForm({ ...supForm, contact: e.target.value })}
          />
          <input
            className="input"
            placeholder="Phone"
            value={supForm.phone}
            onChange={(e) => setSupForm({ ...supForm, phone: e.target.value })}
          />
          <button className="btn btn-primary" type="submit" disabled={busy}>
            + Add Supplier
          </button>
        </form>

        {loadingSuppliers && !suppliersData ? (
          <div className="state-box">Loading suppliers...</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Contact</th>
                  <th>Phone</th>
                </tr>
              </thead>
              <tbody>
                {suppliers.map((s) => (
                  <tr key={s.id}>
                    <td className="cell-strong">{s.name}</td>
                    <td>{s.contact || '—'}</td>
                    <td className="mono">{s.phone || '—'}</td>
                  </tr>
                ))}
                {suppliers.length === 0 && (
                  <tr>
                    <td colSpan={3} className="state-box">
                      No suppliers added yet.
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
