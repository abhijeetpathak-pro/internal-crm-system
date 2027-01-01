const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const pool = require('../db');
const { requireLogin } = require('../middleware/auth');
const { jsPDF } = require(path.join(__dirname, '..', 'public', 'js', 'jspdf.umd.min.js'));
const autoTable = require(path.join(__dirname, '..', 'public', 'js', 'jspdf.plugin.autotable.min.js'));

// ✅ Global auth guard for this router
router.use(requireLogin);

// ======================== MULTER CONFIG ========================
const fs = require('fs');

const uploadDir = path.join(__dirname, '..', 'uploads', 'cvs');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_');
    cb(null, `${Date.now()}-${safe}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.pdf', '.doc', '.docx'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) cb(null, true);
    else cb(new Error('Only PDF, DOC, DOCX files are allowed'));
  }
});

// ======================== CONSTANTS ========================
const REQ_STATUSES = ['Open', 'Hold'];
const PIPELINE_STAGES = ['SR', 'L1', 'L2', 'Select', 'Reject'];

// ======================== HELPER FUNCTIONS ========================
function sanitizeToken(str) {
  return (str || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

async function generateUid(conn, { vendorCode, resourceName, technology }) {
  const nameToken = sanitizeToken(resourceName);
  const techToken = sanitizeToken(technology);
  const exactBase = `${vendorCode}-${nameToken}-${techToken}`;
  const namePrefix = `${vendorCode}-${nameToken}-`;

  const [rows] = await conn.query(
    'SELECT unique_uid FROM crm_resources WHERE unique_uid LIKE ? FOR UPDATE',
    [`${namePrefix}%`]
  );

  const existing = rows.find(row => row.unique_uid.startsWith(`${exactBase}-`));
  if (existing) {
    return { duplicate: true, existingUid: existing.unique_uid };
  }

  let max = 0;
  for (const row of rows) {
    const parts = row.unique_uid.split('-');
    const n = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(n) && n > max) max = n;
  }
  return { duplicate: false, uid: `${exactBase}-${max + 1}` };
}

async function refreshResourceAvailability(conn, resourceId) {
  if (!resourceId) return;
  const [[{ activeCount }]] = await conn.query(
    `SELECT COUNT(*) AS activeCount FROM crm_requirement_resources
     WHERE resource_id = ? AND stage NOT IN ('Reject')`,
    [resourceId]
  );
  const [[{ reqCount }]] = await conn.query(
    `SELECT COUNT(*) AS reqCount FROM crm_requirements
     WHERE resource_id = ? AND status != 'Closed'`,
    [resourceId]
  );
  if (activeCount === 0 && reqCount === 0) {
    await conn.query("UPDATE crm_resources SET status='Available' WHERE id=? AND status='Mapped'", [resourceId]);
  }
}

// ======================== GET ALL REQUIREMENTS (LIST) ========================
router.get('/', async (req, res) => {
  try {
    const [requirements] = await pool.query(`
      SELECT r.*, 
             c.company_name AS client_name,
             u.name AS submitted_by_name,
             r.is_shared,
             r.location,
             r.share_status,
             (
               SELECT COUNT(*) FROM crm_requirement_resources rr 
               WHERE rr.requirement_id = r.id AND rr.stage != 'Reject'
             ) AS mapped_profile_count
      FROM crm_requirements r
      LEFT JOIN crm_clients c ON r.client_id = c.id
      LEFT JOIN crm_users u ON r.created_by = u.id
      ORDER BY r.id DESC
    `);

    const groupsMap = {};
    requirements.forEach(reqItem => {
      const dateKey = reqItem.created_at ? new Date(reqItem.created_at).toISOString().split('T')[0] : 'Other';
      const label = reqItem.created_at ? new Date(reqItem.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'LONG', year: 'numeric' }).toUpperCase() : 'OTHER';

      if (!groupsMap[dateKey]) {
        groupsMap[dateKey] = { key: dateKey, label: label, requirements: [] };
      }
      groupsMap[dateKey].requirements.push(reqItem);
    });

    const groups = Object.values(groupsMap);

    res.render('requirements/list', {
      user: req.session.user,
      active: 'requirements',
      groups: groups,
      requirements: requirements
    });
  } catch (err) {
    console.error('Error fetching requirements list:', err);
    res.status(500).send('Server Error');
  }
});

// ============================== SHARE REQUIREMENT DETAIL / API ===============
router.get('/share/:id', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT r.*, c.company_name AS client_name 
      FROM crm_requirements r
      LEFT JOIN crm_clients c ON r.client_id = c.id
      WHERE r.id = ?
    `, [req.params.id]);

    if (!rows.length) return res.status(404).send('Requirement not found');

    const requirement = rows[0];
    res.render('requirements/public-share', { requirement });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// ======================== GET RECENT REQUIREMENTS (DASHBOARD) ========================
