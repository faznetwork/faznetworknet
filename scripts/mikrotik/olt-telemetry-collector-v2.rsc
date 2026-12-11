# FAZ NETWORK — V-SOL OLT read-only SNMP table-walk collector
# RouterOS v7.8+. Creates a named script only; does NOT add a scheduler.
# Replace __OLT_COLLECTOR_TOKEN__ locally before import. Never commit a real token.
# The real token lives in the Render env var OLT_COLLECTOR_TOKEN (panel server).
# Uses only SNMP GETNEXT/GET with the read-only community; no OLT/MikroTik config writes.
# Posts to <your workspace host>/api/olt/sync-telemetry (panel ingest
# endpoint). The panel resolves the tenant from the request host, so
# apiUrl MUST point at your own workspace host — root:
# https://faznetwork.com/api/olt/sync-telemetry — tenant:
# https://<slug>.faznetwork.com/api/olt/sync-telemetry (e.g.
# https://ridingisp.faznetwork.com/api/olt/sync-telemetry). A tenant
# collector posting to the root host gets 404 "OLT device not found".
# oltId below MUST equal the panel OLT device's Name (case-insensitive) or its
# numeric device id — otherwise the panel answers 404 "OLT device not found".
# NOTE: the OID table roots below are the values OBSERVED from this OLT; they
# differ from the panel's VSOL_EPON_OIDS (services/olt/vsol.js). That
# discrepancy was never settled by a live SNMP walk — do NOT guess new roots.
# v3 (2026-12-09): the learned-MAC walk below makes matching AUTOMATIC. The
# panel already auto-matches on every push (rederiveCustomerCache runs the
# match rules in services/olt/autoMatch.js and writes the link), but a NEW
# ONU could never match: the readings carried no learned client MACs, so
# rule 2 (learned MAC == customers.router_mac or a live PPPoE caller-id)
# had nothing to match on and every new ONU needed a manual Bind. This
# version walks the V-SOL learned-MAC table (panel VSOL_EPON_OIDS
# learnedMacTable/Type/Port) and sends each ONU's client MACs as
# raw.clientMacs, so the next push binds a new ONU by itself. The
# learned-MAC OIDs are UNVERIFIED on this OLT — if the walk finds nothing
# the push still posts exactly as before (clientMacs empty) and matching
# stays manual. A failed learned walk never aborts the push.
# v3 also includes the decimal-string dBm fix (PR #325).

 /system script add name="faz-olt-telemetry-v2" policy=ftp,read,test source={
:local oltAddress "172.21.21.2";
:local oltPort 161;
:local community "public";
# Replace __OLT_TENANT_HOST__ below with your workspace host
# (faznetwork.com for root, <slug>.faznetwork.com for a tenant) before import.
:local apiUrl "https://__OLT_TENANT_HOST__/api/olt/sync-telemetry";
:local token "__OLT_COLLECTOR_TOKEN__";
# oltId MUST match the panel OLT device Name (case-insensitive) or its numeric id.
:local oltId "V-SOL-V1601E04-DP";

# Observed V-SOL table roots from this OLT. Table columns share a row suffix.
:local macRoot "1.3.6.1.4.1.37950.1.1.5.12.1.12.1.6";
:local statusRoot "1.3.6.1.4.1.37950.1.1.5.12.1.12.1.5";
:local ponRoot "1.3.6.1.4.1.37950.1.1.5.12.1.12.1.3";
:local onuRoot "1.3.6.1.4.1.37950.1.1.5.12.1.12.1.4";
:local rxRoot "1.3.6.1.4.1.37950.1.1.5.12.2.1.8.1.7.1";
:local txRoot "1.3.6.1.4.1.37950.1.1.5.12.2.1.8.1.6.1";
# Learned-MAC table roots from the panel's VSOL_EPON_OIDS
# (services/olt/vsol.js). UNVERIFIED on this OLT — see the v3 note above.
:local learnedMacRoot "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.1";
:local learnedMacTypeRoot "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.3";
:local learnedMacPortRoot "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.4";
# Panel-verified ONU table roots (scripts/olt-collector.js, VSOL_EPON_OIDS).
# The observed macRoot above returned exactly ONE ONU on this OLT while
# the panel's onuMacTable is the verified full table — the audit (Dec 9)
# found the script was walking a partial table, so only one customer
# could ever be processed. Walk both roots and merge by onuId/onuMac.
:local panelMacRoot "1.3.6.1.4.1.37950.1.1.5.12.1.1.2";
:local panelRxRoot "1.3.6.1.4.1.37950.1.1.5.12.2.1.8";
:local panelTxRoot "1.3.6.1.4.1.37950.1.1.5.12.2.1.7";

:if ($token = "__OLT_COLLECTOR_TOKEN__") do={ :error "Set OLT collector token before running"; }
:local descrResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=1000ms oid="1.3.6.1.2.1.1.1.0" as-value];
:local descr ($descrResult->"value");
:put ("OLT sysDescr: " . $descr);
:if ([:len $descr] = 0) do={ :error "No SNMP sysDescr from OLT; nothing posted."; }
:if ([:find $descr "V-SOL"] = nil) do={ :error "OLT sysDescr did not identify a V-SOL OLT; refusing to post."; }

