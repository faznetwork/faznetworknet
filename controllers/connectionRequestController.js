'use strict';
// New Connection Request flow: public form (/new-connection), public submit
// (POST /api/public/connection-requests) and the admin list/detail API.
// The lead is ALWAYS saved first; the admin notification is best-effort
// and never fails the save.
const db = require('../db');
const appSettingsService = require('../services/appSettings');
const whatsappService = require('../services/whatsappService');
const smsService = require('../services/smsService');
const {
  validateConnectionRequest,
  createConnectionRequest,
  listConnectionRequests,
  getConnectionRequest,
  updateConnectionRequest,
  STATUSES,
} = require('../services/connectionRequests');

const PUBLIC_PACKAGE_SQL = 'SELECT id,plan_name,pool_name,profile_name,rate_limit,price,duration_months FROM packages WHERE tenant_id=$1 AND price>0 ORDER BY price ASC';
const isExcludedPublicPlan = (value) => /(expired|ex-|disabled|block|default|vpn)/i.test(String(value ?? ''));

async function fetchPublicPackages(tenantId) {
  const pkgResult = await db.query(PUBLIC_PACKAGE_SQL, [Number(tenantId) || 1]);
  return (Array.isArray(pkgResult.rows) ? pkgResult.rows : []).filter((pkg) => {
    const name = String(pkg.plan_name || pkg.profile_name || '').trim();
    return name && !isExcludedPublicPlan(name) && Number(pkg.price) > 0;
  });
}

async function renderNewConnectionPage(req, res) {
  try {
    const packages = await fetchPublicPackages(req.tenantId).catch((error) => {
      console.warn('[New Connection] DB package query warning:', error.message);
      return [];
    });
    const brand = await appSettingsService.getBrandSettings().catch(() => ({}));
    const helpline = String(brand.support_phone || '').trim();
    return res.render('new-connection', {
      title: 'New Connection Request · ' + require('../services/tenantBrand').fallbackCompanyName(brand.company_name, { tenantId: req.tenantId, tenantName: req.tenant?.name }),
      currentPath: req.path,
      packages,
      selectedPackage: String(req.query && req.query.package ? req.query.package : ''),
      selectedArea: String(req.query && req.query.area ? req.query.area : ''),
      helpline,
      error: null,
      success: null,
    });
  } catch (error) {
    console.error('[New Connection] Error rendering request page:', error);
    return res.status(500).send('Service is initializing. Please refresh in a moment.');
  }
}

// Best-effort admin alert for a saved lead. WhatsApp first (admin number
// from brand settings), SMS to the support number as fallback. Returns an
// outcome object and never throws.
async function notifyAdminNewRequest(request) {
  let settings = {};
  try {
    settings = await appSettingsService.getAllSettings();
  } catch (error) {
    console.warn('[New Connection] Admin notification settings unavailable:', error.message);
  }
  const companyName = String(settings.company_name || '').trim();
  const message = (companyName ? companyName + ': ' : '') + 'New connection request from ' + request.name + ' (' + request.phone + '). '
    + 'Area: ' + request.area + '. Package: ' + request.package_name
    + (request.package_price != null ? ' (Tk ' + request.package_price + ')' : '') + '. '
    + 'Address: ' + request.address + '.';
  const whatsappTo = String(settings.whatsapp_number || '').replace(/\D/g, '');
  try {
    const result = await whatsappService.sendMessage({
      to: whatsappTo,
      message,
      event: 'new_connection_request',
      userType: 'pppoe',
    });
    if (result && result.success !== false) {
      console.info('[New Connection] Admin notified via WhatsApp for request #' + request.id + '.');
      return { channel: 'whatsapp', success: true };
    }
    console.warn('[New Connection] WhatsApp admin notification not sent for request #' + request.id + ':', result && (result.reason || result.error || 'unknown'));
  } catch (error) {
    console.warn('[New Connection] WhatsApp admin notification failed for request #' + request.id + ':', error.message);
  }
  const smsTo = String(settings.support_phone || '');
  try {
    const result = await smsService.sendSms({ to: smsTo, message, event: 'manual' });
    if (result && result.skipped) {
      console.warn('[New Connection] SMS admin notification skipped for request #' + request.id + ':', result.reason || 'skipped');
      return { channel: 'sms', success: false, reason: result.reason || 'sms_skipped' };
    }
    console.info('[New Connection] Admin notified via SMS for request #' + request.id + '.');
    return { channel: 'sms', success: true };
  } catch (error) {
    console.warn('[New Connection] SMS admin notification failed for request #' + request.id + ':', error.message);
    return { channel: 'sms', success: false, reason: error.message };
  }
}