router.get('/recent', async (req, res) => {
  try {
    const user = req.session.user;
    const ownFilter = user && user.role === 'emp' ? ' WHERE r.created_by = ?' : '';
    const ownParams = user && user.role === 'emp' ? [user.id] : [];
    const [rows] = await pool.query(`
      SELECT r.id, r.title, r.status, r.budget, r.created_at, c.company_name
      FROM crm_requirements r
      LEFT JOIN crm_clients c ON r.client_id = c.id
      ${ownFilter}
      ORDER BY r.created_at DESC
      LIMIT 5
    `, ownParams);
    res.json(rows);
  } catch (err) {
    console.error('Recent requirements error:', err);
    res.status(500).json([]);
  }
});

// ======================== HELPER FUNCTIONS FOR CSV ========================
function escapeCsv(val) {
  if (val === null || val === undefined) return '""';
  const str = String(val).replace(/"/g, '""');
  return `"${str}"`;
}

function formatCsvDate(d) {
  if (!d) return '';
  const date = new Date(d);
  if (isNaN(date.getTime())) return String(d);
  const pad = n => String(n).padStart(2, '0');
  const day = pad(date.getDate());
  const month = pad(date.getMonth() + 1);
  const year = date.getFullYear();
  const hours = pad(date.getHours());
  const mins = pad(date.getMinutes());
  const secs = pad(date.getSeconds());
  return `${day}-${month}-${year} ${hours}:${mins}:${secs}`;
}

function requireTrackAccess(req, res, next) {
  const user = req.session.user;
  if (!user || (user.role !== 'admin' && user.role !== 'super_admin')) {
    if (req.xhr || req.headers.accept?.indexOf('json') > -1 || req.path.includes('/export-data')) {
      return res.status(403).json({ success: false, message: 'Access Denied: Only Admin and Super Admin can access export.' });
    }
    return res.status(403).send('Access Denied: Only Admin and Super Admin can access track reports.');
  }
  next();
}

// ======================== EXPORT DATA (JSON for PDF generation) ========================
router.get('/export-data', requireTrackAccess, async (req, res) => {
  try {
    const user = req.session.user;
    const { status, share_status, search, from_date, to_date } = req.query;

    let sql = `
      SELECT r.id, r.title, r.status, r.budget, r.location, r.is_shared, r.created_at,
             c.company_name AS client_name,
             p.poc_name,
             p.poc_phone,
             p.poc_email,
             u.name AS submitted_by_name,
             (
               SELECT COUNT(*) FROM crm_requirement_resources rr 
               WHERE rr.requirement_id = r.id AND rr.stage != 'Reject'
             ) AS mapped_profile_count
      FROM crm_requirements r
      LEFT JOIN crm_clients c ON r.client_id = c.id
      LEFT JOIN crm_pocs p ON r.poc_id = p.id
      LEFT JOIN crm_users u ON r.created_by = u.id
    `;

    const whereClauses = [];
    const params = [];

    if (user && user.role === 'emp') {
      whereClauses.push('r.created_by = ?');
      params.push(user.id);
    }

    if (status && status !== 'all') {
      whereClauses.push('r.status = ?');
      params.push(status);
    }

    if (share_status === 'shared') {
      whereClauses.push('r.is_shared = 1');
    } else if (share_status === 'not_shared') {
      whereClauses.push('(r.is_shared = 0 OR r.is_shared IS NULL)');
    }

    if (from_date && from_date.trim()) {
      whereClauses.push('DATE(r.created_at) >= ?');
      params.push(from_date.trim());
    }

    if (to_date && to_date.trim()) {
      whereClauses.push('DATE(r.created_at) <= ?');
      params.push(to_date.trim());
    }

    if (search && search.trim()) {
      whereClauses.push('(r.title LIKE ? OR c.company_name LIKE ? OR r.location LIKE ?)');
      const s = `%${search.trim()}%`;
      params.push(s, s, s);
    }

    if (whereClauses.length > 0) {
      sql += ' WHERE ' + whereClauses.join(' AND ');
    }

    sql += ' ORDER BY r.id DESC';

    const [rows] = await pool.query(sql, params);
    res.json({ success: true, count: rows.length, data: rows });
  } catch (err) {
    console.error('API Export Data Error:', err);
    res.status(500).json({ success: false, message: 'Database error: ' + err.message });
  }
});

// ======================== EXPORT CSV (PLACED BEFORE /:id TO AVOID CONFLICT) ========================
router.get('/export-csv', requireTrackAccess, async (req, res) => {
  try {
    const user = req.session.user;
    const { status, share_status, search, from_date, to_date } = req.query;

    let sql = `
      SELECT r.id, r.title, r.status, r.budget, r.location, r.is_shared, r.created_at,
             c.company_name AS client_name,
             p.poc_name,
             p.poc_phone,
             p.poc_email,
             u.name AS submitted_by_name,
             (
               SELECT COUNT(*) FROM crm_requirement_resources rr 
               WHERE rr.requirement_id = r.id AND rr.stage != 'Reject'
             ) AS mapped_profile_count
      FROM crm_requirements r
      LEFT JOIN crm_clients c ON r.client_id = c.id
      LEFT JOIN crm_pocs p ON r.poc_id = p.id
      LEFT JOIN crm_users u ON r.created_by = u.id
    `;

    const whereClauses = [];
    const params = [];

    if (user && user.role === 'emp') {
      whereClauses.push('r.created_by = ?');
      params.push(user.id);
    }

    if (status && status !== 'all') {
      whereClauses.push('r.status = ?');
      params.push(status);
    }

    if (share_status === 'shared') {
      whereClauses.push('r.is_shared = 1');
    } else if (share_status === 'not_shared') {
      whereClauses.push('(r.is_shared = 0 OR r.is_shared IS NULL)');
    }

    if (from_date && from_date.trim()) {
      whereClauses.push('DATE(r.created_at) >= ?');
      params.push(from_date.trim());
    }

    if (to_date && to_date.trim()) {
      whereClauses.push('DATE(r.created_at) <= ?');
      params.push(to_date.trim());
    }

    if (search && search.trim()) {
      whereClauses.push('(r.title LIKE ? OR c.company_name LIKE ? OR r.location LIKE ?)');
      const s = `%${search.trim()}%`;
      params.push(s, s, s);
    }

    if (whereClauses.length > 0) {
      sql += ' WHERE ' + whereClauses.join(' AND ');
    }

    sql += ' ORDER BY r.id DESC';

    const [rows] = await pool.query(sql, params);

    const candidateMap = new Map();
    if (rows.length > 0) {
      try {
        const reqIds = rows.map(r => r.id);
        const [candidateRows] = await pool.query(
          `SELECT rr.requirement_id, rr.stage, res.resource_name, res.unique_uid
           FROM crm_requirement_resources rr
           JOIN crm_resources res ON res.id = rr.resource_id
           WHERE rr.requirement_id IN (?)
           ORDER BY rr.id ASC`,
          [reqIds]
        );
        for (const c of candidateRows) {
          if (!candidateMap.has(c.requirement_id)) {
            candidateMap.set(c.requirement_id, []);
          }
          candidateMap.get(c.requirement_id).push(`${c.resource_name || 'Candidate'} (${c.stage})`);
        }
      } catch (mapErr) {
        console.warn('Candidate tracking mapping skipped:', mapErr.message);
      }
    }

    const headers = [
      'Requirement ID',
      'Title',
      'Client',
      'POC Name',
      'POC Phone',
      'Location',
      'Status',
      'Budget',
      'Profile Shared Status',
      'Mapped Profiles Count',
      'Candidate Stages Tracking',
      'Submitted By',
      'Created Date'
    ];

    const csvLines = [headers.map(escapeCsv).join(',')];

    for (const row of rows) {
      const sharedStatus = row.is_shared == 1 ? 'Shared' : 'Not Shared';
      const createdDate = formatCsvDate(row.created_at);
      const candidates = (candidateMap.get(row.id) || []).join('; ');

      const line = [
        `#${row.id}`,
        row.title || '',
        row.client_name || '',
        row.poc_name || '',
        row.poc_phone || '',
        row.location || '',
        row.status || 'Open',
        row.budget || '',
        sharedStatus,
        row.mapped_profile_count || 0,
        candidates,
        row.submitted_by_name || '',
        createdDate
      ].map(escapeCsv).join(',');

      csvLines.push(line);
    }

    const BOM = '\uFEFF';
    const csvContent = BOM + csvLines.join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="requirements_tracking_report.csv"');
    return res.status(200).send(csvContent);

  } catch (err) {
    console.error('CSV Export Error:', err);
    res.status(500).send('Failed to generate CSV file: ' + err.message);
  }
});

// ======================== EXPORT PDF (PLACED BEFORE /:id TO AVOID CONFLICT) ========================
router.get('/export-pdf', requireTrackAccess, async (req, res) => {
  try {
    const user = req.session.user;
    const { status, share_status, search, from_date, to_date } = req.query;

    let sql = `
      SELECT r.id, r.title, r.status, r.budget, r.location, r.is_shared, r.created_at,
             c.company_name AS client_name,
             p.poc_name,
             p.poc_phone,
             p.poc_email,
             u.name AS submitted_by_name,
             (
               SELECT COUNT(*) FROM crm_requirement_resources rr 
               WHERE rr.requirement_id = r.id AND rr.stage != 'Reject'
             ) AS mapped_profile_count
      FROM crm_requirements r
      LEFT JOIN crm_clients c ON r.client_id = c.id
      LEFT JOIN crm_pocs p ON r.poc_id = p.id
      LEFT JOIN crm_users u ON r.created_by = u.id
    `;

    const whereClauses = [];
    const params = [];

    if (user && user.role === 'emp') {
      whereClauses.push('r.created_by = ?');
      params.push(user.id);
    }

    if (status && status !== 'all') {
      whereClauses.push('r.status = ?');
      params.push(status);
    }

    if (share_status === 'shared') {
      whereClauses.push('r.is_shared = 1');
    } else if (share_status === 'not_shared') {
      whereClauses.push('(r.is_shared = 0 OR r.is_shared IS NULL)');
    }

    if (from_date && from_date.trim()) {
      whereClauses.push('DATE(r.created_at) >= ?');
      params.push(from_date.trim());
    }

    if (to_date && to_date.trim()) {
      whereClauses.push('DATE(r.created_at) <= ?');
      params.push(to_date.trim());
    }

    if (search && search.trim()) {
      whereClauses.push('(r.title LIKE ? OR c.company_name LIKE ? OR r.location LIKE ?)');
      const s = `%${search.trim()}%`;
      params.push(s, s, s);
    }

    if (whereClauses.length > 0) {
      sql += ' WHERE ' + whereClauses.join(' AND ');
    }

    sql += ' ORDER BY r.id DESC';

    const [rows] = await pool.query(sql, params);

    const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.setTextColor(192, 57, 43);
    doc.text('CWA CRM — Requirements Tracking Report', 30, 32);

    const shareLabel = share_status === 'shared' ? 'Shared Only' : (share_status === 'not_shared' ? 'Not Shared Only' : 'All Requirements');
    const dateLabel = (from_date || to_date) ? `${from_date || 'Start'} to ${to_date || 'Present'}` : 'All Dates';
    const genDate = new Date().toLocaleString('en-IN');

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(90, 90, 90);
    doc.text(`Filter: ${shareLabel}   |   Date Range: ${dateLabel}   |   Total Records: ${rows.length}   |   Generated: ${genDate}`, 30, 46);

    const headers = [['ID', 'Title', 'Client', 'POC', 'Location', 'Status', 'Budget', 'Shared', 'Profiles', 'Submitted By', 'Date']];

    const tableRows = rows.map(r => {
      const sharedText = r.is_shared == 1 ? 'Shared' : 'Not Shared';
      const dateStr = r.created_at ? new Date(r.created_at).toLocaleDateString('en-IN') : '—';
      const pocInfo = [r.poc_name, r.poc_phone].filter(Boolean).join(' - ') || '—';
      return [
        `#${r.id}`,
        r.title || '—',
        r.client_name || '—',
        pocInfo,
        r.location || '—',
        r.status || 'Open',
        r.budget || '—',
        sharedText,
        String(r.mapped_profile_count || 0),
        r.submitted_by_name || '—',
        dateStr
      ];
    });

    autoTable.default(doc, {
      startY: 56,
      head: headers,
      body: tableRows,
      theme: 'striped',
      tableWidth: 'auto',
      headStyles: {
        fillColor: [192, 57, 43],
        textColor: 255,
        fontSize: 8.5,
        fontStyle: 'bold'
      },
      styles: {
        fontSize: 7.5,
        cellPadding: 3.5,
        overflow: 'linebreak'
      },
      columnStyles: {
        0: { cellWidth: 35 },
        5: { cellWidth: 45 },
        7: { cellWidth: 55 },
        8: { cellWidth: 40, halign: 'center' },
        10: { cellWidth: 60 }
      },
      alternateRowStyles: { fillColor: [250, 250, 251] },
      margin: { left: 30, right: 30, bottom: 30 },
      didDrawPage: function (data) {
        doc.setFontSize(8);
        doc.setTextColor(150);
        const pageStr = 'Page ' + doc.internal.getNumberOfPages();
        doc.text(pageStr, doc.internal.pageSize.width - 60, doc.internal.pageSize.height - 15);
      }
    });

    const pdfBuffer = Buffer.from(doc.output('arraybuffer'));

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="requirements_tracking_report.pdf"');
    res.setHeader('Content-Length', pdfBuffer.length);
    return res.status(200).send(pdfBuffer);

  } catch (err) {
    console.error('PDF Export Error:', err);
    res.status(500).send('Failed to generate PDF file: ' + err.message);
  }
});

// ======================== GET REQUIREMENT DETAIL / API ========================
router.get('/:id', async (req, res) => {
  const reqId = req.params.id;

  try {
    const [reqRows] = await pool.query(`
      SELECT r.*, 
             c.company_name,
             c.id AS client_id,
             p.poc_name,
             p.id AS poc_id,
             r.is_shared,
             r.location,
             res.id AS mapped_resource_id,
             res.resource_name AS mapped_resource_name,
             res.unique_uid AS mapped_uid
      FROM crm_requirements r
      LEFT JOIN crm_clients c ON r.client_id = c.id
      LEFT JOIN crm_pocs p ON r.poc_id = p.id
      LEFT JOIN crm_resources res ON r.resource_id = res.id
      WHERE r.id = ?
    `, [reqId]);

    if (!reqRows.length) {
      if (req.xhr || req.headers.accept?.indexOf('json') > -1 || req.originalUrl.startsWith('/api/')) {
        return res.status(404).json({ error: 'Requirement not found' });
      }
      return res.status(404).send('Requirement not found');
    }

    const requirement = reqRows[0];

    if (req.xhr || req.headers.accept?.indexOf('json') > -1 || req.originalUrl.startsWith('/api/')) {
      const [clients] = await pool.query('SELECT id, company_name FROM crm_clients ORDER BY company_name');
      const [pocs] = await pool.query('SELECT id, poc_name, client_id FROM crm_pocs ORDER BY poc_name');

      return res.json({
        requirement: {
          ...requirement,
          location: requirement.location || ''
        },
        clients,
        pocs
      });
    }

    const [activity] = await pool.query(`
      SELECT a.*, u.name AS created_by_name,
             res.resource_name, res.unique_uid
      FROM crm_activity_logs a
      LEFT JOIN crm_users u ON a.created_by = u.id
      LEFT JOIN crm_resources res ON a.ref_resource_id = res.id
      WHERE a.entity_type = 'requirement' AND a.entity_id = ?
      ORDER BY a.created_at DESC
    `, [reqId]);

    const [resourcesSent] = await pool.query(`
      SELECT rr.id AS rr_id, rr.stage, rr.requirement_id,
             res.id AS id, res.id AS resource_id, res.resource_name, res.skills, res.unique_uid,
             v.vendor_name
        FROM crm_requirement_resources rr
      JOIN crm_resources res ON rr.resource_id = res.id
      LEFT JOIN crm_vendors v ON res.vendor_id = v.id
      WHERE rr.requirement_id = ?
      ORDER BY rr.created_at DESC
    `, [reqId]);

    res.render('requirements/detail', {
      user: req.session.user,
      active: 'requirements',
      requirement: requirement,
      activity: activity,
      resourcesSent: resourcesSent
    });

  } catch (err) {
    console.error('Error fetching requirement details:', err);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1 || req.originalUrl.startsWith('/api/')) {
      return res.status(500).json({ error: 'Server Error: ' + err.message });
    }
    res.status(500).send('Server Error');
  }
});

