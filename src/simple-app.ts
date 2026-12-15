// Must be the first import: stops the process before the database opens if APP_PASSWORD is
// missing (production) or too short.
import { APP_PASSWORD } from './config/appPassword';
import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { db } from './models/database';
import { NumberService } from './services/numberService';
import { sharedPasswordAuth } from './middleware/sharedPassword';
import { gstOnConversion, parseChargeGst } from './services/gstChoice';
import { planItemChanges, ItemPlan, itemForInsert, ItemValues, DEFAULT_JOB_TYPES, JOB_TYPE_MAX } from './services/itemChanges';
import { computeTotals, totalsFromSubtotal, resolveRate, roundMoney, areaLaborCost, DEFAULT_GST_PERCENTAGE, GST_START_UTC } from './services/totals';

const app = express();
const PORT = parseInt(process.env.PORT || '5001', 10);

// Set NODE_ENV if not set
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'production';
}


// Railway's edge proxy is one hop in front of the app: req.ip is the client address it reports.
// A fixed hop count, not `true`, so a client-supplied X-Forwarded-For cannot choose its own address.
app.set('trust proxy', 1);

// Shared password for everything except GET /api/health. Registered before every other
// middleware and route, so no page, file or API route is reachable without it.
if (APP_PASSWORD) {
  app.use(sharedPasswordAuth({ password: APP_PASSWORD }));
} else {
  console.warn('⚠️ APP_PASSWORD is not set: running WITHOUT a password (local development only).');
}

// Middleware
app.use(cors());
app.use(express.json());

// Configure multer for file uploads
const storage = multer.memoryStorage();
const upload = multer({ 
  storage: storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
  fileFilter: (req, file, cb) => {
    // Check file type
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      const error = new Error('Only image files are allowed') as any;
      cb(error, false);
    }
  }
});

// Serve static files from the React app build
let clientBuildPath = '';

if (process.env.NODE_ENV === 'production') {
  // In production (Railway), try these paths
  const possiblePaths = [
    path.join(process.cwd(), 'client/dist'),
    path.join(process.cwd(), 'dist/client/dist'),
    path.join(__dirname, '../client/dist'),
    path.join(__dirname, '../../client/dist')
  ];
  
  for (const testPath of possiblePaths) {
    const indexPath = path.join(testPath, 'index.html');
    console.log(`Testing static path: ${testPath} - index.html exists: ${fs.existsSync(indexPath)}`);
    if (fs.existsSync(indexPath)) {
      clientBuildPath = testPath;
      console.log(`✅ Found client build files at: ${clientBuildPath}`);
      break;
    }
  }
  
  if (!clientBuildPath) {
    console.error('❌ No valid static file path found in production!');
    console.error('Available files in working directory:');
    try {
      fs.readdirSync(process.cwd()).forEach(file => {
        const filePath = path.join(process.cwd(), file);
        const stats = fs.statSync(filePath);
        console.error(`  ${file} ${stats.isDirectory() ? '(dir)' : `(${stats.size} bytes)`}`);
        if (stats.isDirectory() && file === 'client') {
          try {
            fs.readdirSync(filePath).forEach(subFile => {
              console.error(`    client/${subFile}`);
            });
          } catch (e) {}
        }
      });
    } catch (e) {
      console.error('Error listing directory:', e);
    }
    clientBuildPath = possiblePaths[0]; // fallback
  }
} else {
  // Development
  clientBuildPath = path.join(__dirname, '../client/dist');
}

console.log(`🚀 Serving static files from: ${clientBuildPath}`);
app.use(express.static(clientBuildPath));

// Health check
app.get('/api/health', (req, res) => {
  res.json({ success: true, message: 'Server is running', timestamp: new Date().toISOString() });
});

// Property address: optional free text on estimates (carried to invoices).
// undefined = not sent (leave unchanged); blank = cleared (NULL); otherwise trimmed.
const PROPERTY_ADDRESS_MAX = 300;
type AddressResult = { ok: true; value: string | null | undefined } | { ok: false; error: string };
function parsePropertyAddress(raw: unknown): AddressResult {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'Property address must be text' };
  const value = raw.trim();
  if (value.length > PROPERTY_ADDRESS_MAX) {
    return { ok: false, error: `Property address must be at most ${PROPERTY_ADDRESS_MAX} characters` };
  }
  return { ok: true, value: value === '' ? null : value };
}

// Job types: the list offered on the item forms, kept in company_settings.job_types (JSON).
// Empty means the default list. Adding a type makes it available on every later estimate.
// "Charge GST" default for new estimates (company settings; Yes when nothing is saved).
// Only used to pre-set the toggle on a new estimate; it never changes an existing document.
async function companyDefaultChargeGst(): Promise<boolean> {
  const row = await db.get('SELECT default_charge_gst FROM company_settings ORDER BY id DESC LIMIT 1');
  return row?.default_charge_gst === null || row?.default_charge_gst === undefined ? true : Number(row.default_charge_gst) === 1;
}

async function readJobTypes(): Promise<string[]> {
  const row = await db.get('SELECT job_types FROM company_settings ORDER BY id DESC LIMIT 1');
  if (row?.job_types) {
    try {
      const list = JSON.parse(row.job_types);
      if (Array.isArray(list) && list.every((t) => typeof t === 'string')) return list;
    } catch { /* fall back to the default list */ }
  }
  return [...DEFAULT_JOB_TYPES];
}

app.get('/api/job-types', async (req, res) => {
  try {
    res.json({ success: true, data: await readJobTypes() });
  } catch (error) {
    console.error('Error fetching job types:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch job types' });
  }
});

app.post('/api/job-types', async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().replace(/\s+/g, ' ') : '';
    if (!name) return res.status(400).json({ success: false, error: 'Job type name is required' });
    if (name.length > JOB_TYPE_MAX) {
      return res.status(400).json({ success: false, error: `Job type must be at most ${JOB_TYPE_MAX} characters` });
    }
    const list = await readJobTypes();
    const existing = list.find((t) => t.toLowerCase() === name.toLowerCase());
    if (existing) return res.json({ success: true, data: list, added: false, name: existing });
    if (list.length >= 50) return res.status(400).json({ success: false, error: 'Too many job types (50 at most)' });
    const next = [...list, name];
    const row = await db.get('SELECT id FROM company_settings ORDER BY id DESC LIMIT 1');
    if (row) {
      await db.run('UPDATE company_settings SET job_types = ? WHERE id = ?', [JSON.stringify(next), row.id]);
    } else {
      // No settings saved yet: start the row with blank company details (they are required columns)
      await db.run(
        "INSERT INTO company_settings (company_name, company_address, company_phone, company_email, job_types) VALUES ('', '', '', '', ?)",
        [JSON.stringify(next)]
      );
    }
    res.status(201).json({ success: true, data: next, added: true, name });
  } catch (error) {
    console.error('Error adding job type:', error);
    res.status(500).json({ success: false, error: 'Failed to add job type' });
  }
});

// Suggestions: property addresses already used on estimates, most recently used first
app.get('/api/property-addresses', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '10'), 10) || 10, 1), 25);
    const rows = await db.all(`
      SELECT property_address, MAX(created_at) AS last_used
      FROM estimates
      WHERE property_address IS NOT NULL AND property_address <> '' AND property_address LIKE ?
      GROUP BY property_address
      ORDER BY last_used DESC, property_address
      LIMIT ?
    `, [`%${q}%`, limit]);
    res.json({ success: true, data: rows.map((r: any) => r.property_address) });
  } catch (error) {
    console.error('Error fetching property addresses:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch property addresses' });
  }
});

// Get all estimates with filtering and pagination
app.get('/api/estimates', async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      client_id,
      status,
      search = '',
      date_from,
      date_to
    } = req.query as any;

    const offset = (parseInt(page as string) - 1) * parseInt(limit as string);
    
    let whereClause = 'WHERE 1=1';
    const params = [];

    if (client_id) {
      whereClause += ' AND e.client_id = ?';
      params.push(client_id);
    }

    if (status) {
      whereClause += ' AND e.status = ?';
      params.push(status);
    }

    if (search) {
      whereClause += ' AND (e.title LIKE ? OR e.estimate_number LIKE ? OR c.name LIKE ? OR e.property_address LIKE ?)';
      const searchTerm = `%${search}%`;
      params.push(searchTerm, searchTerm, searchTerm, searchTerm);
    }

    if (date_from) {
      whereClause += ' AND DATE(e.created_at) >= ?';
      params.push(date_from);
    }

    if (date_to) {
      whereClause += ' AND DATE(e.created_at) <= ?';
      params.push(date_to);
    }

    // Get total count
    const countQuery = `
      SELECT COUNT(*) as total 
      FROM estimates e
      LEFT JOIN clients c ON e.client_id = c.id
      ${whereClause}
    `;
    const { total } = await db.get(countQuery, params);

    // Get paginated results
    const dataQuery = `
      SELECT 
        e.*,
        c.name as client_name,
        c.email as client_email,
        c.phone as client_phone
      FROM estimates e
      LEFT JOIN clients c ON e.client_id = c.id
      ${whereClause}
      ORDER BY e.created_at DESC
      LIMIT ? OFFSET ?
    `;
    
    const rows = await db.all(dataQuery, [...params, parseInt(limit as string), offset]);
    const estimates = rows.map((row: any) => ({ ...row, gst_on_conversion: gstOnConversion(row) }));
    
    res.json({
      success: true,
      data: {
        data: estimates,
        total,
        page: parseInt(page as string),
        limit: parseInt(limit as string),
        totalPages: Math.ceil(total / parseInt(limit as string))
      }
    });
  } catch (error) {
    console.error('Error fetching estimates:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch estimates' });
  }
});

