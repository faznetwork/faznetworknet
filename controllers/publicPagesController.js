'use strict';
// Public information pages (/about, /coverage, /contact, /privacy,
// /terms, /refund, /packages, /support, /network, /compliance). Static copy only —
// no invented numbers, dates, counts or area names. Coverage areas
// come from the live database:
// distinct area_zone values from customers plus distinct area values
// from connection_requests. When the database has no areas, the page
// shows an honest empty state and links to /new-connection.
const db = require('../db');
const { fallbackCompanyName } = require('../services/tenantBrand');
// Page titles carry the requesting workspace's brand, never a hardcoded
// root name: brandSettings is set by the server brand middleware.
function brandTitle(req, res, label) {
  const name = fallbackCompanyName(res?.locals?.brandSettings?.company_name, { tenantId: req?.tenantId, tenantName: req?.tenant?.name });
  return label ? `${label} · ${name}` : name;
}

const COVERAGE_AREAS_SQL = "SELECT DISTINCT TRIM(area_zone) AS area FROM customers WHERE tenant_id=$1 AND area_zone IS NOT NULL AND TRIM(area_zone)<>'' UNION SELECT DISTINCT TRIM(area) AS area FROM connection_requests WHERE tenant_id=$1 AND area IS NOT NULL AND TRIM(area)<>'' ORDER BY 1";

async function fetchCoverageAreas(tenantId) {
  try {
    const result = await db.query(COVERAGE_AREAS_SQL, [Number(tenantId) || 1]);
    return (Array.isArray(result.rows) ? result.rows : [])
      .map((row) => String(row.area || '').trim())
      .filter(Boolean);
  } catch (error) {
    console.warn('[Public Pages] Coverage areas query warning:', error.message);
    return [];
  }
}

function renderStaticPage(view, label) {
  return (req, res) => res.render(view, { title: brandTitle(req, res, label), currentPath: req.path });
}

async function renderCoverage(req, res) {
  try {
    const names = await fetchCoverageAreas(req.tenantId);
    const areas = names.map((name) => ({
      name,
      href: '/new-connection?area=' + encodeURIComponent(name),
    }));
    const areasJson = JSON.stringify(names).replace(/</g, '\\u003c');
    return res.render('coverage', {
      title: brandTitle(req, res, 'Coverage Area'),
      currentPath: req.path,
      areas,
      areasJson,
    });
  } catch (error) {
    console.error('[Public Pages] Error rendering coverage page:', error);
    return res.status(500).send('Service is initializing. Please refresh in a moment.');
  }
}

async function renderPackages(req, res) {
  // Same package query as the home route: every column (optional
  // tagline/features reach the view) ordered by price ascending.
  const isExcludedPublicPlan = (value) => /(expired|ex-|disabled|block|default|vpn)/i.test(String(value ?? ''));
  let packages = [];
  try {
    const pkgResult = await db.query("SELECT * FROM packages WHERE tenant_id=$1 AND price>0 ORDER BY price ASC", [Number(req.tenantId) || 1]);
    packages = (Array.isArray(pkgResult.rows) ? pkgResult.rows : []).filter((pkg) => {
      const name = String(pkg.plan_name || pkg.profile_name || '').trim();
      return name && !isExcludedPublicPlan(name) && Number(pkg.price) > 0;
    });
  } catch (error) {
    console.warn('[Public Pages] Packages query warning:', error.message);
  }
  return res.render('packages', {
    title: brandTitle(req, res, 'Packages'),
    packages,
    error: null,
    success: null,
    currentPath: req.path,
  });
}

module.exports = {
  renderAbout: renderStaticPage('about', 'About Us'),
  renderCoverage,
  renderContact: renderStaticPage('contact', 'Contact & Support'),
  renderPrivacy: renderStaticPage('privacy', 'Privacy Policy'),
  renderTerms: renderStaticPage('terms', 'Terms & Conditions'),
  renderRefund: renderStaticPage('refund', 'Refund & Cancellation Policy'),
  renderPackages,
  renderSupport: renderStaticPage('support', 'Support'),
  renderNetwork: renderStaticPage('network', 'Network'),
  renderCompliance: renderStaticPage('compliance', 'Compliance & Acceptable Use Policy'),
  fetchCoverageAreas,
  COVERAGE_AREAS_SQL,
};
