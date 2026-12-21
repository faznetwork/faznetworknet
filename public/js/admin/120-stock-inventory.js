        window.loadStockInventoryModule = async function loadStockInventoryModule() {
            purgeStuckBackdrops();
            setPageTitleSafe('Stock Inventory');
            hideAdminViews();
            removeHotspotView();
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            const esc = escapeHtml;
            const role = String(document.body?.dataset?.userRole || '').toLowerCase();
            const canEdit = role === 'super_admin' || role === 'tenant_admin' || role === 'admin';
            const fmtTk = (v) => '৳' + Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

            dynamic.innerHTML = `<section class="admin-view p-3" id="stockInventoryView">
              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div>
                  <div class="small text-success fw-bold">CORE SYSTEM / WAREHOUSE OPERATIONS</div>
                  <h3 class="mb-1">Hardware &amp; Warehouse Stock Inventory</h3>
                  <div class="text-muted small">Track ONUs, routers, splitters, fiber drop cable, atomic stock movements, and low-stock alerts.</div>
                </div>
                <div class="d-flex gap-2">
                  <button type="button" class="btn btn-outline-secondary btn-sm" id="invRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                  ${canEdit ? '<button type="button" class="btn btn-success btn-sm" id="invToggleAddBtn"><i class="bi bi-plus-lg me-1"></i>Add Stock Item</button>' : ''}
                  ${canEdit ? '<button type="button" class="btn btn-primary btn-sm" id="invToggleMoveBtn"><i class="bi bi-arrow-left-right me-1"></i>Record Movement</button>' : ''}
                </div>
              </div>
              <div id="invFeedback" class="small mb-2" role="status" aria-live="polite"></div>

              <div id="invAddCard" class="card border shadow-sm mb-3 d-none"><div class="card-body">
                <h6 class="fw-bold mb-3">Add Hardware / Stock Item</h6>
                <form id="invAddForm" class="row g-2 align-items-end">
                  <div class="col-md-3"><label class="form-label small fw-semibold" for="invName">Item Name</label><input id="invName" class="form-control form-control-sm" required placeholder="e.g. V-SOL EPON ONU"></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invCategory">Category</label><select id="invCategory" class="form-select form-select-sm"><option value="onu">ONU</option><option value="router">Router</option><option value="splitter">Splitter</option><option value="cable">Cable</option><option value="accessory">Accessory</option></select></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invSku">SKU / Model</label><input id="invSku" class="form-control form-control-sm" placeholder="Optional"></div>
                  <div class="col-md-1"><label class="form-label small fw-semibold" for="invUnit">Unit</label><select id="invUnit" class="form-select form-select-sm"><option value="pcs">pcs</option><option value="meters">meters</option><option value="boxes">boxes</option></select></div>
                  <div class="col-md-1"><label class="form-label small fw-semibold" for="invQty">Stock</label><input id="invQty" type="number" step="0.01" min="0" class="form-control form-control-sm" value="0"></div>
                  <div class="col-md-1"><label class="form-label small fw-semibold" for="invLow">Low ≤</label><input id="invLow" type="number" step="0.01" min="0" class="form-control form-control-sm" value="5"></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invCost">Unit Cost (৳)</label><input id="invCost" type="number" step="0.01" min="0" class="form-control form-control-sm" value="0"></div>
                  <div class="col-12 d-flex justify-content-end gap-2 mt-2"><button type="button" class="btn btn-outline-secondary btn-sm" id="invAddCancel">Cancel</button><button type="submit" class="btn btn-success btn-sm" id="invAddSubmitBtn">Save Item</button></div>
                </form>
              </div></div>

              <div id="invMoveCard" class="card border shadow-sm mb-3 d-none"><div class="card-body">
                <h6 class="fw-bold mb-3">Record Stock Movement (Atomic Transaction)</h6>
                <form id="invMoveForm" class="row g-2 align-items-end">
                  <div class="col-md-3"><label class="form-label small fw-semibold" for="invMoveItem">Item</label><select id="invMoveItem" class="form-select form-select-sm" required></select></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invMoveType">Movement</label><select id="invMoveType" class="form-select form-select-sm"><option value="stock_in">Stock In (+)</option><option value="assign_customer">Assign Customer (−)</option><option value="issue_tech">Issue to Tech (−)</option><option value="return">Return (+)</option><option value="damaged">Damaged (−)</option></select></div>
                  <div class="col-md-1"><label class="form-label small fw-semibold" for="invMoveQty">Qty</label><input id="invMoveQty" type="number" step="0.01" min="0.01" class="form-control form-control-sm" value="1" required></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invMoveOwnership">Ownership</label><select id="invMoveOwnership" class="form-select form-select-sm"><option value="internal">Internal</option><option value="company_asset">Company Asset</option><option value="sold">Sold</option></select></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invMoveSerial">Serial / MAC</label><input id="invMoveSerial" class="form-control form-control-sm" placeholder="Optional"></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invMoveNote">Note</label><input id="invMoveNote" class="form-control form-control-sm" placeholder="Customer / Tech ref"></div>
                  <div class="col-12 d-flex justify-content-end gap-2 mt-2"><button type="button" class="btn btn-outline-secondary btn-sm" id="invMoveCancel">Cancel</button><button type="submit" class="btn btn-primary btn-sm" id="invMoveSubmitBtn">Apply Movement</button></div>
                </form>
              </div></div>

              <div class="row g-3 mb-3" id="invKpiRow"></div>
              <div class="card border-0 shadow-sm mb-3">
                <div class="card-header bg-white d-flex flex-wrap align-items-center justify-content-between gap-2"><strong class="small">Warehouse Stock Items</strong><select id="invCatFilter" class="form-select form-select-sm" style="width:auto;min-width:165px;padding-right:2.1rem"><option value="all">All Categories</option><option value="onu">ONU</option><option value="router">Router</option><option value="splitter">Splitter</option><option value="cable">Cable</option><option value="accessory">Accessory</option></select></div>
                <div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>Item</th><th>Category</th><th>SKU / Model</th><th class="text-end">In Stock</th><th class="text-end">Low Alert ≤</th><th class="text-end">Unit Cost</th><th>Status</th><th class="text-end">Action</th></tr></thead><tbody id="invItemsBody"><tr><td colspan="8" class="text-center text-muted py-4">Loading inventory…</td></tr></tbody></table></div>
              </div>
              <div class="card border-0 shadow-sm">
                <div class="card-header bg-white fw-bold small">Recent Stock Movements</div>
                <div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>Time</th><th>Item</th><th>Movement</th><th class="text-end">Qty</th><th>Ownership</th><th>Serial / MAC</th><th>Note</th><th>By</th></tr></thead><tbody id="invMovesBody"></tbody></table></div>
              </div>
            </section>`;

            const loadInv = async () => {
                const cat = document.getElementById('invCatFilter')?.value || 'all';
                const fb = document.getElementById('invFeedback');
                try {
                    const res = await jsonFetch('/api/inventory?category=' + encodeURIComponent(cat));
                    if (!res || res.success === false) throw new Error(res?.message || 'Unable to load inventory');
                    const s = res.summary || {};
                    document.getElementById('invKpiRow').innerHTML = `
                      <div class="col-4"><div class="card border-0 shadow-sm"><div class="card-body"><div class="small text-muted">Total SKUs</div><div class="fs-4 fw-bold">${esc(s.totalItems || 0)}</div></div></div></div>
                      <div class="col-4"><div class="card border-0 shadow-sm"><div class="card-body"><div class="small text-muted">Low Stock Alerts</div><div class="fs-4 fw-bold ${(s.lowStockCount || 0) > 0 ? 'text-danger' : 'text-success'}">${esc(s.lowStockCount || 0)}</div></div></div></div>
                      <div class="col-4"><div class="card border-0 shadow-sm"><div class="card-body"><div class="small text-muted">Warehouse Value</div><div class="fs-4 fw-bold text-primary">${esc(fmtTk(s.totalValue || 0))}</div></div></div></div>`;
                    const items = Array.isArray(res.items) ? res.items : [];
                    const sel = document.getElementById('invMoveItem');
                    if (sel) sel.innerHTML = items.map(i => `<option value="${esc(i.id)}">${esc(i.name)} (${esc(i.quantity_in_stock)} ${esc(i.unit)})</option>`).join('');
                    document.getElementById('invItemsBody').innerHTML = items.length ? items.map(i => {
                        const low = Number(i.quantity_in_stock) <= Number(i.low_stock_threshold);
                        return `<tr>
                          <td class="fw-semibold">${esc(i.name)}</td>
                          <td><span class="badge text-bg-light border text-uppercase">${esc(i.category)}</span></td>
                          <td class="small text-muted">${esc(i.sku_or_model || '—')}</td>
                          <td class="text-end fw-bold ${low ? 'text-danger' : 'text-success'}">${esc(i.quantity_in_stock)} ${esc(i.unit)}</td>
                          <td class="text-end small text-muted">${esc(i.low_stock_threshold)}</td>
                          <td class="text-end small">${esc(fmtTk(i.unit_cost))}</td>
                          <td><span class="badge ${low ? 'text-bg-danger' : 'text-bg-success'}">${low ? 'Low Stock' : 'Healthy'}</span></td>
                          <td class="text-end">${canEdit ? `<button type="button" class="btn btn-sm btn-outline-danger" data-inv-del="${esc(i.id)}"><i class="bi bi-trash"></i></button>` : '—'}</td>
                        </tr>`;
                    }).join('') : '<tr><td colspan="8" class="text-center text-muted py-4">No inventory items yet. Click Add Stock Item to begin.</td></tr>';
                    const moves = Array.isArray(res.movements) ? res.movements : [];
                    document.getElementById('invMovesBody').innerHTML = moves.length ? moves.map(m => `<tr>
                      <td class="small">${esc(m.created_at ? new Date(m.created_at).toLocaleString() : '—')}</td>
                      <td class="fw-semibold">${esc(m.item_name)}</td>
                      <td><span class="badge ${['stock_in','return'].includes(m.movement_type) ? 'text-bg-success' : 'text-bg-warning text-dark'}">${esc(m.movement_type)}</span></td>
                      <td class="text-end fw-semibold">${esc(m.quantity)} ${esc(m.item_unit || '')}</td>
                      <td class="small text-muted">${esc(m.ownership_type)}</td>
                      <td class="small"><code>${esc(m.serial_or_mac || '—')}</code></td>
                      <td class="small text-muted">${esc(m.note || '—')}</td>
                      <td class="small text-muted">${esc(m.created_by || '—')}</td>
                    </tr>`).join('') : '<tr><td colspan="8" class="text-center text-muted py-3">No stock movements recorded yet.</td></tr>';
                    dynamic.querySelectorAll('[data-inv-del]').forEach(btn => {
                        btn.addEventListener('click', async () => {
                            if (!confirm('Delete this inventory item and its movement history?')) return;
                            const run = async () => {
                                try {
                                    await window.jsonFetchStrict('/api/inventory/items/' + encodeURIComponent(btn.dataset.invDel), { method: 'DELETE' });
                                    await loadInv();
                                } catch (err) {
                                    if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Delete failed'; }
                                }
                            };
                            if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Deleting…' });
                            else await run();
                        });
                    });
                } catch (err) {
                    if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Unable to load inventory'; }
                }
            };

            document.getElementById('invToggleAddBtn')?.addEventListener('click', () => document.getElementById('invAddCard')?.classList.toggle('d-none'));
            document.getElementById('invAddCancel')?.addEventListener('click', () => document.getElementById('invAddCard')?.classList.add('d-none'));
            document.getElementById('invToggleMoveBtn')?.addEventListener('click', () => document.getElementById('invMoveCard')?.classList.toggle('d-none'));
            document.getElementById('invMoveCancel')?.addEventListener('click', () => document.getElementById('invMoveCard')?.classList.add('d-none'));
            document.getElementById('invRefreshBtn')?.addEventListener('click', () => void loadInv());
            document.getElementById('invCatFilter')?.addEventListener('change', () => void loadInv());
            document.getElementById('invAddForm')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const btn = document.getElementById('invAddSubmitBtn') || form.querySelector('button[type="submit"]');
                const fb = document.getElementById('invFeedback');
                const run = async () => {
                    try {
                        const r = await window.jsonFetchStrict('/api/inventory/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
                            name: document.getElementById('invName').value,
                            category: document.getElementById('invCategory').value,
                            skuOrModel: document.getElementById('invSku').value,
                            unit: document.getElementById('invUnit').value,
                            quantityInStock: document.getElementById('invQty').value,
                            lowStockThreshold: document.getElementById('invLow').value,
                            unitCost: document.getElementById('invCost').value
                        }) });
                        form.reset();
                        document.getElementById('invAddCard')?.classList.add('d-none');
                        if (fb) { fb.className = 'small mb-2 text-success'; fb.textContent = r.message || 'Item added.'; }
                        await loadInv();
                    } catch (err) { if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Save failed'; } }
                };
                if (btn && window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Saving…' });
                else await run();
            });
            document.getElementById('invMoveForm')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const btn = document.getElementById('invMoveSubmitBtn') || form.querySelector('button[type="submit"]');
                const fb = document.getElementById('invFeedback');
                const run = async () => {
                    try {
                        const r = await window.jsonFetchStrict('/api/inventory/movements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
                            itemId: document.getElementById('invMoveItem').value,
                            movementType: document.getElementById('invMoveType').value,
                            quantity: document.getElementById('invMoveQty').value,
                            ownershipType: document.getElementById('invMoveOwnership').value,
                            serialOrMac: document.getElementById('invMoveSerial').value,
                            note: document.getElementById('invMoveNote').value
                        }) });
                        form.reset();
                        document.getElementById('invMoveCard')?.classList.add('d-none');
                        if (fb) { fb.className = 'small mb-2 text-success'; fb.textContent = r.message || 'Movement saved.'; }
                        await loadInv();
                    } catch (err) { if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Movement failed'; } }
                };
                if (btn && window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Applying…' });
                else await run();
            });
            await loadInv();
            if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
        };