// Get all clients with filtering and pagination
app.get('/api/clients', async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      search = '',
      city = '',
      state = ''
    } = req.query as any;

    const offset = (parseInt(page as string) - 1) * parseInt(limit as string);
    
    let whereClause = 'WHERE 1=1';
    const params = [];

    if (search) {
      whereClause += ' AND (name LIKE ? OR email LIKE ? OR phone LIKE ?)';
      const searchTerm = `%${search}%`;
      params.push(searchTerm, searchTerm, searchTerm);
    }

    if (city) {
      whereClause += ' AND city LIKE ?';
      params.push(`%${city}%`);
    }

    if (state) {
      whereClause += ' AND state LIKE ?';
      params.push(`%${state}%`);
    }

    // Get total count
    const countQuery = `SELECT COUNT(*) as total FROM clients ${whereClause}`;
    const { total } = await db.get(countQuery, params);

    // Get paginated results
    const dataQuery = `
      SELECT * FROM clients 
      ${whereClause}
      ORDER BY name ASC 
      LIMIT ? OFFSET ?
    `;
    
    const clients = await db.all(dataQuery, [...params, parseInt(limit as string), offset]);

    res.json({
      success: true,
      data: {
        data: clients,
        total,
        page: parseInt(page as string),
        limit: parseInt(limit as string),
        totalPages: Math.ceil(total / parseInt(limit as string))
      }
    });
  } catch (error) {
    console.error('Error fetching clients:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch clients' });
  }
});

// Create new client
app.post('/api/clients', async (req, res) => {
  try {
    const clientData = req.body;

    // Validation
    if (!clientData.name?.trim()) {
      return res.status(400).json({ success: false, error: 'Client name is required' });
    }

    if (clientData.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientData.email)) {
      return res.status(400).json({ success: false, error: 'Invalid email format' });
    }

    // Check for duplicate email
    if (clientData.email) {
      const existingClient = await db.get('SELECT id FROM clients WHERE email = ?', [clientData.email]);
      if (existingClient) {
        return res.status(409).json({ success: false, error: 'Client with this email already exists' });
      }
    }

    // Try new format with job address columns first, fallback to old format if columns don't exist
    let result;
    try {
      result = await db.run(
        `INSERT INTO clients (name, email, phone, address, city, state, zip_code, job_address, job_city, job_state, job_zip_code, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          clientData.name.trim(),
          clientData.email || null,
          clientData.phone || null,
          clientData.address || null,
          clientData.city || null,
          clientData.state || null,
          clientData.zip_code || null,
          clientData.job_address || null,
          clientData.job_city || null,
          clientData.job_state || null,
          clientData.job_zip_code || null,
          clientData.notes || null
        ]
      );
    } catch (error) {
      // Fallback to old format without job address columns
      console.log('Job address columns not found, using legacy format:', (error as Error).message);
      result = await db.run(
        `INSERT INTO clients (name, email, phone, address, city, state, zip_code, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          clientData.name.trim(),
          clientData.email || null,
          clientData.phone || null,
          clientData.address || null,
          clientData.city || null,
          clientData.state || null,
          clientData.zip_code || null,
          clientData.notes || null
        ]
      );
    }

    const newClient = await db.get('SELECT * FROM clients WHERE id = ?', [result.id]);

    res.status(201).json({
      success: true,
      data: newClient,
      message: 'Client created successfully'
    });
  } catch (error) {
    console.error('Error creating client:', error);
    res.status(500).json({ success: false, error: 'Failed to create client' });
  }
});