# Learned-MAC walk (v3 automatic matching). Collects "onuId|mac" pairs for
# the client MACs learned behind each ONU. Runs BEFORE the main walk so
# each reading can carry its own clientMacs. A failure here only flags
# the walk — it never aborts the push; the readings still post with
# clientMacs empty, exactly as v2 behaved.
:local learnedList [:toarray ""];
:local learnedCursor $learnedMacRoot;
:local learnedPrefix ($learnedMacRoot . ".");
:local learnedOk true;
:for lstep from=1 to=256 do={
  :if (!$learnedOk) do={ :break; }
  :local litem;
  :onerror err in={
    :set litem [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=1000ms oid=$learnedCursor next=yes as-value];
  } do={ :set learnedOk false; }
  :if (!$learnedOk) do={ :break; }
  :local lrowOid ($litem->"oid");
  :local lrowType ($litem->"type");
  :if ([:len $lrowOid] = 0) do={ :break; }
  :if ([:pick $lrowOid 0 [:len $learnedPrefix]] != $learnedPrefix) do={ :break; }
  :local lkey [:pick $lrowOid [:len $learnedPrefix] [:len $lrowOid]];
  :if ([:len $lkey] = 0) do={ :break; }
  :set learnedCursor $lrowOid;
  :local lmac ($litem->"value");
  :if (($lrowType != "no-such-instance") && ([:len $lmac] > 0)) do={
    :local ltypeResult;
    :local lportResult;
    :local ltypeRaw "";
    :local lportRaw "";
    :onerror e in={ :set ltypeResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($learnedMacTypeRoot . "." . $lkey) as-value]; :set ltypeRaw [:tostr ($ltypeResult->"value")]; } do={ :set ltypeRaw ""; }
    :onerror e in={ :set lportResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($learnedMacPortRoot . "." . $lkey) as-value]; :set lportRaw [:tostr ($lportResult->"value")]; } do={ :set lportRaw ""; }
    # Keep dynamic entries (type 1 / "dynamic"). An unreadable type is
    # kept too — the panel match rules are the safety net (a MAC only
    # matches when it equals a saved router MAC or a live PPPoE caller-id).
    :if (([:len $ltypeRaw] = 0) or ($ltypeRaw = "1") or ([:pick $ltypeRaw 0 1] = "d") or ([:pick $ltypeRaw 0 1] = "D")) do={
      # Parse the port value ("EPON0/29:28", "29:28" or "29.28") into
      # PON + ONU numbers. Only a plain :set goes in :onerror (see the
      # dBm note below); the parsing happens in plain :if blocks.
      :local lpon -1;
      :local lonu -1;
      :local lsep [:find $lportRaw ":"];
      :if ($lsep = nil) do={ :set lsep [:find $lportRaw "."]; }
      :if ($lsep != nil) do={
        :local lright [:pick $lportRaw ($lsep + 1) [:len $lportRaw]];
        :local lleft [:pick $lportRaw 0 $lsep];
        :onerror e in={ :set lonu [:tonum $lright]; } do={ :set lonu -1; }
        :local lslash [:find $lleft "/"];
        :if ($lslash != nil) do={
          :local lponStr [:pick $lleft ($lslash + 1) [:len $lleft]];
          :onerror e in={ :set lpon [:tonum $lponStr]; } do={ :set lpon -1; }
        } else={
          :onerror e in={ :set lpon [:tonum $lleft]; } do={ :set lpon -1; }
        }
      }
      :if (($lpon > 0) && ($lonu > 0)) do={
        :set learnedList ($learnedList, ("EPON0/" . $lpon . ":" . $lonu . "|" . $lmac));
      }
    }
  }
}
:if (!$learnedOk) do={ :put "Learned-MAC walk failed; posting readings without clientMacs."; }