// ======================== CREATE NEW REQUIREMENT ========================
router.post('/', async (req, res) => {
  const { client_id, poc_id, title, jd, status, budget, r_location } = req.body;
  if (!client_id || !title) return res.status(400).json({ error: 'client_id and title are required.' });
  const finalStatus = status && REQ_STATUSES.includes(status) ? status : 'Open';
  try {
    const [r] = await pool.query(
      'INSERT INTO crm_requirements (client_id, poc_id, title, jd, status, budget, location, created_by, is_shared) VALUES (?,?,?,?,?,?,?,?,?)',
      [client_id, poc_id || null, title, jd || null, finalStatus, budget || null, r_location || null, req.session.user.id, 0]
    );
    res.status(201).json({ id: r.insertId });
  } catch (err) {
    console.error('Create error:', err);
    res.status(500).json({ error: 'Failed to create requirement. ' + err.message });
  }
});

// ======================== UPDATE REQUIREMENT ========================
router.put('/:id', async (req, res) => {
  const { client_id, poc_id, title, jd, status, budget, r_location } = req.body;

  if (!title) {
    return res.status(400).json({ success: false, error: 'title is required.' });
  }

  const finalStatus = status && REQ_STATUSES.includes(status) ? status : 'Open';

  try {
    const user = req.session.user;
    if (user && user.role === 'emp') {
      const [owner] = await pool.query('SELECT created_by FROM crm_requirements WHERE id=?', [req.params.id]);
      if (!owner.length) return res.status(404).json({ success: false, error: 'Not found.' });
      if (owner[0].created_by !== user.id) return res.status(403).json({ success: false, error: 'Permission denied.' });
    }

    await pool.query(
      'UPDATE crm_requirements SET client_id=?, poc_id=?, title=?, jd=?, status=?, budget=?, location=? WHERE id=?',
      [client_id || null, poc_id || null, title, jd || null, finalStatus, budget || null, r_location || null, req.params.id]
    );

    res.json({ success: true, message: 'Requirement updated successfully!' });
  } catch (err) {
    console.error('PUT requirement error:', err);
    res.status(500).json({ success: false, error: 'Failed to update requirement. ' + err.message });
  }
});

