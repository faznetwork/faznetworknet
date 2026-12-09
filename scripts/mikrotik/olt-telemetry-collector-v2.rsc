# FAZ NETWORK — V-SOL OLT read-only SNMP table-walk collector
# RouterOS v7.8+. Creates a named script only; does NOT add a scheduler.
# Replace __OLT_COLLECTOR_TOKEN__ locally before import. Never commit a real token.
# The real token lives in the Render env var OLT_COLLECTOR_TOKEN (panel server).
# Uses only SNMP GETNEXT/GET with the read-only community; no OLT/MikroTik config writes.
# Posts to https://faznetwork.com/api/olt/sync-telemetry (panel ingest endpoint).
# oltId below MUST equal the panel OLT device's Name (case-insensitive) or its
# numeric device id — otherwise the panel answers 404 "OLT device not found".
# NOTE: the OID table roots below are the values OBSERVED from this OLT; they
# differ from the panel's VSOL_EPON_OIDS (services/olt/vsol.js). That
# discrepancy was never settled by a live SNMP walk — do NOT guess new roots.

 /system script add name="faz-olt-telemetry-v2" policy=ftp,read,test source={
:local oltAddress "172.21.21.2";
:local oltPort 161;
:local community "public";
:local apiUrl "https://faznetwork.com/api/olt/sync-telemetry";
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

:if ($token = "__OLT_COLLECTOR_TOKEN__") do={ :error "Set OLT collector token before running"; }
:local descrResult [/tool snmp-get address=$oltAddress port=$oltPort version=2c community=$community tries=1 try-timeout=1000ms oid="1.3.6.1.2.1.1.1.0" as-value];
:local descr ($descrResult->"value");
:put ("OLT sysDescr: " . $descr);
:if ([:len $descr] = 0) do={ :error "No SNMP sysDescr from OLT; nothing posted."; }
:if ([:find $descr "V-SOL"] = nil) do={ :error "OLT sysDescr did not identify a V-SOL OLT; refusing to post."; }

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
    :local reading {"onuId"=$onuId;"onuMac"=$mac;"ponPort"=$ponPort;"status"="unknown";"rxPowerDbm"=$rxPowerDbm;"txPowerDbm"=$txPowerDbm;"sourceAgent"="RouterOS-SNMP-VSOL";"raw"={"snmpIndex"=$key;"statusRaw"=$statusRaw;"ponRaw"=$ponRaw;"onuIdRaw"=$onuRaw;"rxRaw"=$rxRaw;"txRaw"=$txRaw}};
    :set readings ($readings, $reading);
    :set count ($count + 1);
  }
}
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
