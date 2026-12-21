        window.showSection = function(sectionId) {
            const id = String(sectionId || '').trim();
            if (!id) return;

            const viewName = id.replace(/^view-/, '');
            const directTarget = document.getElementById(id) ||
                document.querySelector('[data-section="' + CSS.escape(id) + '"]');
            const viewTarget = document.getElementById('view-' + viewName);

            if (viewTarget && typeof window.switchView === 'function') {
                window.switchView(viewName);
                return;
            }

            document.querySelectorAll('.admin-view, .admin-section, .content-section, [data-section]').forEach(function(el) {
                el.style.display = 'none';
                el.classList.remove('active');
            });

            const target = directTarget || viewTarget;
            if (target) {
                target.style.display = 'block';
                target.classList.add('active');
            }

            document.querySelectorAll('.sidebar .nav-link, .nav-item a, .menu-item a').forEach(function(link) {
                link.classList.remove('active');
                const onclick = link.getAttribute('onclick') || '';
                if (onclick.includes(id) || onclick.includes(viewName) || link.getAttribute('data-target') === id) {
                    link.classList.add('active');
                }
            });

            if (id === 'plans' || id === 'packagesSection') {
                if (typeof window.loadPlans === 'function') window.loadPlans();
            } else if (id === 'customers' || id === 'pppoeSection') {
                if (typeof window.loadCustomers === 'function') window.loadCustomers();
            }
        };

        // Phase 4A: delegates to the centralized /js/i18n.js engine (FazI18n), which
        // persists `faz_lang`, syncs <html lang> and the language control, and applies
        // [data-key] / [data-placeholder-key] translations (including dynamic content).
        function updateLanguage(lang) {
            if (window.FazI18n) window.FazI18n.setLang(lang);
            var t = window.FazI18n ? window.FazI18n.t : function (key) { return translations[lang]?.[key] || translations.en[key] || key; };
            if (currentCustomerTitleKey) {
                var customerTitle = t(currentCustomerTitleKey);
                if (customerTitle && customerTitle !== currentCustomerTitleKey) setPageTitleSafe(customerTitle);
            }
            if (currentPaymentTitleKey) {
                var paymentTitle = t(currentPaymentTitleKey);
                if (paymentTitle && paymentTitle !== currentPaymentTitleKey) setPageTitleSafe(paymentTitle);
            }
            if (document.getElementById('paymentSearch')) {
                document.getElementById('paymentSearch').placeholder = t('search_payments') === 'search_payments' ? '' : t('search_payments');
            }
        }

        refreshAdminDbHealth();

        const langSelect = document.getElementById('langSelect');
        const savedLang = (window.FazI18n ? window.FazI18n.getLang() : (localStorage.getItem('faz_lang') || localStorage.getItem('faz_preferred_lang') || 'en'));
        langSelect.value = savedLang;
        langSelect.addEventListener('change', function() { updateLanguage(this.value); });
        updateLanguage(savedLang);

        function escapeHtml(value) {
            return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]));
        }

        let adminDbConnected = document.body.dataset.dbConnected === 'true';

        function hideAdminDbWarning() {
            const toast = document.getElementById('adminDbWarningToast');
            if (toast) toast.remove();
            clearTimeout(window.__adminDbWarningTimer);
        }

        async function refreshAdminDbHealth() {
            try {
                const response = await fetch('/api/health/database', { cache: 'no-store' });
                const data = await response.json().catch(() => ({}));
                adminDbConnected = Boolean(response.ok && data.success && data.database?.connected);
                if (adminDbConnected) hideAdminDbWarning();
                return adminDbConnected;
            } catch (_) { return false; }
        }

        function showAdminDbWarning(message) {
            if (adminDbConnected) { hideAdminDbWarning(); return; }
            const text = message || 'Database not connected. Please set DATABASE_URL in Render environment.';
            let toast = document.getElementById('adminDbWarningToast');
            if (!toast) {
                toast = document.createElement('div');
                toast.id = 'adminDbWarningToast';
                toast.className = 'alert alert-warning shadow position-fixed top-0 end-0 m-3';
                toast.style.zIndex = '99999';
                toast.style.maxWidth = '420px';
                document.body.appendChild(toast);
            }
            toast.innerHTML = '<i class="bi bi-database-exclamation me-2"></i>' + escapeHtml(text);
            toast.style.display = 'block';
            clearTimeout(window.__adminDbWarningTimer);
            window.__adminDbWarningTimer = setTimeout(() => { toast.style.display = 'none'; }, 6000);
        }

        function showAddCustomerForm() {
            switchView('add-customer');
        }