// ======================== TOGGLE URGENT ========================
router.post('/:id/toggle-urgent', async (req, res) => {
  const reqId = req.params.id;
  const { is_urgent } = req.body;

  try {
    const user = req.session.user;
    const [rows] = await pool.query('SELECT id, created_by FROM crm_requirements WHERE id = ?', [reqId]);
    if (!rows.length) {
      return res.status(404).json({ error: 'Requirement not found.' });
    }
    if (user && user.role === 'emp' && rows[0].created_by !== user.id) {
      return res.status(403).json({ error: 'Permission denied.' });
    }

    const urgentVal = (is_urgent === '1' || is_urgent === 1 || is_urgent === true) ? 1 : 0;
    await pool.query('UPDATE crm_requirements SET is_urgent = ? WHERE id = ?', [urgentVal, reqId]);

    const message = urgentVal
      ? '⚡ Requirement marked as Urgent (Pinned)'
      : 'Urgent pin removed from requirement';
    await pool.query(
      `INSERT INTO crm_activity_logs (entity_type, entity_id, note, created_by)
       VALUES ('requirement', ?, ?, ?)`,
      [reqId, message, user ? user.id : null]
    );

    res.json({
      ok: true,
      is_urgent: urgentVal,
      message
    });
  } catch (err) {
    console.error('Toggle urgent error:', err);
    res.status(500).json({ error: 'Failed to update urgent status.' });
  }
});