// Create new estimate
app.post('/api/estimates', async (req, res) => {
  try {
    const {
      client_id,
      title,
      description,
      valid_until,
      markup_percentage,
      terms_and_notes,
      project_areas,
      parent_estimate_id,
      revision_number,
      property_address
    } = req.body;

    const propertyAddress = parsePropertyAddress(property_address);
    if (!propertyAddress.ok) {
      return res.status(400).json({ success: false, error: propertyAddress.error });
    }

    // Validation
    if (!client_id || !title || !Array.isArray(project_areas) || project_areas.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: client_id, title, project_areas'
      });
    }

    // Markup must be sent explicitly (0 for none); a missing value is not defaulted
    if (markup_percentage === undefined || markup_percentage === null || markup_percentage === ''
      || !Number.isFinite(Number(markup_percentage))) {
      return res.status(400).json({
        success: false,
        error: 'Missing required field: markup_percentage (send 0 for no markup)'
      });
    }

    // Charge GST: always stored explicitly on a new estimate, from what the toggle showed. Older
    // clients that send only gst_percentage get Yes for a rate above 0; with neither, the company default.
    const chargeGstInput = parseChargeGst(req.body.charge_gst);
    if (!chargeGstInput.ok) {
      return res.status(400).json({ success: false, error: chargeGstInput.error });
    }
    const sentRate = req.body.gst_percentage;
    const chargeGst = chargeGstInput.value !== undefined
      ? chargeGstInput.value
      : sentRate !== undefined && sentRate !== null && sentRate !== ''
        ? Number(sentRate) > 0
        : await companyDefaultChargeGst();

    // Job items: validate every one before anything is written (or a number is used up)
    const newItems: ItemValues[] = [];
    // A new estimate version copies its items, so untyped (pre-job-type) items may stay untyped
    for (const [index, raw] of project_areas.entries()) {
      const r = itemForInsert(raw, index, { allowUntyped: Boolean(parent_estimate_id) });
      if (!r.ok) return res.status(400).json({ success: false, error: r.error });
      newItems.push(r.values);
    }

    // Generate estimate number
    const estimateNumber = await NumberService.getNextEstimateNumber();

    // Calculate totals (subtotal → markup → GST → total)
    const totals = computeTotals({
      areas: newItems as any[],
      markupPercentage: resolveRate(markup_percentage),
      gstPercentage: chargeGst ? DEFAULT_GST_PERCENTAGE : 0
    });
    const totalAmount = totals.total_amount;

    // Determine version control fields
    let versionGroupId = null;
    let actualRevisionNumber = revision_number || 1;
    let isRevision = false;

    if (parent_estimate_id) {
      // This is a revision - get the version group from parent
      const parentEstimate = await db.get('SELECT version_group_id FROM estimates WHERE id = ?', [parent_estimate_id]);
      if (parentEstimate) {
        versionGroupId = parentEstimate.version_group_id;
        isRevision = true;
        
        // Get the next revision number
        const maxRevision = await db.get(
          'SELECT MAX(revision_number) as max_rev FROM estimates WHERE version_group_id = ?',
          [versionGroupId]
        );
        actualRevisionNumber = (maxRevision?.max_rev || 0) + 1;
      }
    }

    // Create estimate
    const result = await db.run(`
      INSERT INTO estimates (
        estimate_number, client_id, title, description, total_amount,
        labor_cost, material_cost, markup_percentage, gst_percentage, gst_amount, subtotal_amount,
        valid_until, terms_and_notes,
        parent_estimate_id, revision_number, version_group_id, is_current_version, property_address, charge_gst
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      estimateNumber,
      client_id,
      title,
      description || null,
      totals.total_amount,
      totals.labor_cost,
      totals.material_cost,
      totals.markup_percentage,
      totals.gst_percentage,
      totals.gst_amount,
      totals.subtotal_amount,
      valid_until || null,
      terms_and_notes || null,
      parent_estimate_id || null,
      actualRevisionNumber,
      versionGroupId || `EST-${estimateNumber}-GROUP`,
      1, // Always current when created
      propertyAddress.value ?? null,
      chargeGst ? 1 : 0
    ]);

    const estimateId = result.id;

    // Create job items (validated above): no painting values on non-Painting items
    for (const item of newItems) {
      const cols = Object.keys(item);
      await db.run(
        `INSERT INTO project_areas (estimate_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`,
        [estimateId, ...cols.map((c) => (item as any)[c])]
      );
    }

    // Get the created estimate
    // Create revision tracking record if this is a revision
    if (isRevision && parent_estimate_id) {
      const changeDetails = {
        total_amount_change: totalAmount - (await db.get('SELECT total_amount FROM estimates WHERE id = ?', [parent_estimate_id]))?.total_amount,
        markup_change: markup_percentage,
        areas_modified: project_areas.length
      };

      await db.createEstimateRevision(
        estimateId,
        changeDetails,
        'price_adjustment',
        `Revision ${actualRevisionNumber}: Price and scope adjustments`,
        'system'
      );

      // Mark the previous version as superseded
      await db.run(
        'UPDATE estimates SET is_current_version = 0, superseded_by = ?, superseded_at = CURRENT_TIMESTAMP WHERE id = ?',
        [estimateId, parent_estimate_id]
      );

      // Log the revision creation
      await db.logEstimateChange(
        estimateId,
        null,
        'revision_created',
        null,
        `Created revision ${actualRevisionNumber}`,
        'created',
        'system'
      );
    }

    const newEstimate = await db.get('SELECT * FROM estimates WHERE id = ?', [estimateId]);

    res.status(201).json({
      success: true,
      data: newEstimate,
      message: `Estimate ${estimateNumber} created successfully${isRevision ? ` (Revision ${actualRevisionNumber})` : ''}`
    });
  } catch (error) {
    console.error('Error creating estimate:', error);
    res.status(500).json({ success: false, error: 'Failed to create estimate' });
  }
});

// Get estimate by ID with details
app.get('/api/estimates/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const estimate = await db.get(`
      SELECT 
        e.*,
        c.name as client_name,
        c.email as client_email,
        c.phone as client_phone,
        c.address as client_address,
        c.city as client_city,
        c.state as client_state,
        c.zip_code as client_zip_code,
        c.job_address,
        c.job_city,
        c.job_state,
        c.job_zip_code
      FROM estimates e
      LEFT JOIN clients c ON e.client_id = c.id
      WHERE e.id = ?
    `, [id]);

    if (!estimate) {
      return res.status(404).json({ success: false, error: 'Estimate not found' });
    }

    // Get project areas
    const projectAreas = await db.all(`
      SELECT * FROM project_areas 
      WHERE estimate_id = ?
      ORDER BY created_at ASC
    `, [id]);

    res.json({
      success: true,
      data: {
        ...estimate,
        gst_on_conversion: gstOnConversion(estimate),
        project_areas: projectAreas
      }
    });
  } catch (error) {
    console.error('Error fetching estimate:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch estimate' });
  }
});

// Get estimate revision history
app.get('/api/estimates/:id/revisions', async (req, res) => {
  try {
    const { id } = req.params;
    
    // Get revision logs with proper formatting for the frontend
    const revisionLogs = await db.all(`
      SELECT 
        er.*,
        e.estimate_number,
        e.title
      FROM estimate_revisions er
      JOIN estimates e ON er.estimate_id = e.id
      WHERE er.estimate_id = ?
      ORDER BY er.revision_number ASC
    `, [id]);
    
    // Format the data for the frontend version history component
    const formattedRevisions = revisionLogs.map(log => {
      let changeDetails: any = {};
      try {
        changeDetails = JSON.parse(log.change_details || '{}');
      } catch (e) {
        changeDetails = {};
      }
      
      return {
        id: log.id,
        estimate_number: log.estimate_number,
        title: log.title,
        revision_number: log.revision_number,
        total_amount: log.new_total_amount,
        labor_cost: changeDetails.labor_cost || 0,
        material_cost: changeDetails.material_cost || 0,
        markup_percentage: log.new_markup_percentage,
        status: 'revised',
        created_at: log.created_at,
        revision_type: log.revision_type,
        change_summary: log.change_summary,
        approval_status: log.approval_status,
        approved_by: log.approved_by,
        approved_at: log.approved_at,
        is_current_version: false
      };
    });
    
    res.json({
      success: true,
      data: formattedRevisions
    });
  } catch (error) {
    console.error('Error getting estimate revisions:', error);
    res.status(500).json({ success: false, error: 'Failed to get estimate revisions' });
  }
});

// Get estimate change log
app.get('/api/estimates/:id/changelog', async (req, res) => {
  try {
    const { id } = req.params;
    
    const changelog = await db.all(`
      SELECT 
        ecl.*,
        er.revision_type,
        er.change_summary
      FROM estimate_change_log ecl
      LEFT JOIN estimate_revisions er ON ecl.revision_id = er.id
      WHERE ecl.estimate_id = ?
      ORDER BY ecl.changed_at DESC
    `, [id]);
    
    res.json({
      success: true,
      data: changelog
    });
  } catch (error) {
    console.error('Error getting estimate changelog:', error);
    res.status(500).json({ success: false, error: 'Failed to get estimate changelog' });
  }
});

// Create estimate revision - WORKING VERSION
app.post("/api/estimates/:id/revisions", async (req, res) => {
  try {
    const { id } = req.params;
    const { changes = {} } = req.body;
    
    console.log("REVISION: Updating estimate", id, "with changes:", changes);
    console.log("REVISION: Full request body:", req.body);
    
    // Check estimate status first
    const currentEstimate = await db.get("SELECT * FROM estimates WHERE id = ?", [id]);
    if (!currentEstimate) {
      return res.status(404).json({ success: false, error: "Estimate not found" });
    }
    
    if (!['sent', 'approved'].includes(currentEstimate.status)) {
      return res.status(400).json({ 
        success: false, 
        error: `Cannot revise estimate with status '${currentEstimate.status}'. Estimate must be 'sent' or 'approved'.` 
      });
    }
    
    // Update estimate fields
    const updates = [];
    const values = [];
    
    if (changes.markup_percentage !== undefined) {
      updates.push("markup_percentage = ?");
      values.push(changes.markup_percentage);
    }
    
    // Totals (labor, material, subtotal, GST, total) are recomputed below from the
    // stored project areas; client-supplied totals are ignored.
    
    // Always increment revision number
    updates.push("revision_number = revision_number + 1");
    
    if (updates.length > 0) {
      values.push(id);
      await db.run(`UPDATE estimates SET ${updates.join(", ")} WHERE id = ?`, values);
    }
    
    // Update project areas if provided
    if (changes.project_areas && Array.isArray(changes.project_areas)) {
      const currentProjectAreas = await db.all("SELECT * FROM project_areas WHERE estimate_id = ? ORDER BY created_at ASC", [id]);
      
      for (let i = 0; i < changes.project_areas.length && i < currentProjectAreas.length; i++) {
        const newArea = changes.project_areas[i];
        const currentArea = currentProjectAreas[i];
        
        const areaUpdates = [];
        const areaValues = [];
        
        if (newArea.labor_hours !== undefined) {
          areaUpdates.push("labor_hours = ?");
          areaValues.push(newArea.labor_hours);
        }
        
        if (newArea.labor_rate !== undefined) {
          areaUpdates.push("labor_rate = ?");
          areaValues.push(newArea.labor_rate);
        }
        
        if (newArea.material_cost !== undefined) {
          areaUpdates.push("material_cost = ?");
          areaValues.push(newArea.material_cost);
        }
        
        // Keep labor_cost in step with a revised hours × rate (only when hours or rate changed,
        // so direct-cost areas carrying default hours/rate keep their labor_cost)
        const hoursOrRateChanged =
          (newArea.labor_hours !== undefined && Number(newArea.labor_hours) !== Number(currentArea.labor_hours)) ||
          (newArea.labor_rate !== undefined && Number(newArea.labor_rate) !== Number(currentArea.labor_rate));
        if (hoursOrRateChanged && newArea.labor_hours != null && newArea.labor_rate != null) {
          areaUpdates.push("labor_cost = ?");
          areaValues.push(Number(newArea.labor_hours) * Number(newArea.labor_rate));
        }
        
        if (areaUpdates.length > 0) {
          areaValues.push(currentArea.id);
          await db.run(`UPDATE project_areas SET ${areaUpdates.join(", ")} WHERE id = ?`, areaValues);
        }
      }
    }
    
    // Recompute totals from the stored areas, markup and the estimate's own GST rate
    const revisedEstimate = await db.get("SELECT markup_percentage, gst_percentage FROM estimates WHERE id = ?", [id]);
    const revisedAreas = await db.all("SELECT * FROM project_areas WHERE estimate_id = ?", [id]);
    const revisedTotals = computeTotals({
      areas: revisedAreas,
      markupPercentage: resolveRate(revisedEstimate.markup_percentage),
      gstPercentage: resolveRate(revisedEstimate.gst_percentage, DEFAULT_GST_PERCENTAGE)
    });
    await db.run(`
      UPDATE estimates
      SET labor_cost = ?, material_cost = ?, subtotal_amount = ?, gst_percentage = ?, gst_amount = ?, total_amount = ?
      WHERE id = ?
    `, [
      revisedTotals.labor_cost, revisedTotals.material_cost, revisedTotals.subtotal_amount,
      revisedTotals.gst_percentage, revisedTotals.gst_amount, revisedTotals.total_amount, id
    ]);
    
    // Create a simple revision log entry (without constraints)
    const newRevisionNumber = currentEstimate.revision_number + 1;
    console.log("REVISION: Attempting to create log entry with data:", {
      estimate_id: parseInt(id),
      revision_number: newRevisionNumber,
      created_by: req.body.created_by || 'user',
      revision_type: req.body.revision_type || 'price_adjustment',
      change_summary: req.body.change_summary || 'Estimate revision',
      previous_total: currentEstimate.total_amount,
      new_total: revisedTotals.total_amount
    });
    
    try {
      const logResult = await db.run(`
        INSERT INTO estimate_revisions (
          estimate_id, revision_number, created_by, revision_type, 
          change_summary, change_details, previous_total_amount, 
          new_total_amount, previous_markup_percentage, new_markup_percentage
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        parseInt(id),
        newRevisionNumber,
        req.body.created_by || 'user',
        req.body.revision_type || 'price_adjustment',
        req.body.change_summary || 'Estimate revision',
        JSON.stringify(changes),
        currentEstimate.total_amount,
        revisedTotals.total_amount,
        currentEstimate.markup_percentage,
        changes.markup_percentage ?? currentEstimate.markup_percentage
      ]);
      console.log("REVISION: Log entry created successfully with ID:", logResult.lastID);
      
      // Verify the log was created
      const createdLog = await db.get("SELECT * FROM estimate_revisions WHERE id = ?", [logResult.lastID]);
      console.log("REVISION: Verified log entry:", createdLog);
      
    } catch (logError) {
      console.error("REVISION: Log entry failed:", logError);
      console.error("REVISION: Error details:", (logError as Error).message);
      // Don't fail the whole revision if logging fails
    }

    // Verify the update worked
    const updatedEstimate = await db.get("SELECT * FROM estimates WHERE id = ?", [id]);
    console.log("REVISION: Update successful. New revision #", updatedEstimate.revision_number);
    console.log("REVISION: Updated estimate:", {
      id: updatedEstimate.id,
      revision_number: updatedEstimate.revision_number,
      markup_percentage: updatedEstimate.markup_percentage,
      total_amount: updatedEstimate.total_amount
    });
    
    res.json({
      success: true,
      message: "Estimate revision created successfully",
      data: {
        revision_number: updatedEstimate.revision_number,
        updated_values: {
          markup_percentage: updatedEstimate.markup_percentage,
          total_amount: updatedEstimate.total_amount
        }
      }
    });
    
  } catch (error) {
    console.error("REVISION: Failed:", error);
    res.status(500).json({
      success: false,
      error: "Revision failed",
      details: (error as Error).message
    });
  }
});
// Approve estimate revision
app.post('/api/estimates/:id/revisions/:revisionId/approve', async (req, res) => {
  try {
    const { id, revisionId } = req.params;
    const { approved_by = 'user', notes = '' } = req.body;
    
    await db.run(`
      UPDATE estimate_revisions 
      SET approval_status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP
      WHERE id = ? AND estimate_id = ?
    `, [approved_by, revisionId, id]);
    
    // Log the approval
    await db.logEstimateChange(
      parseInt(id),
      parseInt(revisionId),
      'revision_approval',
      'pending',
      'approved',
      'status_change',
      approved_by
    );
    
    res.json({
      success: true,
      message: 'Estimate revision approved successfully'
    });
  } catch (error) {
    console.error('Error approving estimate revision:', error);
    res.status(500).json({ success: false, error: 'Failed to approve estimate revision' });
  }
});

