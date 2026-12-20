'use strict';
const db=require('../db');

const {parseAuditFilters,auditRowsToCsv}=require('../services/auditService');
async function queryAuditLogs(req,{forExport=false}={}){
  const f=parseAuditFilters(req.query||{});
  const tenantId=Number(req.session?.tenantId||req.tenantId); if(!Number.isSafeInteger(tenantId)||tenantId<1) throw new Error('Tenant context required.');
  const where=['tenant_id=$1',...f.where.map(w=>w.replace(/\$(\d+)/g,(m,n)=>'$'+(Number(n)+1)))];
  const params=[tenantId,...f.params];
  const cols='id,tenant_id,actor_user_id,actor_username,actor_role,action,resource_type,resource_id,target_user_id,before_json,after_json,details,ip_address,created_at';
  if(forExport){
    const limit=Math.min(10000,Math.max(1,Number(req.query.limit)||5000));
    const result=await db.query(`SELECT ${cols} FROM admin_audit_logs WHERE ${where.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT $${params.length+1}`,[...params,limit]);
    return {rows:result.rows};
  }
  const total=await db.query(`SELECT COUNT(*)::int AS total FROM admin_audit_logs WHERE ${where.join(' AND ')}`,params);
  const result=await db.query(`SELECT ${cols} FROM admin_audit_logs WHERE ${where.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`,[...params,f.pageSize,f.offset]);
  return {rows:result.rows,total:total.rows[0]?.total||0,page:f.page,pageSize:f.pageSize};
}
async function listAuditLogs(req,res){
  try{
    const data=await queryAuditLogs(req);
    return res.json({success:true,logs:data.rows,total:data.total,page:data.page,pageSize:data.pageSize,totalPages:Math.max(1,Math.ceil(data.total/data.pageSize))});
  }catch(error){console.error('[Security] Audit log query failed:',error.message);return res.status(500).json({success:false,message:'Unable to load audit logs.'});}
}
async function exportAuditLogs(req,res){
  try{
    const data=await queryAuditLogs(req,{forExport:true});
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="audit-logs.csv"');
    return res.send(auditRowsToCsv(data.rows));
  }catch(error){console.error('[Security] Audit export failed:',error.message);return res.status(500).json({success:false,message:'Unable to export audit logs.'});}
}
async function listTickets(req,res){
  try{
    const role=req.auth?.role;
    const category=String(req.query?.category||'all').trim().toLowerCase();
    if(!['all','general','software','website','customer'].includes(category))return res.status(400).json({success:false,message:'Invalid ticket category.'});
    const {positiveId,requestTenantId}=require('../utils/customerIdentity');
    const customerId=positiveId(req.query?.customer_id);
    if(req.query?.customer_id!==undefined && !customerId)return res.status(400).json({success:false,message:'Invalid customer_id.'});
    let tenantId;try{tenantId=requestTenantId(req);}catch(e){return res.status(403).json({success:false,message:e.message});} const params=[tenantId]; const where=['t.tenant_id=$1'];
    if(category==='customer'){where.push("t.category IN ('red_light_los','slow_speed','no_internet','router_wifi_setup','billing_other')");}
    else if(category!=='all'){params.push(category);where.push(`t.category=$${params.length}`);}
    if(Number.isSafeInteger(customerId)&&customerId>0){params.push(customerId);where.push(`t.customer_id=$${params.length}`);}
    if(role==='staff'){
      if(!req.session.userId)return res.json({success:true,tickets:[]});
      params.push(req.session.userId);where.push(`t.assigned_to_user_id=$${params.length}`);
    }
    const result=await db.query('SELECT t.id,t.title,t.description,t.category,t.status,t.priority,t.customer_id,t.customer_username,t.admin_note,t.assigned_to_user_id,t.dispatch_status,t.assigned_staff_name,t.assigned_at,t.completed_at,t.completion_note,u.username AS assigned_to_username,c.full_name AS customer_name,c.phone AS customer_phone,c.zone_id,c.sub_zone,c.status AS customer_status,t.created_by,t.created_at,t.updated_at FROM support_tickets t LEFT JOIN admin_users u ON u.id=t.assigned_to_user_id AND u.tenant_id=t.tenant_id LEFT JOIN customers c ON c.id=t.customer_id AND c.tenant_id=t.tenant_id '+(where.length?'WHERE '+where.join(' AND '):'')+' ORDER BY CASE t.status WHEN \'open\' THEN 0 WHEN \'in_progress\' THEN 1 ELSE 2 END,t.created_at DESC LIMIT 300',params);
    return res.json({success:true,category,tickets:result.rows});
  }catch(error){console.error('[Security] Ticket list failed:',error.message);return res.status(500).json({success:false,message:'Unable to load support tickets.'});}
}
// Read-only incident projection. Do not call the outage evaluator or notification pipeline.
async function listNetworkIncidents(req,res){
  const tenantId=Number(req.session?.tenantId ?? req.tenantId);
  if(!Number.isSafeInteger(tenantId)||tenantId<1||
     (req.tenantId!=null && Number(req.tenantId)!==tenantId)){
    return res.status(403).json({success:false,message:'Tenant context required.'});
  }
  const staffOnly=req.auth?.role==='staff';
  const staffId=staffOnly?Number(req.session?.userId):null;
  if(staffOnly&&(!Number.isSafeInteger(staffId)||staffId<1)){
    return res.status(403).json({success:false,message:'Staff context required.'});
  }
  try{
    // Splitter events store the label, not the PON. Resolve their ports from
    // the same tenant's saved ONU inventory; never infer a port from a label.
    const {rows}=await db.query(`
      SELECT DISTINCT e.id,e.olt_device_id,d.name AS olt_name,e.scope_type,e.scope_key,
        e.status,e.offline_count AS affected_onus,e.total_count,e.created_at AS detected_at,e.resolved_at,
        i.pon_port,i.splitter_label,t.id AS ticket_id,t.title AS ticket_title,t.status AS ticket_status,
        t.priority AS ticket_priority,c.id AS customer_id,c.username AS customer_username
      FROM olt_outage_events e
      JOIN network_devices d ON d.id=e.olt_device_id AND d.tenant_id=$1
      LEFT JOIN olt_onu_inventory i ON i.olt_device_id=e.olt_device_id AND i.tenant_id=$1
        AND ((e.scope_type='pon' AND TRIM(i.pon_port)=e.scope_key)
          OR (e.scope_type='splitter' AND TRIM(i.splitter_label)=e.scope_key))
      LEFT JOIN customers c ON c.tenant_id=$1 AND (
        (i.onu_mac IS NOT NULL AND LOWER(TRIM(c.onu_mac))=LOWER(i.onu_mac::text))
        OR (NULLIF(TRIM(i.onu_serial),'') IS NOT NULL AND LOWER(TRIM(c.onu_serial))=LOWER(TRIM(i.onu_serial)))
      )
      LEFT JOIN support_tickets t ON t.tenant_id=$1 AND t.status IN ('open','in_progress')
        AND ($2::bigint IS NULL OR t.assigned_to_user_id=$2)
        AND (t.customer_id=c.id OR (t.customer_id IS NULL AND LOWER(t.customer_username)=LOWER(c.username)))
      WHERE e.tenant_id=$1 AND (e.status='active' OR (e.status='resolved' AND e.resolved_at>=NOW()-INTERVAL '7 days'))
      ORDER BY e.status,e.created_at DESC,e.id DESC`,[tenantId,staffId]);
    const incidents=new Map();
    for(const row of rows){
      if(!incidents.has(row.id)){
        const {pon_port,splitter_label,ticket_id,ticket_title,ticket_status,ticket_priority,customer_id,customer_username,...event}=row;
        incidents.set(row.id,{...event,pon_ports:[],splitter_labels:[],linked_tickets:[]});
      }
      const incident=incidents.get(row.id);
      const port=row.scope_type==='pon'?row.scope_key:row.pon_port;
      const label=row.scope_type==='splitter'?row.scope_key:row.splitter_label;
      if(port&&!incident.pon_ports.includes(port))incident.pon_ports.push(port);
      if(label&&!incident.splitter_labels.includes(label))incident.splitter_labels.push(label);
      if(row.ticket_id!=null&&!incident.linked_tickets.some(t=>t.id===row.ticket_id)){
        incident.linked_tickets.push({id:row.ticket_id,title:row.ticket_title,status:row.ticket_status,
          priority:row.ticket_priority,customer_id:row.customer_id,customer_username:row.customer_username});
      }
    }
    const all=[...incidents.values()].map(incident=>({...incident,linked_open_ticket_count:incident.linked_tickets.length}));
    const active=all.filter(e=>e.status==='active');
    const recent=all.filter(e=>e.status==='resolved');
    return res.json({success:true,active,recent,summary:{
      active_outages:active.length,
      affected_onus:active.reduce((sum,e)=>sum+Number(e.affected_onus||0),0),
      linked_open_tickets:new Set(all.flatMap(e=>e.linked_tickets.map(t=>t.id))).size,
      resolved_7d:recent.length
    }});
  }catch(error){
    console.error('[Security] Network incidents list failed:',error.message);
    return res.status(500).json({success:false,message:'Unable to load network incidents.'});
  }
}
async function createTicket(req,res){
  const title=String(req.body?.title||'').trim(),description=String(req.body?.description||'').trim();
  const priority=String(req.body?.priority||'normal').toLowerCase();
  const category=String(req.body?.category||'general').trim().toLowerCase();
  const customerUsername=String(req.body?.customer_username||'').trim()||null;
  const assigned= req.body?.assigned_to_user_id ? Number(req.body.assigned_to_user_id) : null; const tenantId=Number(req.session?.tenantId||req.tenantId); const customerId=req.body?.customer_id?Number(req.body.customer_id):null;
  if(title.length<3||title.length>180||description.length<3||description.length>10000)return res.status(400).json({success:false,message:'Title and description are required.'});
  if(!['low','normal','high','urgent'].includes(priority))return res.status(400).json({success:false,message:'Invalid priority.'});
  if(!['general','software','website'].includes(category))return res.status(400).json({success:false,message:'Invalid ticket category.'});
  try{
    if(assigned){
      const staff=await db.query("SELECT id FROM admin_users WHERE id=$1 AND role='staff' AND status='active'",[assigned]);
      if(!staff.rows.length)return res.status(400).json({success:false,message:'Select an active staff account.'});
    }
    const result=await db.query("INSERT INTO support_tickets(tenant_id,customer_id,title,description,category,status,priority,customer_username,assigned_to_user_id,created_by) VALUES($1,$2,$3,$4,$5,'open',$6,$7,$8,$9) RETURNING id,title,description,category,status,priority,customer_username,assigned_to_user_id,created_by,created_at,updated_at",[tenantId,customerId,title,description,category,priority,customerUsername,assigned,req.session.adminUser||'admin']);
    await db.query('INSERT INTO admin_audit_logs(actor_user_id,actor_username,actor_role,action,details,ip_address) VALUES($1,$2,$3,$4,$5::jsonb,$6)',[req.session.userId||null,req.session.adminUser||'admin',req.auth?.role||'super_admin','support_ticket_created',JSON.stringify({ticket_id:result.rows[0].id,title}),String(req.ip||'').slice(0,64)||null]).catch(()=>{});
    return res.status(201).json({success:true,ticket:result.rows[0]});
  }catch(error){console.error('[Security] Ticket creation failed:',error.message);return res.status(500).json({success:false,message:'Unable to create support ticket.'});}
}
// Customer tickets (the 5 Self-Care categories) move forward
// open -> in_progress -> resolved; 'closed' is the admin-only close from any
// status. Re-saving the same status is always allowed so an admin can edit
// the note without changing the status. Staff tickets (general/software/
// website) keep the old behaviour: any of the four statuses.
const CUSTOMER_TICKET_CATEGORIES=['red_light_los','slow_speed','no_internet','router_wifi_setup','billing_other'];
const CUSTOMER_TICKET_CATEGORY_LABELS={red_light_los:'Red Light (LOS)',slow_speed:'Slow Speed',no_internet:'No Internet',router_wifi_setup:'Router / Wi-Fi Setup',billing_other:'Billing / Other'};
const CUSTOMER_TICKET_NEXT_STATUS={open:['in_progress','closed'],in_progress:['resolved','closed'],resolved:['closed'],closed:[]};
const CUSTOMER_TICKET_STATUS_LABELS={open:'Open',in_progress:'In Progress',resolved:'Resolved',closed:'Closed'};
async function updateTicket(req,res){
  const id=Number(req.params.id),status=String(req.body?.status||'').toLowerCase();
  const providedNote=req.body?.admin_note===undefined||req.body?.admin_note===null?null:String(req.body.admin_note);
  if(!Number.isSafeInteger(id)||id<1||!['open','in_progress','resolved','closed'].includes(status))return res.status(400).json({success:false,message:'Invalid ticket or status.'});
  if(providedNote!==null&&providedNote.length>2000)return res.status(400).json({success:false,message:'Admin note must be 2000 characters or less.'});
  try{
    const tenantId=require('../utils/customerIdentity').requestTenantId(req);
    const current=await db.query('SELECT id,title,category,status,admin_note,customer_id,customer_username,assigned_to_user_id FROM support_tickets WHERE id=$1 AND tenant_id=$2',[id,tenantId]);
    const ticket=current.rows[0]||null;
    if(!ticket)return res.status(404).json({success:false,message:'Ticket not found.'});
    // assigned_to_user_id omitted = keep the current assignee; null/'' = unassign.
    let assigned;
    if(req.body?.assigned_to_user_id===undefined)assigned=ticket.assigned_to_user_id||null;
    else if(req.body.assigned_to_user_id===null||req.body.assigned_to_user_id==='')assigned=null;
    else assigned=Number(req.body.assigned_to_user_id);
    if(assigned!==null&&!Number.isSafeInteger(assigned))return res.status(400).json({success:false,message:'Invalid assignee.'});
    if(assigned!==null&&assigned!==ticket.assigned_to_user_id){
      const staff=await db.query("SELECT id FROM admin_users WHERE id=$1 AND tenant_id=$2 AND role='staff' AND status='active'",[assigned,tenantId]);
      if(!staff.rows.length)return res.status(400).json({success:false,message:'Select an active staff account.'});
    }
    const isCustomerTicket=CUSTOMER_TICKET_CATEGORIES.includes(ticket.category);
    if(isCustomerTicket&&ticket.status!==status&&!CUSTOMER_TICKET_NEXT_STATUS[ticket.status].includes(status))return res.status(400).json({success:false,message:'Ticket cannot move from '+ticket.status+' to '+status+'.'});
    // An omitted admin_note keeps the saved note; an explicit empty string clears it.
    const adminNote=providedNote===null?(ticket.admin_note||''):providedNote;
    const result=await db.query('UPDATE support_tickets SET status=$1,admin_note=$2,assigned_to_user_id=$3,updated_at=NOW() WHERE id=$4 AND tenant_id=$5 RETURNING id,title,category,status,admin_note,assigned_to_user_id,updated_at',[status,adminNote,assigned,id,tenantId]);
    if(!result.rows.length)return res.status(404).json({success:false,message:'Ticket not found.'});
    await db.query('INSERT INTO admin_audit_logs(actor_user_id,actor_username,actor_role,action,target_user_id,details,ip_address) VALUES($1,$2,$3,$4,NULL,$5::jsonb,$6)',[req.session.userId||null,req.session.adminUser||'admin',req.auth?.role||'super_admin','support_ticket_updated',JSON.stringify({ticket_id:id,status,assigned_to_user_id:assigned}),String(req.ip||'').slice(0,64)||null]).catch(()=>{});
    // WhatsApp status update for a ticket that belongs to a customer whose
    // status just moved to in_progress or resolved. A missing phone or an
    // unlinked WhatsApp is only logged; it never fails the update.
    const hasCustomer=(ticket.customer_id!==null&&ticket.customer_id!==undefined)||Boolean(ticket.customer_username);
    if(hasCustomer&&ticket.status!==status&&(status==='in_progress'||status==='resolved')){
      try{
        let phoneRow=null;
        if(ticket.customer_id){const byId=await db.query('SELECT phone,whatsapp_phone FROM customers WHERE id=$1 AND tenant_id=$2 LIMIT 1',[ticket.customer_id,tenantId]);phoneRow=byId.rows[0]||null;}
        if(!phoneRow&&ticket.customer_username){const byUsername=await db.query('SELECT phone,whatsapp_phone FROM customers WHERE LOWER(username)=LOWER($1) AND tenant_id=$2 LIMIT 1',[ticket.customer_username,tenantId]);phoneRow=byUsername.rows[0]||null;}
        const to=String(phoneRow?.whatsapp_phone||phoneRow?.phone||'').trim();
        if(to){
          const categoryLabel=CUSTOMER_TICKET_CATEGORY_LABELS[ticket.category]||ticket.category;
          const statusLabel=CUSTOMER_TICKET_STATUS_LABELS[status]||status;
          const note=adminNote.trim();
          const companyName=await require("../services/tenantBrand").getTenantCompanyName();
          const message=(companyName?companyName+": ":"")+'Your support ticket ('+categoryLabel+') is now '+statusLabel+'. '+(note?note+' ':'')+'Thank you!';
          await require('../services/whatsappService').sendMessage({to,message,event:'support_ticket_status'});
        }
      }catch(notifyError){console.error('[Security] Ticket WhatsApp update failed:',notifyError.message);}
    }
    return res.json({success:true,ticket:result.rows[0]});
  }catch(error){console.error('[Security] Ticket update failed:',error.message);return res.status(error.statusCode||500).json({success:false,message:'Unable to update support ticket.'});}
}
async function listStaff(req,res){
  try{const result=await db.query("SELECT id,username,email FROM admin_users WHERE tenant_id=$1 AND role='staff' AND status='active' ORDER BY username ASC",[Number(req.session?.tenantId||req.tenantId)]);return res.json({success:true,staff:result.rows});}
  catch(error){return res.status(500).json({success:false,message:'Unable to load staff list.'});}
}
async function listTechnicians(req,res){
  try{const technicians=await require('../services/dispatchService').listTechnicians({tenantId:req.tenantId});return res.json({success:true,technicians});}
  catch(error){return res.status(500).json({success:false,message:'Unable to load technicians.'});}
}
async function dispatchTicket(req,res){
  try{
    const updated=await require('../services/dispatchService').updateDispatch({
      table:'support_tickets',
      id:req.params.id,
      assignedToUserId:req.body?.assignedToUserId??req.body?.assigned_to_user_id,
      assignedStaffName:req.body?.assignedStaffName??req.body?.assigned_staff_name,
      dispatchStatus:req.body?.dispatchStatus??req.body?.dispatch_status,
      completionNote:req.body?.completionNote??req.body?.completion_note, tenantId:req.session?.tenantId||req.tenantId
    });
    return res.json({success:true,message:'Ticket dispatch updated.',ticket:updated});
  }catch(error){return res.status(error?.statusCode||500).json({success:false,message:error?.message||'Unable to update ticket dispatch.'});}
}
async function ticketDiagnosis(req,res){
  const tenantId=Number(req.session?.tenantId||req.tenantId);
  if(!Number.isSafeInteger(tenantId)||tenantId<1)return res.status(403).json({success:false,message:'Tenant context required.'});
  try{
    const t=(await db.query('SELECT * FROM support_tickets WHERE id=$1 AND tenant_id=$2',[Number(req.params.id),tenantId])).rows[0];
    if(!t)return res.status(404).json({success:false,message:'Ticket not found.'});
    let c=null;
    if(t.customer_id)c=(await db.query('SELECT c.*,z.name AS zone_name,p.name AS pop_name,r.router_name FROM customers c LEFT JOIN zones z ON z.id=c.zone_id AND z.tenant_id=c.tenant_id LEFT JOIN pops p ON p.id=c.pop_id AND p.tenant_id=c.tenant_id LEFT JOIN router_devices r ON r.id=c.router_id AND r.tenant_id=c.tenant_id WHERE c.id=$1 AND c.tenant_id=$2',[t.customer_id,tenantId])).rows[0];
    else if(t.customer_username)c=(await db.query('SELECT c.*,z.name AS zone_name,p.name AS pop_name,r.router_name FROM customers c LEFT JOIN zones z ON z.id=c.zone_id AND z.tenant_id=c.tenant_id LEFT JOIN pops p ON p.id=c.pop_id AND p.tenant_id=c.tenant_id LEFT JOIN router_devices r ON r.id=c.router_id AND r.tenant_id=c.tenant_id WHERE LOWER(c.username)=LOWER($1) AND c.tenant_id=$2',[t.customer_username,tenantId])).rows[0];
    if(!c)return res.json({success:true,diagnosis:{billing:null,location:null,pppoe:{status:'unavailable',source:'none',freshness:'unavailable'},onu:null,incident:null,hint:'Telemetry Unavailable'}});
    const expired=c.status==='expired'||(c.expiration_date&&new Date(c.expiration_date)<new Date());
    const billing={status:expired?'expired':'paid',package_name:c.package_name||c.profile,expiry_date:c.expiration_date,due_balance:c.due_amount||0};
    let pppoe={status:'unavailable',source:'pppoe_live_sessions',freshness:'unavailable'};
    try{const live=(await db.query('SELECT * FROM pppoe_live_sessions WHERE tenant_id=$1 AND LOWER(username)=LOWER($2) ORDER BY updated_at DESC LIMIT 1',[tenantId,c.username])).rows[0];
      if(live)pppoe={status:'online',source:'pppoe_live_sessions',freshness:'cached'};}catch(e){}
    let onu=null,incident=null;
    try{onu=(await db.query('SELECT i.pon_port,i.onu_id,i.status AS onu_status,i.rx_power_dbm AS rx_power,i.observed_at,d.name AS olt_name,i.olt_device_id FROM olt_onu_inventory i JOIN network_devices d ON d.id=i.olt_device_id AND d.tenant_id=i.tenant_id WHERE i.tenant_id=$1 AND i.onu_mac=$2::macaddr ORDER BY i.observed_at DESC LIMIT 1',[tenantId,c.onu_mac])).rows[0]||null;}catch(e){}
    if(onu)try{incident=(await db.query("SELECT * FROM olt_outage_events WHERE tenant_id=$1 AND olt_device_id=$2 AND status='active' AND (scope_key=$3 OR scope_type='pon') LIMIT 1",[tenantId,onu.olt_device_id,onu.pon_port])).rows[0]||null;}catch(e){}
    let hint='Customer Wi-Fi/Router';
    if(expired)hint='Billing';else if(incident)hint='Shared Fiber Incident';
    else if(pppoe.status==='unavailable')hint='Telemetry Unavailable';
    else if(pppoe.status!=='online'&&onu&&(onu.onu_status==='los'||onu.onu_status==='offline'))hint='Drop Cable / Dispatch';
    else if(pppoe.status==='online'&&onu&&Number(onu.rx_power)<-26)hint='Optical Connector';
    return res.json({success:true,diagnosis:{billing,location:{zone_name:c.zone_name,sub_zone:c.sub_zone,pop_name:c.pop_name,router_name:c.router_name},pppoe,onu,incident,hint,customer_id:c.id}});
  }catch(e){return res.status(500).json({success:false,message:'Diagnosis unavailable.'});}
}
async function fieldUpdate(req,res){
  const tenantId=Number(req.session?.tenantId||req.tenantId);
  if(!Number.isSafeInteger(tenantId)||tenantId<1)return res.status(403).json({success:false,message:'Tenant context required.'});
  const t=(await db.query('SELECT * FROM support_tickets WHERE id=$1 AND tenant_id=$2',[Number(req.params.id),tenantId])).rows[0];
  if(!t)return res.status(404).json({success:false,message:'Ticket not found.'});
  if(req.auth?.role==='staff'&&Number(t.assigned_to_user_id)!==Number(req.session.userId))return res.status(403).json({success:false,message:'Not assigned to you.'});
  try{const updated=await require('../services/dispatchService').updateDispatch({table:'support_tickets',id:t.id,tenantId,assignedToUserId:t.assigned_to_user_id,assignedStaffName:t.assigned_staff_name,dispatchStatus:req.body?.dispatch_status,completionNote:req.body?.completion_note});
    return res.json({success:true,ticket:updated});}catch(e){return res.status(e.statusCode||500).json({success:false,message:e.message});}
}
module.exports={listAuditLogs,exportAuditLogs,queryAuditLogs,listTickets,listNetworkIncidents,createTicket,updateTicket,listStaff,listTechnicians,dispatchTicket,ticketDiagnosis,fieldUpdate};