// ======================== DELETE REQUIREMENT ========================
router.delete('/:id', async (req, res) => {
  const reqId = req.params.id;
  const user = req.session.user;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    if (user && user.role === 'emp') {
      const [owner] = await conn.query('SELECT created_by FROM crm_requirements WHERE id=?', [reqId]);
      if (!owner.length) {
        await conn.rollback();
        return res.status(404).json({ error: 'Not found.' });
      }
      if (owner[0].created_by !== user.id) {
        await conn.rollback();
        return res.status(403).json({ error: 'Permission denied.' });
      }
    }

    await conn.query('DELETE FROM crm_requirement_resources WHERE requirement_id = ?', [reqId]);
    await conn.query("DELETE FROM crm_activity_logs WHERE (entity_type='requirement' AND entity_id=?) OR ref_requirement_id=?", [reqId, reqId]);

    const [delResult] = await conn.query('DELETE FROM crm_requirements WHERE id = ?', [reqId]);

    if (delResult.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'Requirement not found.' });
    }

    await conn.commit();
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback();
    console.error('Delete requirement error:', err);
    res.status(500).json({ error: 'Failed to delete requirement: ' + err.message });
  } finally {
    conn.release();
  }
});

// ======================== TOGGLE SHARE ========================
router.post('/:id/toggle-share', async (req, res) => {
  const reqId = req.params.id;
  const { is_shared } = req.body;

  try {
    const sharedVal = (is_shared === '1' || is_shared === 1 || is_shared === true) ? 1 : 0;

    await pool.query('UPDATE crm_requirements SET is_shared = ? WHERE id = ?', [sharedVal, reqId]);

    const message = sharedVal ? '✅ Requirement marked as Shared' : '❌ Requirement marked as Not Shared';
    await pool.query(
      `INSERT INTO crm_activity_logs (entity_type, entity_id, note, created_by)
       VALUES ('requirement', ?, ?, ?)`,
      [reqId, message, req.session.user ? req.session.user.id : 1]
    );

    res.json({
      ok: true,
      is_shared: sharedVal,
      message: message
    });

  } catch (err) {
    console.error('Toggle share error:', err);
    res.status(500).json({ error: 'Failed to update share status: ' + err.message });
  }
});