// Get all versions of an estimate (by version group)
app.get('/api/estimates/:id/versions', async (req, res) => {
  try {
    const { id } = req.params;
    
    // Get the current estimate
    const currentEstimate = await db.get(`
      SELECT 
        e.*,
        c.name as client_name,
        c.email as client_email
      FROM estimates e
      LEFT JOIN clients c ON e.client_id = c.id
      WHERE e.id = ?
    `, [id]);
    
    if (!currentEstimate) {
      return res.status(404).json({ success: false, error: 'Estimate not found' });
    }
    
    // Get all revision logs for this estimate, ordered by revision number
    const revisionLogs = await db.all(`
      SELECT * FROM estimate_revisions 
      WHERE estimate_id = ? 
      ORDER BY revision_number ASC
    `, [id]);
    
    // Reconstruct historical versions by applying changes step by step
    const versions = [];
    
    // Start with initial version (v1) - this would be the original estimate before any revisions
    let currentState = {
      id: parseInt(id),
      estimate_number: currentEstimate.estimate_number,
      title: currentEstimate.title,
      revision_number: 1,
      total_amount: null, // Will be calculated from first revision's previous_total_amount
      labor_cost: 0,
      material_cost: 0,
      markup_percentage: currentEstimate.markup_percentage,
      status: currentEstimate.status,
      created_at: currentEstimate.created_at,
      client_name: currentEstimate.client_name,
      client_email: currentEstimate.client_email,
      is_current_version: revisionLogs.length === 0, // Current if no revisions exist
      revision_type: null,
      change_summary: null
    };
    
    // If we have revisions, the initial state's total should be the first revision's previous_total_amount
    if (revisionLogs.length > 0) {
      currentState.total_amount = revisionLogs[0].previous_total_amount;
      
      // Try to extract labor/material costs from the first revision's details
      try {
        const firstRevisionDetails = JSON.parse(revisionLogs[0].change_details || '{}');
        // Work backwards - if first revision changed costs, calculate what they were before
        if (firstRevisionDetails.labor_cost !== undefined && firstRevisionDetails.material_cost !== undefined) {
          // Use previous values if available, otherwise use current estimate minus changes
          currentState.labor_cost = firstRevisionDetails.labor_cost || 0;
          currentState.material_cost = firstRevisionDetails.material_cost || 0;
        }
      } catch (e) {
        // Fallback: estimate the original costs
        const totalWithoutMarkup = (currentState.total_amount || 0) / (1 + (currentState.markup_percentage / 100));
        currentState.labor_cost = totalWithoutMarkup * 0.6; // Estimate 60% labor
        currentState.material_cost = totalWithoutMarkup * 0.4; // Estimate 40% material
      }
    } else {
      // No revisions, use current estimate data
      currentState.total_amount = currentEstimate.total_amount;
      currentState.labor_cost = currentEstimate.labor_cost;
      currentState.material_cost = currentEstimate.material_cost;
    }
    
    versions.push({ ...currentState });
    
    // Apply each revision to build historical versions
    revisionLogs.forEach((revision, index) => {
      try {
        const changeDetails = JSON.parse(revision.change_details || '{}');
        
        // Create new version state by applying this revision's changes
        const newVersion = {
          id: parseInt(id),
          estimate_number: currentEstimate.estimate_number,
          title: currentEstimate.title,
          revision_number: revision.revision_number,
          total_amount: revision.new_total_amount || changeDetails.total_amount || currentState.total_amount,
          labor_cost: changeDetails.labor_cost !== undefined ? changeDetails.labor_cost : currentState.labor_cost,
          material_cost: changeDetails.material_cost !== undefined ? changeDetails.material_cost : currentState.material_cost,
          markup_percentage: changeDetails.markup_percentage !== undefined ? changeDetails.markup_percentage : currentState.markup_percentage,
          status: currentEstimate.status,
          created_at: revision.created_at,
          client_name: currentEstimate.client_name,
          client_email: currentEstimate.client_email,
          is_current_version: index === revisionLogs.length - 1, // Last revision is current
          revision_type: revision.revision_type,
          change_summary: revision.change_summary
        };
        
        versions.push(newVersion);
        currentState = newVersion; // Update current state for next iteration
      } catch (error) {
        console.error('Error processing revision:', revision.id, error);
      }
    });
    
    res.json({
      success: true,
      data: versions
    });
  } catch (error) {
    console.error('Error getting estimate versions:', error);
    res.status(500).json({ success: false, error: 'Failed to get estimate versions' });
  }
});

// Update estimate status
app.patch('/api/estimates/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!['draft', 'sent', 'approved', 'rejected', 'converted'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid status' });
    }

    await db.run('UPDATE estimates SET status = ? WHERE id = ?', [status, id]);
    
    const updatedEstimate = await db.get('SELECT * FROM estimates WHERE id = ?', [id]);

    res.json({
      success: true,
      data: updatedEstimate,
      message: `Estimate status updated to ${status}`
    });
  } catch (error) {
    console.error('Error updating estimate status:', error);
    res.status(500).json({ success: false, error: 'Failed to update estimate status' });
  }
});

// Get all invoices with filtering and pagination
app.get('/api/invoices', async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      client_id,
      status,
      search = '',
      overdue
    } = req.query as any;

    const offset = (parseInt(page as string) - 1) * parseInt(limit as string);
    
    let whereClause = 'WHERE 1=1';
    const params = [];

    if (client_id) {
      whereClause += ' AND i.client_id = ?';
      params.push(client_id);
    }

    if (status) {
      whereClause += ' AND i.status = ?';
      params.push(status);
    }

    if (search) {
      whereClause += ' AND (i.title LIKE ? OR i.invoice_number LIKE ? OR c.name LIKE ? OR i.property_address LIKE ?)';
      const searchTerm = `%${search}%`;
      params.push(searchTerm, searchTerm, searchTerm, searchTerm);
    }

    if (overdue === 'true') {
      whereClause += ' AND i.due_date < DATE("now") AND i.status != "paid"';
    }

    // Get total count
    const countQuery = `
      SELECT COUNT(*) as total 
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      ${whereClause}
    `;
    const { total } = await db.get(countQuery, params);

    // Get paginated results
    const dataQuery = `
      SELECT 
        i.*,
        c.name as client_name,
        c.email as client_email,
        c.phone as client_phone,
        e.estimate_number,
        (i.total_amount - i.paid_amount) as outstanding_amount
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      LEFT JOIN estimates e ON i.estimate_id = e.id
      ${whereClause}
      ORDER BY i.created_at DESC
      LIMIT ? OFFSET ?
    `;
    
    const invoices = await db.all(dataQuery, [...params, parseInt(limit as string), offset]);
    
    res.json({
      success: true,
      data: {
        data: invoices,
        total,
        page: parseInt(page as string),
        limit: parseInt(limit as string),
        totalPages: Math.ceil(total / parseInt(limit as string))
      }
    });
  } catch (error) {
    console.error('Error fetching invoices:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch invoices' });
  }
});

