-- OLT Web UI (HTTPS/HTTP) connection protocol for VSOL EPON.
-- Idempotent: ADD COLUMN IF NOT EXISTS only.
--
-- Port 1101 is a TCP forward of the OLT web UI, so SNMP (UDP) to it times
-- out. A device whose protocol is 'web-https' or 'web-http' is polled over
-- HTTP(S) to the forwarded Web UI port instead (see
-- services/olt/vsolWebui.js). The Web UI protocol is supported but
-- UNVERIFIED: the login URL, form field names and OPM Diag page paths of
-- the installed firmware have never been confirmed against a live OLT, so
-- the adapter parses the login form generically and reports
-- needs_verification. SNMP keeps its verified status; existing rows keep
-- protocol 'snmp' (the DEFAULT) and are unaffected.
--
-- Mirrors the matching ADD COLUMN in db/schema.sql.

ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS protocol VARCHAR(20) NOT NULL DEFAULT 'snmp'
  CHECK (protocol IN ('snmp', 'telnet', 'ssh', 'web-https', 'web-http'));