// ======================== UPDATE STATUS ========================
router.post('/:id/status', async (req, res) => {
  const { status } = req.body;
  const reqId = req.params.id;

  if (!['Open', 'Hold', 'Closed'].includes(status))
    return res.status(400).json({ error: 'Invalid status.' });

  const user = req.session.user;
  if (user && user.role === 'emp') {
    const [owner] = await pool.query('SELECT created_by FROM crm_requirements WHERE id=?', [reqId]);
    if (!owner.length) return res.status(404).json({ error: 'Not found.' });
    if (owner[0].created_by !== user.id) return res.status(403).json({ error: 'Permission denied.' });
  }

  if (status !== 'Closed') {
    try {
      await pool.query('UPDATE crm_requirements SET status=? WHERE id=?', [status, reqId]);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: 'Failed to update status.' });
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [mappedRows] = await conn.query(
      'SELECT resource_id FROM crm_requirement_resources WHERE requirement_id=?', [reqId]
    );

    await conn.query("DELETE FROM crm_activity_logs WHERE entity_type='requirement' AND entity_id=?", [reqId]);
    await conn.query('DELETE FROM crm_requirements WHERE id=?', [reqId]);

    for (const row of mappedRows) {
      await refreshResourceAvailability(conn, row.resource_id);
    }

    await conn.commit();
    res.json({ ok: true, deleted: true });
  } catch (err) {
    await conn.rollback();
    console.error('Close requirement error:', err);
    res.status(500).json({ error: 'Failed to close requirement.' });
  } finally {
    conn.release();
  }
});