async function submitConnectionRequest(req, res) {
  try {
    const packages = await fetchPublicPackages(req.tenantId);
    const saved = await createConnectionRequest(db, req.body || {}, packages, req.tenantId);
    // Notification must never fail the lead save.
    let notification = { channel: 'none', success: false, reason: 'not_attempted' };
    try {
      notification = await notifyAdminNewRequest(saved);
    } catch (error) {
      console.warn('[New Connection] Admin notification error for request #' + saved.id + ':', error.message);
      notification = { channel: 'none', success: false, reason: error.message };
    }
    return res.status(201).json({
      success: true,
      id: saved.id,
      status: saved.status,
      notification: { channel: notification.channel, success: notification.success },
      message: 'Request received. Our team will call you back.',
    });
  } catch (error) {
    if (error && error.statusCode === 400 && Array.isArray(error.validationErrors)) {
      return res.status(400).json({ success: false, errors: error.validationErrors });
    }
    console.error('[New Connection] Submit failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to save your request. Please try again or call the helpline.' });
  }
}

async function listRequests(req, res) {
  try {
    const requests = await listConnectionRequests(db, req.query && req.query.status, req.tenantId);
    return res.json({ success: true, requests });
  } catch (error) {
    if (error && error.statusCode === 400) {
      return res.status(400).json({ success: false, errors: error.validationErrors || [{ message: error.message }] });
    }
    console.error('[Connection Requests] List failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to load connection requests.' });
  }
}

async function getRequest(req, res) {
  try {
    const request = await getConnectionRequest(db, req.params.id);
    if (!request) return res.status(404).json({ success: false, message: 'Connection request not found.' });
    return res.json({ success: true, request });
  } catch (error) {
    console.error('[Connection Requests] Detail failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to load connection request.' });
  }
}

async function updateRequest(req, res) {
  try {
    const updated = await updateConnectionRequest(db, req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ success: false, message: 'Connection request not found.' });
    return res.json({ success: true, request: updated });
  } catch (error) {
    if (error && error.statusCode === 400) {
      return res.status(400).json({ success: false, errors: error.validationErrors || [{ message: error.message }] });
    }
    console.error('[Connection Requests] Update failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to update connection request.' });
  }
}

async function dispatchRequest(req, res) {
  try {
    const dispatchService = require('../services/dispatchService');
    const updated = await dispatchService.updateDispatch({
      table: 'connection_requests',
      id: req.params.id,
      assignedToUserId: req.body?.assignedToUserId ?? req.body?.assigned_to_user_id,
      assignedStaffName: req.body?.assignedStaffName ?? req.body?.assigned_staff_name,
      dispatchStatus: req.body?.dispatchStatus ?? req.body?.dispatch_status,
      completionNote: req.body?.completionNote ?? req.body?.completion_note
    });
    return res.json({ success: true, message: 'Dispatch updated.', request: updated });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({ success: false, message: error?.message || 'Unable to update dispatch.' });
  }
}

module.exports = {
  renderNewConnectionPage,
  submitConnectionRequest,
  notifyAdminNewRequest,
  listConnectionRequests: listRequests,
  getConnectionRequest: getRequest,
  updateConnectionRequest: updateRequest,
  dispatchConnectionRequest: dispatchRequest,
  fetchPublicPackages,
  STATUSES,
  validateConnectionRequest,
};
