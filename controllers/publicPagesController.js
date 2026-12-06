'use strict';
// Public information pages (/about, /coverage, /contact, /privacy,
// /terms, /refund, /packages, /support, /network, /compliance). Static copy only —
// no invented numbers, dates, counts or area names. Coverage areas
// come from the live database:
// distinct area_zone values from customers plus distinct area values
// from connection_requests. When the database has no areas, the page
// shows an honest empty state and links to /new-connection.
const db = require('../db');

const COVERAGE_AREAS_SQL = "SELECT DISTINCT TRIM(area_zone) AS area FROM customers WHERE area_zone IS NOT NULL AND TRIM(area_zone)<>'' UNION SELECT DISTINCT TRIM(area) AS area FROM connection_requests WHERE area IS NOT NULL AND TRIM(area)<>'' ORDER BY 1";

async function fetchCoverageAreas() {
  try {
    const result = await db.query(COVERAGE_AREAS_SQL);
    return (Array.isArray(result.rows) ? result.rows : [])
      .map((row) => String(row.area || '').trim())
      .filter(Boolean);
  } catch (error) {
    console.warn('[Public Pages] Coverage areas query warning:', error.message);
    return [];
  }
}

function renderStaticPage(view, title) {
  return (req, res) => res.render(view, { title, currentPath: req.path });
}

async function renderCoverage(req, res) {
  try {
    const names = await fetchCoverageAreas();
    const areas = names.map((name) => ({
      name,
      href: '/new-connection?area=' + encodeURIComponent(name),
    }));
    const areasJson = JSON.stringify(names).replace(/</g, '\\u003c');
    return res.render('coverage', {
      title: 'Coverage Area · FAZ NETWORK',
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
    const pkgResult = await db.query("SELECT * FROM packages WHERE price>0 ORDER BY price ASC");
    packages = (Array.isArray(pkgResult.rows) ? pkgResult.rows : []).filter((pkg) => {
      const name = String(pkg.plan_name || pkg.profile_name || '').trim();
      return name && !isExcludedPublicPlan(name) && Number(pkg.price) > 0;
    });
  } catch (error) {
    console.warn('[Public Pages] Packages query warning:', error.message);
  }
  return res.render('packages', {
    title: 'Packages · FAZ NETWORK',
    packages,
    error: null,
    success: null,
    currentPath: req.path,
  });
}

module.exports = {
  renderAbout: renderStaticPage('about', 'About Us · FAZ NETWORK'),
  renderCoverage,
  renderContact: renderStaticPage('contact', 'Contact & Support · FAZ NETWORK'),
  renderPrivacy: renderStaticPage('privacy', 'Privacy Policy · FAZ NETWORK'),
  renderTerms: renderStaticPage('terms', 'Terms & Conditions · FAZ NETWORK'),
  renderRefund: renderStaticPage('refund', 'Refund & Cancellation Policy · FAZ NETWORK'),
  renderPackages,
  renderSupport: renderStaticPage('support', 'Support · FAZ NETWORK'),
  renderNetwork: renderStaticPage('network', 'Network · FAZ NETWORK'),
  renderCompliance: renderStaticPage('compliance', 'Compliance & Acceptable Use Policy · FAZ NETWORK'),
  fetchCoverageAreas,
  COVERAGE_AREAS_SQL,
};