// ======================== MAP RESOURCE ========================
router.post('/:id/map-resource', (req, res, next) => {
  upload.single('cv')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    next();
  });
}, async (req, res) => {
  const reqId = req.params.id;

  try {
    const [reqRows] = await pool.query('SELECT id FROM crm_requirements WHERE id=?', [reqId]);
    if (!reqRows.length) return res.status(404).json({ error: 'Requirement not found.' });

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      let resourceId;

      if (req.body.resource_id) {
        resourceId = parseInt(req.body.resource_id);
        const [rRows] = await conn.query('SELECT id FROM crm_resources WHERE id=?', [resourceId]);
        if (!rRows.length) {
          await conn.rollback();
          return res.status(404).json({ error: 'Resource not found.' });
        }
      } else {
        const b = req.body;
        if (!b.resource_name || !b.skills || !b.type) {
          await conn.rollback();
          return res.status(400).json({ error: 'resource_name, skills, type required for new resource.' });
        }

        let vendorCode = 'INH';
        let resolvedVendorId = null;
        const type = b.type;

        if (type === 'Vendor') {
          if (!b.vendor_id) {
            await conn.rollback();
            return res.status(400).json({ error: 'vendor_id required for Vendor type.' });
          }
          const [vRows] = await conn.query('SELECT id,short_code FROM crm_vendors WHERE id=? FOR UPDATE', [b.vendor_id]);
          if (!vRows.length) {
            await conn.rollback();
            return res.status(404).json({ error: 'Vendor not found.' });
          }
          vendorCode = sanitizeToken(vRows[0].short_code);
          resolvedVendorId = vRows[0].id;
        }

        const technology = (b.title || '').trim() || (b.skills || '').split(',')[0];
        const uidResult = await generateUid(conn, { vendorCode, resourceName: b.resource_name, technology });
        if (uidResult.duplicate) {
          await conn.rollback();
          return res.status(409).json({
            error: `⚠️ A duplicate was found and is not allowed. This resource already exists as ${uidResult.existingUid}.`,
            existing_uid: uidResult.existingUid
          });
        }
        const uniqueUid = uidResult.uid;
        const cvPath = req.file ? `/uploads/cvs/${req.file.filename}` : null;

        const experience_years = (b.experience_years && b.experience_years.toString().trim() !== '') ? parseFloat(b.experience_years) : null;
        const salary_lpm = (b.salary_lpm && b.salary_lpm.toString().trim() !== '') ? parseFloat(b.salary_lpm) : null;
        const poc_id = (type === 'Vendor' && b.poc_id && b.poc_id.toString().trim() !== '') ? parseInt(b.poc_id, 10) : null;

        const [newRes] = await conn.query(
          `INSERT INTO crm_resources
           (unique_uid, resource_name, title, skills, cv_path, type, status, vendor_id, poc_id,
            managed_by, contact_number, email, linkedin, preferred_location, current_location,
            experience_years, salary_lpm, created_by)
           VALUES (?,?,?,?,?,?,'Available',?,?,?,?,?,?,?,?,?,?,?)`,
          [
            uniqueUid,
            b.resource_name,
            b.title || null,
            b.skills,
            cvPath,
            type,
            type === 'Vendor' ? resolvedVendorId : null,
            poc_id,
            type === 'In-House' ? (b.managed_by || null) : null,
            type === 'In-House' ? (b.contact_number || null) : null,
            type === 'In-House' ? (b.email || null) : null,
            type === 'In-House' ? (b.linkedin || null) : null,
            b.preferred_location || null,
            b.current_location || null,
            experience_years,
            salary_lpm,
            req.session.user.id
          ]
        );
        resourceId = newRes.insertId;
      }

      await conn.query('UPDATE crm_requirements SET resource_id=? WHERE id=?', [resourceId, reqId]);
      await conn.query("UPDATE crm_resources SET status='Mapped' WHERE id=?", [resourceId]);
      await conn.query(
        `INSERT INTO crm_requirement_resources (requirement_id, resource_id, stage, created_by)
         VALUES (?, ?, 'SR', ?)
         ON DUPLICATE KEY UPDATE requirement_id = requirement_id`,
        [reqId, resourceId, req.session.user.id]
      );

      const mapNote = `Mapped to Requirement ID: ${reqId}${req.body.req_title ? ' — ' + req.body.req_title : ''}`;
      await conn.query(
        `INSERT INTO crm_activity_logs (entity_type,entity_id,note,ref_requirement_id,created_by)
         VALUES ('resource',?,?,?,?)`,
        [resourceId, mapNote, reqId, req.session.user.id]
      );

      await conn.query(
        `INSERT INTO crm_activity_logs (entity_type,entity_id,note,ref_resource_id,created_by)
         VALUES ('requirement',?,?,?,?)`,
        [reqId, `Resource mapped to this requirement.`, resourceId, req.session.user.id]
      );

      await conn.query('UPDATE crm_requirements SET is_shared = 1 WHERE id = ?', [reqId]);

      await conn.commit();
      res.json({ ok: true, resource_id: resourceId });

    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

  } catch (err) {
    console.error('Map resource error:', err);
    res.status(500).json({ error: 'Failed to map resource. ' + err.message });
  }
});