:local readings [:toarray ""];
:local cursor $macRoot;
:local count 0;
:local prefix ($macRoot . ".");
:for step from=1 to=256 do={
  :local item;
  :onerror err in={
    :set item [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=1000ms oid=$cursor next=yes as-value];
  } do={ :error ("SNMP GETNEXT failed at " . $cursor . ": " . $err); }
  :local rowOid ($item->"oid");
  :local rowType ($item->"type");
  :if ([:len $rowOid] = 0) do={ :break; }
  :if ([:pick $rowOid 0 [:len $prefix]] != $prefix) do={ :break; }
  :local key [:pick $rowOid [:len $prefix] [:len $rowOid]];
  :if ([:len $key] = 0) do={ :break; }
  :set cursor $rowOid;
  :local mac ($item->"value");
  :if (($rowType != "no-such-instance") && ([:len $mac] > 0)) do={
    :local statusResult;
    :local ponResult;
    :local onuResult;
    :local rxResult;
    :local txResult;
    :local statusRaw "unknown";
    :local ponRaw "";
    :local onuRaw "";
    :local rxRaw "";
    :local txRaw "";
    :onerror e in={ :set statusResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($statusRoot . "." . $key) as-value]; :set statusRaw ($statusResult->"value"); } do={ :set statusRaw "unknown"; }
    :onerror e in={ :set ponResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($ponRoot . "." . $key) as-value]; :set ponRaw ($ponResult->"value"); } do={ :set ponRaw ""; }
    :onerror e in={ :set onuResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($onuRoot . "." . $key) as-value]; :set onuRaw ($onuResult->"value"); } do={ :set onuRaw ""; }
    :onerror e in={ :set rxResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($rxRoot . "." . $key) as-value]; :set rxRaw ($rxResult->"value"); } do={ :set rxRaw ""; }
    :onerror e in={ :set txResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($txRoot . "." . $key) as-value]; :set txRaw ($txResult->"value"); } do={ :set txRaw ""; }

    :local ponNum -1;
    :local onuNum -1;
    :onerror e in={ :set ponNum [:tonum $ponRaw]; } do={ :set ponNum -1; }
    :onerror e in={ :set onuNum [:tonum $onuRaw]; } do={ :set onuNum -1; }
    # Panel onuId format is EPON0/{pon}:{onu} (services/olt/vsol.js).
    # Build it when both PON and ONU numbers parse; otherwise fall back
    # to the SNMP table row suffix as the stable database key.
    :local onuId $key;
    :local ponPort "";
    :if (($ponNum > 0) && ($onuNum > 0)) do={ :set onuId ("EPON0/" . $ponNum . ":" . $onuNum); }
    :if ($ponNum > 0) do={ :set ponPort ("EPON0/" . $ponNum); }
    # The panel expects dBm, but this OLT reports raw hundredths of dBm
    # (e.g. -2050 = -20.5 dBm). Convert only when the magnitude is outside
    # the dBm range (-50..10); a value already in dBm passes through.
    # Unparseable values become "" and the panel stores NULL for them.
    # NOTE: the conversion is kept OUT of the :onerror blocks on purpose.
    # A :local + nested :if inside :onerror failed to parse on the live
    # router ("expected end of command"). Only a plain :set goes in
    # :onerror; the scaling happens in plain :if blocks below.
    # NOTE 2: RouterOS has NO decimal numbers — a literal like 0.01 is a
    # TIME value (10 ms), so multiplying by 0.01 yields a time, not dBm
    # (live proof 2026-12-09: 100 times 0.01 printed 00:00:01).
    # NEVER use 0.01 as a multiplier here. Instead the scaled value is
    # built as a decimal STRING ("-20.50") by inserting "." before the
    # last two digits; the panel parses numeric strings to dBm (Number()
    # in lib/network/opticalRows.js parseOpticalRows + validPower), so
    # the string posts exactly. Values already in dBm stay numbers.
    :local rxPowerDbm "";
    :local txPowerDbm "";
    :local rxNum "";
    :local txNum "";
    :onerror e in={ :set rxNum [:tonum $rxRaw]; } do={ :set rxNum ""; }
    :onerror e in={ :set txNum [:tonum $txRaw]; } do={ :set txNum ""; }
    :if ([:typeof $rxNum] = "num") do={
      :if (($rxNum < -50) or ($rxNum > 10)) do={
        :local s [:tostr $rxNum];
        :local neg false;
        :local digits $s;
        :if ([:pick $s 0 1] = "-") do={ :set neg true; :set digits [:pick $s 1 [:len $s]]; }
        :local dlen [:len $digits];
        :local whole "0";
        :local frac $digits;
        :if ($dlen > 2) do={ :set whole [:pick $digits 0 ($dlen - 2)]; :set frac [:pick $digits ($dlen - 2) $dlen]; }
        :if ($dlen = 1) do={ :set frac ("0" . $digits); }
        :local dbmStr ($whole . "." . $frac);
        :if ($neg) do={ :set dbmStr ("-" . $dbmStr); }
        :set rxPowerDbm $dbmStr;
      } else={
        :set rxPowerDbm $rxNum;
      }
    } else={
      :set rxPowerDbm "";
    }
    :if ([:typeof $txNum] = "num") do={
      :if (($txNum < -50) or ($txNum > 10)) do={
        :local s [:tostr $txNum];
        :local neg false;
        :local digits $s;
        :if ([:pick $s 0 1] = "-") do={ :set neg true; :set digits [:pick $s 1 [:len $s]]; }
        :local dlen [:len $digits];
        :local whole "0";
        :local frac $digits;
        :if ($dlen > 2) do={ :set whole [:pick $digits 0 ($dlen - 2)]; :set frac [:pick $digits ($dlen - 2) $dlen]; }
        :if ($dlen = 1) do={ :set frac ("0" . $digits); }
        :local dbmStr ($whole . "." . $frac);
        :if ($neg) do={ :set dbmStr ("-" . $dbmStr); }
        :set txPowerDbm $dbmStr;
      } else={
        :set txPowerDbm $txNum;
      }
    } else={
      :set txPowerDbm "";
    }
    # Attach the learned client MACs for this ONU (v3 automatic matching).
    :local clientMacs [:toarray ""];
    :foreach lentry in=$learnedList do={
      :local lsep2 [:find $lentry "|"];
      :if ($lsep2 != nil) do={
        :if ([:pick $lentry 0 $lsep2] = $onuId) do={
          :set clientMacs ($clientMacs, [:pick $lentry ($lsep2 + 1) [:len $lentry]]);
        }
      }
    }
    :local reading {"onuId"=$onuId;"onuMac"=$mac;"ponPort"=$ponPort;"status"="unknown";"rxPowerDbm"=$rxPowerDbm;"txPowerDbm"=$txPowerDbm;"sourceAgent"="RouterOS-SNMP-VSOL";"raw"={"snmpIndex"=$key;"statusRaw"=$statusRaw;"ponRaw"=$ponRaw;"onuIdRaw"=$onuRaw;"rxRaw"=$rxRaw;"txRaw"=$txRaw;"clientMacs"=$clientMacs}};
    :set readings ($readings, $reading);
    :set count ($count + 1);
  }
}
# Panel-root walk (audit fix, Dec 9): walk the panel's verified ONU MAC
# table too and merge any ONUs the observed root missed. Rows are keyed
# by an index suffix — PON + ONU come from its last two dot-separated
# numbers (panel indexInfo in services/olt/vsol.js), or from the flat
# 1..256 index when the suffix is a single number. A row is added only
# when neither its onuId nor its onuMac is already in $readings, so the
# same physical ONU is never posted twice. A failed panel walk never
# aborts the push — the observed-root readings still post.
:local panelCursor $panelMacRoot;
:local panelPrefix ($panelMacRoot . ".");
:local panelOk true;
:for pstep from=1 to=256 do={
  :if (!$panelOk) do={ :break; }
  :local pitem;
  :onerror err in={
    :set pitem [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=1000ms oid=$panelCursor next=yes as-value];
  } do={ :set panelOk false; }
  :if (!$panelOk) do={ :break; }
  :local prowOid ($pitem->"oid");
  :local prowType ($pitem->"type");
  :if ([:len $prowOid] = 0) do={ :break; }
  :if ([:pick $prowOid 0 [:len $panelPrefix]] != $panelPrefix) do={ :break; }
  :local pkey [:pick $prowOid [:len $panelPrefix] [:len $prowOid]];
  :if ([:len $pkey] = 0) do={ :break; }
  :set panelCursor $prowOid;
  :local pmac ($pitem->"value");
  :if (($prowType != "no-such-instance") && ([:len $pmac] > 0)) do={
    # Derive PON + ONU from the index suffix. Only a plain :set goes in
    # :onerror (see the dBm note in the main walk).
    :local ppon -1;
    :local ponu -1;
    :local pd1 [:find $pkey "."];
    :if ($pd1 = nil) do={
      :local pflat "";
      :onerror e in={ :set pflat [:tonum $pkey]; } do={ :set pflat ""; }
      :if ([:typeof $pflat] = "num") do={
        :if (($pflat >= 1) && ($pflat <= 256)) do={
          :set ppon ((($pflat - 1) / 64) + 1);
          :set ponu ((($pflat - 1) % 64) + 1);
        }
      }
    } else={
      :local pd2 [:find $pkey "." ($pd1 + 1)];
      :local pd3 nil;
      :if ($pd2 != nil) do={ :set pd3 [:find $pkey "." ($pd2 + 1)]; }
      :local pponStr "";
      :local ponuStr "";
      :if ($pd3 != nil) do={
        :set pponStr [:pick $pkey ($pd2 + 1) $pd3];
        :set ponuStr [:pick $pkey ($pd3 + 1) [:len $pkey]];
      } else={
        :if ($pd2 != nil) do={
          :set pponStr [:pick $pkey ($pd1 + 1) $pd2];
          :set ponuStr [:pick $pkey ($pd2 + 1) [:len $pkey]];
        } else={
          :set pponStr [:pick $pkey 0 $pd1];
          :set ponuStr [:pick $pkey ($pd1 + 1) [:len $pkey]];
        }
      }
      :onerror e in={ :set ppon [:tonum $pponStr]; } do={ :set ppon -1; }
      :onerror e in={ :set ponu [:tonum $ponuStr]; } do={ :set ponu -1; }
    }
    :if (($ppon >= 1) && ($ppon <= 4) && ($ponu >= 1) && ($ponu <= 64)) do={
      :local ponuId ("EPON0/" . $ppon . ":" . $ponu);
      :local pponPort ("EPON0/" . $ppon);
      # Merge: skip when this ONU (by id or by MAC) is already known.
      :local dup false;
      :foreach existing in=$readings do={
        :if ((($existing->"onuId") = $ponuId) or (($existing->"onuMac") = $pmac)) do={ :set dup true; }
      }
      :if (!$dup) do={
        :local prxResult;
        :local ptxResult;
        :local prxRaw "";
        :local ptxRaw "";
        :onerror e in={ :set prxResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($panelRxRoot . "." . $pkey) as-value]; :set prxRaw ($prxResult->"value"); } do={ :set prxRaw ""; }
        :onerror e in={ :set ptxResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=500ms oid=($panelTxRoot . "." . $pkey) as-value]; :set ptxRaw ($ptxResult->"value"); } do={ :set ptxRaw ""; }
        # Same decimal-string dBm conversion as the main walk (RouterOS
        # has no decimal numbers — never multiply by 0.01).
        :local rxPowerDbm "";
        :local txPowerDbm "";
        :local rxNum "";
        :local txNum "";
        :onerror e in={ :set rxNum [:tonum $prxRaw]; } do={ :set rxNum ""; }
        :onerror e in={ :set txNum [:tonum $ptxRaw]; } do={ :set txNum ""; }
        :if ([:typeof $rxNum] = "num") do={
          :if (($rxNum < -50) or ($rxNum > 10)) do={
            :local s [:tostr $rxNum];
            :local neg false;
            :local digits $s;
            :if ([:pick $s 0 1] = "-") do={ :set neg true; :set digits [:pick $s 1 [:len $s]]; }
            :local dlen [:len $digits];
            :local whole "0";
            :local frac $digits;
            :if ($dlen > 2) do={ :set whole [:pick $digits 0 ($dlen - 2)]; :set frac [:pick $digits ($dlen - 2) $dlen]; }
            :if ($dlen = 1) do={ :set frac ("0" . $digits); }
            :local dbmStr ($whole . "." . $frac);
            :if ($neg) do={ :set dbmStr ("-" . $dbmStr); }
            :set rxPowerDbm $dbmStr;
          } else={
            :set rxPowerDbm $rxNum;
          }
        } else={
          :set rxPowerDbm "";
        }
        :if ([:typeof $txNum] = "num") do={
          :if (($txNum < -50) or ($txNum > 10)) do={
            :local s [:tostr $txNum];
            :local neg false;
            :local digits $s;
            :if ([:pick $s 0 1] = "-") do={ :set neg true; :set digits [:pick $s 1 [:len $s]]; }
            :local dlen [:len $digits];
            :local whole "0";
            :local frac $digits;
            :if ($dlen > 2) do={ :set whole [:pick $digits 0 ($dlen - 2)]; :set frac [:pick $digits ($dlen - 2) $dlen]; }
            :if ($dlen = 1) do={ :set frac ("0" . $digits); }
            :local dbmStr ($whole . "." . $frac);
            :if ($neg) do={ :set dbmStr ("-" . $dbmStr); }
            :set txPowerDbm $dbmStr;
          } else={
            :set txPowerDbm $txNum;
          }
        } else={
          :set txPowerDbm "";
        }
        # Attach the learned client MACs for this ONU.
        :local clientMacs [:toarray ""];
        :foreach lentry in=$learnedList do={
          :local lsep2 [:find $lentry "|"];
          :if ($lsep2 != nil) do={
            :if ([:pick $lentry 0 $lsep2] = $ponuId) do={
              :set clientMacs ($clientMacs, [:pick $lentry ($lsep2 + 1) [:len $lentry]]);
            }
          }
        }
        :local preading {"onuId"=$ponuId;"onuMac"=$pmac;"ponPort"=$pponPort;"status"="unknown";"rxPowerDbm"=$rxPowerDbm;"txPowerDbm"=$txPowerDbm;"sourceAgent"="RouterOS-SNMP-VSOL";"raw"={"snmpIndex"=$pkey;"statusRaw"="unknown";"ponRaw"=$ppon;"onuIdRaw"=$ponu;"rxRaw"=$prxRaw;"txRaw"=$ptxRaw;"clientMacs"=$clientMacs}};
        :set readings ($readings, $preading);
        :set count ($count + 1);
      }
    }
  }
}
:if (!$panelOk) do={ :put "Panel-root walk failed; posting observed-root readings only."; }
:if ($count = 0) do={ :error "No ONU MAC rows found under the configured table root; nothing posted."; }
:local body [:serialize to=json value={"oltId"=$oltId;"readings"=$readings} options=json.no-string-conversion];
:local response [/tool fetch url=$apiUrl http-method=post http-header-field=("Content-Type: application/json,Authorization: Bearer " . $token) http-data=$body output=user as-value check-certificate=yes];
:local responseData ($response->"data");
:put ("FAZ OLT telemetry POST response: " . $responseData);
:log info ("FAZ OLT telemetry v2 POST response: " . $responseData);
}

# Optional scheduler (comments only — importing this file does NOT create it).
# Set the OLT collector token in the script first, then add the scheduler:
# /system scheduler add name=faz-olt-telemetry interval=5m start-time=startup on-event="/system script run faz-olt-telemetry-v2" policy=ftp,read,write,test