// Get invoice by ID with details
app.get('/api/invoices/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const invoice = await db.get(`
      SELECT 
        i.*,
        c.name as client_name,
        c.email as client_email,
        c.phone as client_phone,
        c.address as client_address,
        c.city as client_city,
        c.state as client_state,
        c.zip_code as client_zip_code,
        c.job_address,
        c.job_city,
        c.job_state,
        c.job_zip_code,
        e.estimate_number
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      LEFT JOIN estimates e ON i.estimate_id = e.id
      WHERE i.id = ?
    `, [id]);

    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    // Get project areas
    const projectAreas = await db.all(`
      SELECT * FROM project_areas 
      WHERE invoice_id = ?
      ORDER BY created_at ASC
    `, [id]);

    // Get payments
    const payments = await db.all(`
      SELECT * FROM payments 
      WHERE invoice_id = ?
      ORDER BY payment_date DESC, created_at DESC
    `, [id]);

    res.json({
      success: true,
      data: {
        ...invoice,
        project_areas: projectAreas,
        payments: payments
      }
    });
  } catch (error) {
    console.error('Error fetching invoice:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch invoice' });
  }
});

// Update estimate details
app.patch('/api/estimates/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      description,
      valid_until,
      markup_percentage,
      terms_and_notes,
      project_areas,
      property_address,
      charge_gst
    } = req.body;

    // Validation
    if (!title || title.trim() === '') {
      return res.status(400).json({ success: false, error: 'Title is required' });
    }
    const chargeGstInput = parseChargeGst(charge_gst);
    if (!chargeGstInput.ok) {
      return res.status(400).json({ success: false, error: chargeGstInput.error });
    }
    const propertyAddress = parsePropertyAddress(property_address);
    if (!propertyAddress.ok) {
      return res.status(400).json({ success: false, error: propertyAddress.error });
    }

    if (markup_percentage !== undefined && (markup_percentage < 0 || markup_percentage > 100)) {
      return res.status(400).json({ success: false, error: 'Markup percentage must be between 0 and 100' });
    }

    const currentEstimate = await db.get('SELECT * FROM estimates WHERE id = ?', [id]);
    if (!currentEstimate) {
      return res.status(404).json({ success: false, error: 'Estimate not found' });
    }

    // Items: plan the in-place changes and validate them all before writing anything
    let itemPlan: ItemPlan | null = null;
    if (project_areas !== undefined) {
      if (!Array.isArray(project_areas)) {
        return res.status(400).json({ success: false, error: 'project_areas must be a list' });
      }
      const currentItems = await db.all('SELECT * FROM project_areas WHERE estimate_id = ? ORDER BY id', [id]);
      const planned = planItemChanges(currentItems, project_areas);
      if (!planned.ok) {
        return res.status(400).json({ success: false, error: planned.error });
      }
      itemPlan = planned.plan;
    }

    // Estimate fields: write only what actually changed ('' and NULL count as the same blank)
    const blank = (v: unknown) => v === null || v === undefined || v === '';
    const differs = (stored: unknown, next: unknown) =>
      blank(stored) ? !blank(next) : blank(next) ? true : String(stored) !== String(next);
    const updates: string[] = [];
    const values: unknown[] = [];
    if (title !== undefined && differs(currentEstimate.title, title)) {
      updates.push('title = ?');
      values.push(title);
    }
    if (description !== undefined && differs(currentEstimate.description, description)) {
      updates.push('description = ?');
      values.push(description);
    }
    if (valid_until !== undefined && differs(currentEstimate.valid_until, valid_until)) {
      updates.push('valid_until = ?');
      values.push(valid_until || null);
    }
    const markupChanged = markup_percentage !== undefined
      && Number(markup_percentage) !== Number(currentEstimate.markup_percentage ?? 0);
    if (markupChanged) {
      updates.push('markup_percentage = ?');
      values.push(markup_percentage);
    }
    if (terms_and_notes !== undefined && differs(currentEstimate.terms_and_notes, terms_and_notes)) {
      updates.push('terms_and_notes = ?');
      values.push(terms_and_notes);
    }
    if (propertyAddress.value !== undefined && differs(currentEstimate.property_address, propertyAddress.value)) {
      updates.push('property_address = ?');
      values.push(propertyAddress.value);
    }
    // Charge GST: sent only when the toggle was touched. An untouched existing estimate keeps an
    // empty choice; a touched one stores Yes/No, its rate (default or 0) and recomputed totals.
    const storedChoice = currentEstimate.charge_gst === null || currentEstimate.charge_gst === undefined
      ? null : Number(currentEstimate.charge_gst) === 1;
    const gstChoiceChanged = chargeGstInput.value !== undefined && chargeGstInput.value !== storedChoice;
    if (gstChoiceChanged) {
      updates.push('charge_gst = ?', 'gst_percentage = ?');
      values.push(chargeGstInput.value ? 1 : 0, chargeGstInput.value ? DEFAULT_GST_PERCENTAGE : 0);
    }

    const itemsChanged = Boolean(itemPlan && (itemPlan.updates.length + itemPlan.inserts.length + itemPlan.deletes.length > 0));

    // Items, in place: ids stay stable, blanks stay blank, no defaults filled in
    if (itemPlan) {
      for (const { id: itemId, set } of itemPlan.updates) {
        const cols = Object.keys(set);
        await db.run(
          `UPDATE project_areas SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND estimate_id = ?`,
          [...cols.map((c) => (set as any)[c]), itemId, id]
        );
      }
      for (const item of itemPlan.inserts) {
        const cols = Object.keys(item);
        await db.run(
          `INSERT INTO project_areas (estimate_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`,
          [id, ...cols.map((c) => (item as any)[c])]
        );
      }
      for (const itemId of itemPlan.deletes) {
        await db.run('DELETE FROM project_areas WHERE id = ? AND estimate_id = ?', [itemId, id]);
      }
    }

    if (updates.length > 0 || itemsChanged) {
      updates.push('updated_at = CURRENT_TIMESTAMP');
      await db.run(`UPDATE estimates SET ${updates.join(', ')} WHERE id = ?`, [...values, id]);
    }

    // Recompute totals only when items, markup or the GST choice actually changed, using the
    // estimate's own (possibly new) GST rate
    if (itemsChanged || markupChanged || gstChoiceChanged) {
      const estimateRates = await db.get('SELECT markup_percentage, gst_percentage FROM estimates WHERE id = ?', [id]);
      if (estimateRates) {
        const storedAreas = await db.all('SELECT * FROM project_areas WHERE estimate_id = ?', [id]);
        const totals = computeTotals({
          areas: storedAreas,
          markupPercentage: resolveRate(estimateRates.markup_percentage),
          gstPercentage: resolveRate(estimateRates.gst_percentage, DEFAULT_GST_PERCENTAGE)
        });

        await db.run(`
          UPDATE estimates
          SET labor_cost = ?, material_cost = ?, subtotal_amount = ?, gst_percentage = ?, gst_amount = ?, total_amount = ?
          WHERE id = ?
        `, [
          totals.labor_cost, totals.material_cost, totals.subtotal_amount,
          totals.gst_percentage, totals.gst_amount, totals.total_amount, id
        ]);
      }
    }
    
    const updatedEstimate = await db.get(`
      SELECT 
        e.*,
        c.name as client_name,
        c.email as client_email,
        c.phone as client_phone
      FROM estimates e
      LEFT JOIN clients c ON e.client_id = c.id
      WHERE e.id = ?
    `, [id]);

    if (!updatedEstimate) {
      return res.status(404).json({ success: false, error: 'Estimate not found' });
    }

    // Get project areas for the updated estimate
    const projectAreas = await db.all('SELECT * FROM project_areas WHERE estimate_id = ?', [id]);
    updatedEstimate.project_areas = projectAreas;

    res.json({
      success: true,
      data: updatedEstimate,
      message: 'Estimate updated successfully'
    });
  } catch (error) {
    console.error('Error updating estimate:', error);
    res.status(500).json({ success: false, error: 'Failed to update estimate' });
  }
});

// Convert estimate to invoice
app.post('/api/estimates/:id/convert', async (req, res) => {
  try {
    const { id } = req.params;
    const { due_date, payment_terms = 'Net 30' } = req.body;

    // Get the estimate
    const estimate = await db.get('SELECT * FROM estimates WHERE id = ?', [id]);
    if (!estimate) {
      return res.status(404).json({ success: false, error: 'Estimate not found' });
    }

    if (estimate.status !== 'approved') {
      return res.status(400).json({ success: false, error: 'Only approved estimates can be converted to invoices' });
    }

    // Invoice totals come from the estimate's areas and stored markup. Invoices do not store markup.
    // GST: one shared rule (services/gstChoice.ts): an explicit Charge GST Yes/No is always honoured;
    // with no choice, an estimate from before GST_START_UTC gets the default rate, others their own.
    const projectAreas = await db.all('SELECT * FROM project_areas WHERE estimate_id = ?', [id]);
    const gst = gstOnConversion(estimate);
    const totals = computeTotals({
      areas: projectAreas,
      markupPercentage: resolveRate(estimate.markup_percentage),
      gstPercentage: gst.rate
    });

    // Create invoice as DRAFT (without invoice number)
    // Invoice number will be assigned when status changes to 'sent'
    const result = await db.run(`
      INSERT INTO invoices (
        invoice_number, estimate_id, client_id, title, description,
        total_amount, subtotal_amount, gst_percentage, gst_amount,
        due_date, payment_terms, terms_and_notes, status, property_address
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      null, // No invoice number for draft
      estimate.id,
      estimate.client_id,
      estimate.title,
      estimate.description,
      totals.total_amount,
      totals.subtotal_amount,
      totals.gst_percentage,
      totals.gst_amount,
      due_date || null,
      payment_terms,
      estimate.terms_and_notes || null,
      'draft', // Created as draft
      estimate.property_address ?? null
    ]);

    const invoiceId = result.id;

    // Copy project areas from estimate to invoice (labor_cost resolved, since invoice areas have no hours/rate)
    for (const area of projectAreas) {
      await db.run(`
        INSERT INTO project_areas (
          invoice_id, area_name, area_type, surface_type, square_footage,
          ceiling_height, prep_requirements, paint_type, paint_brand, paint_color,
          finish_type, number_of_coats, labor_cost, material_cost, notes, job_type
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        invoiceId,
        area.area_name,
        area.area_type,
        area.surface_type,
        area.square_footage,
        area.ceiling_height,
        area.prep_requirements,
        area.paint_type,
        area.paint_brand,
        area.paint_color,
        area.finish_type,
        area.number_of_coats,
        areaLaborCost(area),
        area.material_cost,
        area.notes,
        area.job_type ?? null // copied as is; an untyped item stays untyped
      ]);
    }

    // Update estimate status to converted
    await db.run('UPDATE estimates SET status = "converted" WHERE id = ?', [id]);

    // Get the created invoice
    const newInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [invoiceId]);

    res.status(201).json({
      success: true,
      data: newInvoice,
      message: `Draft invoice created from estimate ${estimate.estimate_number}. Send the invoice to assign an invoice number.`
    });
  } catch (error) {
    console.error('Error converting estimate to invoice:', error);
    console.error('Error details:', {
      message: (error as Error).message,
      stack: (error as Error).stack,
      estimateId: req.params.id
    });
    res.status(500).json({
      success: false,
      error: 'Failed to convert estimate to invoice',
      details: (error as Error).message
    });
  }
});

// Update invoice status
app.patch('/api/invoices/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!['draft', 'sent', 'paid', 'overdue', 'cancelled', 'void'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid status' });
    }

    // Get current invoice
    const currentInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);
    if (!currentInvoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    // If changing from 'draft' to 'sent', assign invoice number
    if (currentInvoice.status === 'draft' && status === 'sent') {
      if (!currentInvoice.invoice_number) {
        const invoiceNumber = await NumberService.getNextInvoiceNumber();
        await db.run('UPDATE invoices SET status = ?, invoice_number = ? WHERE id = ?', [status, invoiceNumber, id]);

        const updatedInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);

        return res.json({
          success: true,
          data: updatedInvoice,
          message: `Invoice ${invoiceNumber} sent successfully`
        });
      }
    }

    // Regular status update
    await db.run('UPDATE invoices SET status = ? WHERE id = ?', [status, id]);

    const updatedInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);

    res.json({
      success: true,
      data: updatedInvoice,
      message: `Invoice status updated to ${status}`
    });
  } catch (error) {
    console.error('Error updating invoice status:', error);
    res.status(500).json({ success: false, error: 'Failed to update invoice status' });
  }
});

// Void invoice endpoint
app.patch('/api/invoices/:id/void', async (req, res) => {
  try {
    const { id } = req.params;
    const { void_reason } = req.body;

    if (!void_reason || void_reason.trim() === '') {
      return res.status(400).json({ success: false, error: 'Void reason is required' });
    }

    // Get current invoice
    const invoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    // Check if invoice is already void
    if (invoice.status === 'void') {
      return res.status(400).json({ success: false, error: 'Invoice is already void' });
    }

    // Check if invoice has payments
    const payments = await db.all('SELECT * FROM payments WHERE invoice_id = ?', [id]);
    if (payments && payments.length > 0) {
      return res.status(400).json({
        success: false,
        error: 'Cannot void invoice with payments. Please delete all payments first.'
      });
    }

    // Void the invoice
    await db.run(
      'UPDATE invoices SET status = ?, voided_at = CURRENT_TIMESTAMP, void_reason = ? WHERE id = ?',
      ['void', void_reason.trim(), id]
    );

    // If invoice was converted from an estimate, revert estimate status
    if (invoice.estimate_id) {
      await db.run(
        'UPDATE estimates SET status = ? WHERE id = ?',
        ['approved', invoice.estimate_id]
      );
    }

    const voidedInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);

    res.json({
      success: true,
      data: voidedInvoice,
      message: 'Invoice voided successfully'
    });
  } catch (error) {
    console.error('Error voiding invoice:', error);
    res.status(500).json({ success: false, error: 'Failed to void invoice' });
  }
});

// Update invoice details
app.patch('/api/invoices/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      description,
      due_date,
      payment_terms,
      terms_and_notes,
      created_at,
      project_areas,
      gst_percentage,
      property_address
    } = req.body;

    // Get current invoice to check status and track changes
    const currentInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);

    if (!currentInvoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    // Only allow editing draft invoices
    if (currentInvoice.status !== 'draft') {
      return res.status(400).json({
        success: false,
        error: 'Only draft invoices can be edited. Sent invoices can only be voided or have payments recorded.'
      });
    }

    // Validation
    if (title !== undefined && title.trim() === '') {
      return res.status(400).json({ success: false, error: 'Title is required' });
    }
    const propertyAddress = parsePropertyAddress(property_address);
    if (!propertyAddress.ok) {
      return res.status(400).json({ success: false, error: propertyAddress.error });
    }

    // GST rate (draft invoices only, enforced above). Validated before anything is written,
    // so a refused change leaves the invoice untouched.
    const currentGstPercentage = resolveRate(currentInvoice.gst_percentage, DEFAULT_GST_PERCENTAGE);
    let newGstPercentage: number | null = null;
    if (gst_percentage !== undefined) {
      const rate = typeof gst_percentage === 'number' ? gst_percentage
        : typeof gst_percentage === 'string' && gst_percentage.trim() !== '' ? Number(gst_percentage)
        : NaN;
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        return res.status(400).json({ success: false, error: 'GST rate must be a number from 0 to 100' });
      }
      if (rate !== currentGstPercentage) newGstPercentage = rate;
    }
    // A GST-only change keeps the invoice's current pre-tax subtotal (which can include markup
    // carried over from its estimate) and applies the new rate to it. When areas change too,
    // totals are recomputed from the areas as before.
    // Items count as changing only if one is really edited, added or removed (a save that sends
    // the items unchanged must not recompute totals, which would drop markup carried from the estimate)
    // Same rules as the estimate save (services/itemChanges.ts): in place by id, blanks stay blank,
    // painting fields only on Painting items, everything validated before anything is written.
    let invoiceItemPlan: ItemPlan | null = null;
    let invoiceItemsBefore: any[] = [];
    if (project_areas !== undefined) {
      if (!Array.isArray(project_areas)) {
        return res.status(400).json({ success: false, error: 'project_areas must be a list' });
      }
      invoiceItemsBefore = await db.all('SELECT * FROM project_areas WHERE invoice_id = ? ORDER BY id', [id]);
      const planned = planItemChanges(invoiceItemsBefore, project_areas);
      if (!planned.ok) {
        return res.status(400).json({ success: false, error: planned.error });
      }
      if (planned.changed) invoiceItemPlan = planned.plan;
    }
    const areasChanging = invoiceItemPlan !== null;
    const gstOnlyTotals = (rate: number) => (currentInvoice.subtotal_amount !== null && currentInvoice.subtotal_amount !== undefined && currentInvoice.subtotal_amount !== '')
      ? totalsFromSubtotal(Number(currentInvoice.subtotal_amount), rate)
      : null;
    if (newGstPercentage !== null) {
      const prospective = areasChanging
        ? computeTotals({ areas: project_areas, markupPercentage: 0, gstPercentage: newGstPercentage })
        : gstOnlyTotals(newGstPercentage) ?? computeTotals({
            areas: await db.all('SELECT * FROM project_areas WHERE invoice_id = ?', [id]),
            markupPercentage: 0,
            gstPercentage: newGstPercentage
          });
      const paid = roundMoney(Number(currentInvoice.paid_amount) || 0);
      if (prospective.total_amount < paid) {
        return res.status(400).json({
          success: false,
          error: `Changing GST to ${newGstPercentage}% would make the total ${prospective.total_amount.toFixed(2)}, less than the ${paid.toFixed(2)} already paid.`
        });
      }
    }

    // Track changes for change log
    const logChange = async (field_name: string, old_value: any, new_value: any) => {
      if (old_value !== new_value) {
        await db.run(`
          INSERT INTO invoice_change_log (invoice_id, change_type, field_name, old_value, new_value, change_description)
          VALUES (?, 'field_update', ?, ?, ?, ?)
        `, [
          id,
          field_name,
          old_value != null ? String(old_value) : null,
          new_value != null ? String(new_value) : null,
          `Changed ${field_name} from "${old_value}" to "${new_value}"`
        ]);
      }
    };

    // Build dynamic update query ('' and NULL count as the same blank, so an unchanged save logs nothing)
    const isBlank = (v: unknown) => v === null || v === undefined || v === '';
    const fieldDiffers = (next: unknown, stored: unknown) =>
      next !== undefined && (isBlank(stored) ? !isBlank(next) : isBlank(next) || String(next) !== String(stored));
    const updates = [];
    const values = [];

    if (fieldDiffers(title, currentInvoice.title)) {
      await logChange('title', currentInvoice.title, title);
      updates.push('title = ?');
      values.push(title);
    }
    if (fieldDiffers(description, currentInvoice.description)) {
      await logChange('description', currentInvoice.description, description);
      updates.push('description = ?');
      values.push(description);
    }
    if (fieldDiffers(due_date, currentInvoice.due_date)) {
      await logChange('due_date', currentInvoice.due_date, due_date);
      updates.push('due_date = ?');
      values.push(due_date || null);
    }
    if (fieldDiffers(payment_terms, currentInvoice.payment_terms)) {
      await logChange('payment_terms', currentInvoice.payment_terms, payment_terms);
      updates.push('payment_terms = ?');
      values.push(payment_terms);
    }
    if (fieldDiffers(terms_and_notes, currentInvoice.terms_and_notes)) {
      await logChange('terms_and_notes', currentInvoice.terms_and_notes, terms_and_notes);
      updates.push('terms_and_notes = ?');
      values.push(terms_and_notes);
    }
    if (fieldDiffers(created_at, currentInvoice.created_at)) {
      await logChange('created_at', currentInvoice.created_at, created_at);
      updates.push('created_at = ?');
      values.push(created_at);
    }
    if (propertyAddress.value !== undefined && propertyAddress.value !== (currentInvoice.property_address ?? null)) {
      await logChange('property_address', currentInvoice.property_address ?? null, propertyAddress.value);
      updates.push('property_address = ?');
      values.push(propertyAddress.value);
    }
    if (newGstPercentage !== null) {
      await logChange('gst_percentage', currentGstPercentage, newGstPercentage);
      updates.push('gst_percentage = ?');
      values.push(newGstPercentage);
    }

    // Items: apply the planned in-place changes, each logged in the invoice change log
    if (invoiceItemPlan) {
      const before = new Map(invoiceItemsBefore.map((a: any) => [a.id, a]));
      for (const { id: itemId, set } of invoiceItemPlan.updates) {
        const cols = Object.keys(set);
        const name = (set.area_name ?? before.get(itemId)?.area_name) as string;
        await db.run(`
          INSERT INTO invoice_change_log (invoice_id, change_type, project_area_id, project_area_name, change_description)
          VALUES (?, 'project_area_updated', ?, ?, ?)
        `, [id, itemId, name, `Updated item "${name}"`]);
        await db.run(
          `UPDATE project_areas SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND invoice_id = ?`,
          [...cols.map((c) => (set as any)[c]), itemId, id]
        );
      }
      for (const item of invoiceItemPlan.inserts) {
        const cols = Object.keys(item);
        await db.run(`
          INSERT INTO invoice_change_log (invoice_id, change_type, project_area_name, change_description)
          VALUES (?, 'project_area_added', ?, ?)
        `, [id, item.area_name, `Added item "${item.area_name}"`]);
        await db.run(
          `INSERT INTO project_areas (invoice_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`,
          [id, ...cols.map((c) => (item as any)[c])]
        );
      }
      for (const itemId of invoiceItemPlan.deletes) {
        const name = before.get(itemId)?.area_name;
        await db.run(`
          INSERT INTO invoice_change_log (invoice_id, change_type, project_area_id, project_area_name, change_description)
          VALUES (?, 'project_area_removed', ?, ?, ?)
        `, [id, itemId, name, `Removed item "${name}"`]);
        await db.run('DELETE FROM project_areas WHERE id = ? AND invoice_id = ?', [itemId, id]);
      }
    }

    // Recompute totals when areas or the GST rate change, with the invoice's (possibly new)
    // GST rate: from the stored areas with no markup (invoices carry none) when areas
    // changed, otherwise from the current subtotal (see gstOnlyTotals above)
    if (areasChanging || newGstPercentage !== null) {
      const rate = newGstPercentage ?? currentGstPercentage;
      const totals = (!areasChanging && gstOnlyTotals(rate)) || computeTotals({
        areas: await db.all('SELECT * FROM project_areas WHERE invoice_id = ?', [id]),
        markupPercentage: 0,
        gstPercentage: rate
      });

      if (totals.total_amount !== currentInvoice.total_amount) {
        await logChange('total_amount', currentInvoice.total_amount, totals.total_amount);
      }
      updates.push('subtotal_amount = ?', 'gst_amount = ?', 'total_amount = ?');
      values.push(totals.subtotal_amount, totals.gst_amount, totals.total_amount);
    }

    // Apply updates if there are any
    if (updates.length > 0) {
      updates.push('updated_at = CURRENT_TIMESTAMP');
      values.push(id);
      await db.run(`UPDATE invoices SET ${updates.join(', ')} WHERE id = ?`, values);
    }

    const updatedInvoice = await db.get(`
      SELECT
        i.*,
        c.name as client_name,
        c.email as client_email,
        c.phone as client_phone,
        e.estimate_number,
        (i.total_amount - i.paid_amount) as outstanding_amount
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      LEFT JOIN estimates e ON i.estimate_id = e.id
      WHERE i.id = ?
    `, [id]);

    // Fetch updated project areas
    const updatedProjectAreas = await db.all('SELECT * FROM project_areas WHERE invoice_id = ? ORDER BY id', [id]);
    updatedInvoice.project_areas = updatedProjectAreas;

    res.json({
      success: true,
      data: updatedInvoice,
      message: 'Invoice updated successfully'
    });
  } catch (error) {
    console.error('Error updating invoice:', error);
    res.status(500).json({ success: false, error: 'Failed to update invoice' });
  }
});

// Get invoice change log
app.get('/api/invoices/:id/changelog', async (req, res) => {
  try {
    const { id } = req.params;

    const changelog = await db.all(`
      SELECT * FROM invoice_change_log
      WHERE invoice_id = ?
      ORDER BY changed_at DESC
    `, [id]);

    res.json({
      success: true,
      data: changelog
    });
  } catch (error) {
    console.error('Error fetching invoice change log:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch change log' });
  }
});

// Record payment
app.post('/api/invoices/:id/payments', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      amount,
      payment_method = 'Cash',
      payment_date,
      reference_number,
      notes
    } = req.body;

    if (!amount || !payment_date) {
      return res.status(400).json({ success: false, error: 'Amount and payment date are required' });
    }

    // Get current invoice
    const invoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    // Validate payment amount with proper floating-point handling
    const roundCurrency = (amount: number): number => Math.round(amount * 100) / 100;
    const outstanding = roundCurrency(invoice.total_amount - invoice.paid_amount);
    const paymentAmount = roundCurrency(parseFloat(amount));

    if (paymentAmount > outstanding) {
      return res.status(400).json({
        success: false,
        error: `Payment amount ($${paymentAmount.toFixed(2)}) exceeds outstanding balance ($${outstanding.toFixed(2)})`
      });
    }

    // Record payment
    await db.run(`
      INSERT INTO payments (
        invoice_id, amount, payment_method, payment_date, reference_number, notes
      )
      VALUES (?, ?, ?, ?, ?, ?)
    `, [id, amount, payment_method, payment_date, reference_number, notes]);

    // Update invoice paid amount
    const newPaidAmount = invoice.paid_amount + parseFloat(amount);
    await db.run('UPDATE invoices SET paid_amount = ? WHERE id = ?', [newPaidAmount, id]);

    // Update status if fully paid
    if (newPaidAmount >= invoice.total_amount) {
      await db.run('UPDATE invoices SET status = "paid" WHERE id = ?', [id]);
    }

    // Get updated invoice
    const updatedInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);

    res.status(201).json({
      success: true,
      data: updatedInvoice,
      message: `Payment of $${amount} recorded successfully`
    });
  } catch (error) {
    console.error('Error recording payment:', error);
    res.status(500).json({ success: false, error: 'Failed to record payment' });
  }
});

// Get payments for an invoice
app.get('/api/invoices/:id/payments', async (req, res) => {
  try {
    const { id } = req.params;
    
    const payments = await db.all(`
      SELECT * FROM payments 
      WHERE invoice_id = ?
      ORDER BY payment_date DESC, created_at DESC
    `, [id]);

    res.json({
      success: true,
      data: payments
    });
  } catch (error) {
    console.error('Error fetching payments:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch payments' });
  }
});

// Delete payment (if needed for corrections)
app.delete('/api/payments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    // Get payment details first
    const payment = await db.get('SELECT * FROM payments WHERE id = ?', [id]);
    if (!payment) {
      return res.status(404).json({ success: false, error: 'Payment not found' });
    }

    // Get current invoice
    const invoice = await db.get('SELECT * FROM invoices WHERE id = ?', [payment.invoice_id]);
    
    // Delete payment
    await db.run('DELETE FROM payments WHERE id = ?', [id]);
    
    // Update invoice paid amount
    const newPaidAmount = invoice.paid_amount - payment.amount;
    await db.run('UPDATE invoices SET paid_amount = ? WHERE id = ?', [newPaidAmount, payment.invoice_id]);
    
    // Update status if no longer fully paid
    if (newPaidAmount < invoice.total_amount && invoice.status === 'paid') {
      await db.run('UPDATE invoices SET status = "sent" WHERE id = ?', [payment.invoice_id]);
    }

    res.json({
      success: true,
      message: 'Payment deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting payment:', error);
    res.status(500).json({ success: false, error: 'Failed to delete payment' });
  }
});

// Update payment
app.put('/api/payments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      amount,
      payment_method,
      payment_date,
      reference_number,
      notes
    } = req.body;

    // Get current payment details
    const currentPayment = await db.get('SELECT * FROM payments WHERE id = ?', [id]);
    if (!currentPayment) {
      return res.status(404).json({ success: false, error: 'Payment not found' });
    }

    // Get invoice details
    const invoice = await db.get('SELECT * FROM invoices WHERE id = ?', [currentPayment.invoice_id]);
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    // Validate new amount if it's being changed
    if (amount !== undefined && amount !== currentPayment.amount) {
      const roundCurrency = (amount: number): number => Math.round(amount * 100) / 100;

      // Calculate what the new outstanding would be
      const currentOutstanding = invoice.total_amount - invoice.paid_amount;
      const amountDifference = roundCurrency(parseFloat(amount)) - currentPayment.amount;
      const newOutstanding = currentOutstanding + amountDifference;

      if (newOutstanding < 0) {
        return res.status(400).json({
          success: false,
          error: `Payment amount would exceed invoice total. Maximum allowed: $${(currentPayment.amount + currentOutstanding).toFixed(2)}`
        });
      }
    }

    // Update payment
    const updates = [];
    const values = [];

    if (amount !== undefined) {
      updates.push('amount = ?');
      values.push(parseFloat(amount));
    }
    if (payment_method !== undefined) {
      updates.push('payment_method = ?');
      values.push(payment_method);
    }
    if (payment_date !== undefined) {
      updates.push('payment_date = ?');
      values.push(payment_date);
    }
    if (reference_number !== undefined) {
      updates.push('reference_number = ?');
      values.push(reference_number);
    }
    if (notes !== undefined) {
      updates.push('notes = ?');
      values.push(notes);
    }

    if (updates.length === 0) {
      return res.status(400).json({ success: false, error: 'No fields to update' });
    }

    values.push(id); // for WHERE clause
    await db.run(`UPDATE payments SET ${updates.join(', ')} WHERE id = ?`, values);

    // Update invoice paid amount if payment amount changed
    if (amount !== undefined && amount !== currentPayment.amount) {
      const amountDifference = parseFloat(amount) - currentPayment.amount;
      const newPaidAmount = invoice.paid_amount + amountDifference;
      await db.run('UPDATE invoices SET paid_amount = ? WHERE id = ?', [newPaidAmount, currentPayment.invoice_id]);

      // Update invoice status
      if (newPaidAmount >= invoice.total_amount) {
        await db.run('UPDATE invoices SET status = "paid" WHERE id = ?', [currentPayment.invoice_id]);
      } else if (newPaidAmount < invoice.total_amount && invoice.status === 'paid') {
        await db.run('UPDATE invoices SET status = "sent" WHERE id = ?', [currentPayment.invoice_id]);
      }
    }

    // Get updated payment
    const updatedPayment = await db.get('SELECT * FROM payments WHERE id = ?', [id]);

    res.json({
      success: true,
      data: updatedPayment,
      message: 'Payment updated successfully'
    });

  } catch (error) {
    console.error('Error updating payment:', error);
    res.status(500).json({ success: false, error: 'Failed to update payment' });
  }
});

// Company Settings endpoints
app.get('/api/company-settings', async (req, res) => {
  try {
    const settings = await db.get('SELECT * FROM company_settings ORDER BY id DESC LIMIT 1');
    
    res.json({
      success: true,
      data: settings || {
        company_name: '',
        company_address: '',
        company_phone: '',
        company_email: '',
        logo_url: '',
        default_charge_gst: 1
      }
    });
  } catch (error) {
    console.error('Error fetching company settings:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch company settings' });
  }
});

app.post('/api/company-settings', async (req, res) => {
  try {
    const { company_name, company_address, company_phone, company_email, gst_number, logo_url } = req.body;

    // Validation
    if (!company_name || !company_email || !company_phone || !company_address) {
      return res.status(400).json({ success: false, error: 'All company fields are required' });
    }

    const result = await db.run(`
      INSERT INTO company_settings (company_name, company_address, company_phone, company_email, gst_number, logo_url)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [company_name, company_address, company_phone, company_email, gst_number || null, logo_url || null]);

    const newSettings = await db.get('SELECT * FROM company_settings WHERE id = ?', [result.lastID]);

    res.status(201).json({
      success: true,
      data: newSettings,
      message: 'Company settings created successfully'
    });
  } catch (error) {
    console.error('Error creating company settings:', error);
    res.status(500).json({ success: false, error: 'Failed to create company settings' });
  }
});