// ======================== UPDATE STAGE ========================
router.patch('/:id/resource/:resourceId/stage', async (req, res) => {
  const reqId = req.params.id;
  const resourceId = req.params.resourceId;
  const { stage } = req.body;

  if (!PIPELINE_STAGES.includes(stage))
    return res.status(400).json({ error: `Invalid stage.` });

  const user = req.session.user;
  if (user && user.role === 'emp') {
    const [owner] = await pool.query('SELECT created_by FROM crm_requirements WHERE id=?', [reqId]);
    if (!owner.length) return res.status(404).json({ error: 'Requirement not found.' });
    if (owner[0].created_by !== user.id) return res.status(403).json({ error: 'Permission denied.' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [pairRows] = await conn.query(
      `SELECT rr.id, req.title AS req_title, res.resource_name, res.unique_uid
       FROM crm_requirement_resources rr
       JOIN crm_requirements req ON req.id = rr.requirement_id
       JOIN crm_resources res    ON res.id = rr.resource_id
       WHERE rr.requirement_id=? AND rr.resource_id=? FOR UPDATE`,
      [reqId, resourceId]
    );
    if (!pairRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Not mapped.' });
    }
    const pair = pairRows[0];

    await conn.query('UPDATE crm_requirement_resources SET stage=? WHERE id=?', [stage, pair.id]);

    await conn.query(
      `INSERT INTO crm_activity_logs (entity_type,entity_id,note,ref_resource_id,created_by)
       VALUES ('requirement',?,?,?,?)`,
      [reqId, `${pair.resource_name} (${pair.unique_uid}) moved to stage: ${stage}`, resourceId, user.id]
    );

    if (stage === 'Reject') {
      await refreshResourceAvailability(conn, resourceId);
    } else {
      await conn.query("UPDATE crm_resources SET status='Mapped' WHERE id=? AND status!='Mapped'", [resourceId]);
    }

    await conn.commit();
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback();
    console.error('Stage update error:', err);
    res.status(500).json({ error: 'Failed to update stage.' });
  } finally {
    conn.release();
  }
});

// ======================== REMOVE / UNMAP RESOURCE FROM REQUIREMENT ========================
async function handleUnmapResource(req, res, reqId, targetResourceId) {
  const user = req.session.user;

  if (user && user.role === 'emp') {
    const [owner] = await pool.query('SELECT created_by FROM crm_requirements WHERE id=?', [reqId]);
    if (!owner.length) return res.status(404).json({ error: 'Requirement not found.' });
    if (owner[0].created_by !== user.id) return res.status(403).json({ error: 'Permission denied.' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [reqRows] = await conn.query(
      'SELECT id, title, resource_id FROM crm_requirements WHERE id=? FOR UPDATE',
      [reqId]
    );
    if (!reqRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Requirement not found.' });
    }
    const requirement = reqRows[0];
    const resourceId = targetResourceId || requirement.resource_id;

    if (!resourceId) {
      await conn.query('DELETE FROM crm_requirement_resources WHERE requirement_id=?', [reqId]);
      await conn.query('UPDATE crm_requirements SET resource_id=NULL WHERE id=?', [reqId]);
      await conn.commit();
      return res.json({ ok: true, message: 'Requirement unmapped successfully.' });
    }

    const [resRows] = await conn.query(
      'SELECT id, resource_name, unique_uid FROM crm_resources WHERE id=?',
      [resourceId]
    );
    const resource = resRows.length ? resRows[0] : { id: resourceId, resource_name: `Resource #${resourceId}`, unique_uid: '' };

    await conn.query(
      'DELETE FROM crm_requirement_resources WHERE requirement_id=? AND resource_id=?',
      [reqId, resourceId]
    );

    if (String(requirement.resource_id) === String(resourceId)) {
      const [otherMapped] = await conn.query(
        'SELECT resource_id FROM crm_requirement_resources WHERE requirement_id=? ORDER BY created_at DESC LIMIT 1',
        [reqId]
      );
      const newReqResourceId = otherMapped.length ? otherMapped[0].resource_id : null;
      await conn.query('UPDATE crm_requirements SET resource_id=? WHERE id=?', [newReqResourceId, reqId]);
    }

    await refreshResourceAvailability(conn, resourceId);

    await conn.query(
      `INSERT INTO crm_activity_logs (entity_type, entity_id, note, ref_resource_id, created_by)
       VALUES ('requirement', ?, ?, ?, ?)`,
      [
        reqId,
        `Unmapped profile: ${resource.resource_name} (${resource.unique_uid || 'N/A'})`,
        resourceId,
        user ? user.id : null
      ]
    );

    await conn.query(
      `INSERT INTO crm_activity_logs (entity_type, entity_id, note, ref_requirement_id, created_by)
       VALUES ('resource', ?, ?, ?, ?)`,
      [
        resourceId,
        `Unmapped from Requirement #${reqId}${requirement.title ? ' (' + requirement.title + ')' : ''}`,
        reqId,
        user ? user.id : null
      ]
    );

    await conn.commit();
    res.json({ ok: true, message: 'Resource unmapped successfully.' });
  } catch (err) {
    await conn.rollback();
    console.error('Unmap requirement resource error:', err);
    res.status(500).json({ error: 'Failed to unmap resource: ' + err.message });
  } finally {
    conn.release();
  }
}

router.delete('/:id/resource/:resourceId', (req, res) => {
  return handleUnmapResource(req, res, req.params.id, req.params.resourceId);
});

router.post('/:id/resource/:resourceId/remove', (req, res) => {
  return handleUnmapResource(req, res, req.params.id, req.params.resourceId);
});

router.post('/:id/unmap', (req, res) => {
  return handleUnmapResource(req, res, req.params.id, req.body.resource_id || null);
});

router.put('/:id/unmap', (req, res) => {
  return handleUnmapResource(req, res, req.params.id, req.body.resource_id || null);
});

module.exports = router;