app.put('/api/company-settings', async (req, res) => {
  try {
    const { company_name, company_address, company_phone, company_email, gst_number, logo_url } = req.body;

    // Validation
    if (!company_name || !company_email || !company_phone || !company_address) {
      return res.status(400).json({ success: false, error: 'All company fields are required' });
    }
    // Default for "Charge GST" on new estimates; only changed when sent
    const defaultChargeGst = parseChargeGst(req.body.default_charge_gst);
    if (!defaultChargeGst.ok) {
      return res.status(400).json({ success: false, error: 'default_charge_gst must be true or false' });
    }

    // Get existing settings
    const existingSettings = await db.get('SELECT * FROM company_settings ORDER BY id DESC LIMIT 1');

    if (existingSettings) {
      // Update existing settings
      await db.run(`
        UPDATE company_settings
        SET company_name = ?, company_address = ?, company_phone = ?, company_email = ?, gst_number = ?, logo_url = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [company_name, company_address, company_phone, company_email, gst_number || null, logo_url || null, existingSettings.id]);
      if (defaultChargeGst.value !== undefined) {
        await db.run('UPDATE company_settings SET default_charge_gst = ? WHERE id = ?', [defaultChargeGst.value ? 1 : 0, existingSettings.id]);
      }

      const updatedSettings = await db.get('SELECT * FROM company_settings WHERE id = ?', [existingSettings.id]);
      
      res.json({
        success: true,
        data: updatedSettings,
        message: 'Company settings updated successfully'
      });
    } else {
      // Create new settings if none exist
      const result = await db.run(`
        INSERT INTO company_settings (company_name, company_address, company_phone, company_email, logo_url)
        VALUES (?, ?, ?, ?, ?)
      `, [company_name, company_address, company_phone, company_email, logo_url || null]);

      const newSettings = await db.get('SELECT * FROM company_settings WHERE id = ?', [result.lastID]);

      res.json({
        success: true,
        data: newSettings,
        message: 'Company settings created successfully'
      });
    }
  } catch (error) {
    console.error('Error updating company settings:', error);
    res.status(500).json({ success: false, error: 'Failed to update company settings' });
  }
});

// Logo upload endpoint with actual file handling
app.post('/api/upload-logo', upload.single('logo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    // Convert file to base64 for storage in database
    const base64String = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
    
    res.json({
      success: true,
      url: base64String,
      message: 'Logo uploaded successfully'
    });
  } catch (error) {
    console.error('Error uploading logo:', error);
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ success: false, error: 'File size too large. Maximum 5MB allowed.' });
      }
      return res.status(400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: 'Failed to upload logo' });
  }
});

// Unknown API routes: 404, not the React page
app.all('/api/*', (req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

// Catch-all handler: send back React's index.html file for any non-API routes
app.get('*', (req, res) => {
  const indexPath = path.join(clientBuildPath, 'index.html');
  console.log(`📄 Serving index.html from: ${indexPath}`);
  
  if (fs.existsSync(indexPath)) {
    console.log(`✅ Index.html found, serving React app`);
    res.sendFile(indexPath);
  } else {
    console.error(`❌ Index.html not found at: ${indexPath}`);
    res.status(404).send(`
      <html>
        <body>
          <h1>React App Not Found</h1>
          <p>Looking for index.html at: ${indexPath}</p>
          <p>Client build path: ${clientBuildPath}</p>
          <p>Working directory: ${process.cwd()}</p>
          <p>Environment: ${process.env.NODE_ENV}</p>
          <hr>
          <p>This diagnostic page means the Express server is running but can't find the React build files.</p>
        </body>
      </html>
    `);
  }
});

// Error handling
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception thrown:', error);
  process.exit(1);
});

// Start server (skipped when imported, e.g. by tests)
if (require.main === module) app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎨 PaintPro Manager Server running on port ${PORT}`);
  console.log(`📊 API Health: http://localhost:${PORT}/api/health`);
  console.log(`📋 Estimates: http://localhost:${PORT}/api/estimates`);
  console.log(`💰 Invoices: http://localhost:${PORT}/api/invoices`);
  console.log(`👥 Clients: http://localhost:${PORT}/api/clients`);
  console.log(`\n🚀 App available at: http://localhost:${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`Database path: ${process.env.NODE_ENV === 'production' ? '/app/painting_business.db' : 'painting_business.db'}`);
  
  // Debug: List files in working directory
  console.log('Files in working directory:');
  try {
    const files = fs.readdirSync(process.cwd());
    files.forEach(file => {
      const stats = fs.statSync(path.join(process.cwd(), file));
      console.log(`  ${file} ${stats.isDirectory() ? '(dir)' : `(${stats.size} bytes)`}`);
    });
  } catch (err) {
    console.error('Error listing working directory:', err);
  }
});

export default app;